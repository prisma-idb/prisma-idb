import { domainModelsAtDefaultNamespace } from "@prisma/orm-framework/contract/types";
import type { GetKeyField, PushCheck, SyncPushEvent, SyncServerContract } from "@prisma-idb/sync-server";
import { ormRootFor } from "./orm-root";
import {
  checkAuthorization,
  checkParentReferences,
  plainRowReader,
  assertParentJoinsTargetKeys,
  prepareParentReferenceChecks,
} from "./authorization";
import { lockRow, lockingRowReader } from "./row-lock";
import { appendChangelogRow, appliedEvent, type PushEventIdentity } from "./changelog";
import { isDeterministicWriteFailure, sqlState } from "./sqlstate";
import { encodeWireKey, reviveWireKey, reviveWireValues, WireValidationError } from "./wire-values";
import { hashPushPayload } from "./payload-hash";

/**
 * The fields `applyPushEvent` actually reads out of a push request's event —
 * deliberately not the wire body's full shape (which also carries
 * `entityType`, used by the caller to resolve `model` before calling this).
 * A caller's own request-body type (e.g. the zod-inferred `PushEventBody`
 * from `@prisma-idb/sync-extension-idb/schemas`) is structurally wider
 * than this and satisfies it directly — no import needed here, keeping this
 * package free of any dependency on the browser-side sync package.
 */
export interface SqlPushEvent {
  readonly id: string;
  readonly operation: "create" | "update" | "delete";
  readonly payload: unknown;
}

/** The application result for one event, including retry and reconciliation information. */
export interface SqlPushResult {
  readonly id: string;
  readonly success: boolean;
  readonly error?: string;
  readonly retryable?: boolean;
  /**
   * Set by `applyPush` on a non-retryable failure: the row's current state as
   * `scopeKey` may read it, or `null` if it is deleted or not theirs. The
   * client replaces its local row with it. Absent when the server could not
   * read it (an undecodable key or an unknown model).
   */
  readonly record?: Record<string, unknown> | null;
}

// Prisma 8 rc.12 short-circuits bare null parameters to SQL NULL before
// calling the JSON codec. Its pg/json and pg/jsonb codecs use JSON.stringify,
// so this write-only value reaches the codec and encodes to the text "null".
const jsonNull = Object.freeze({ toJSON: () => null });

/** Preserves required JSON null as a codec value rather than SQL NULL. */
function ormWriteValues(
  contract: SyncServerContract,
  model: string,
  data: Record<string, unknown>
): Record<string, unknown> {
  const fields = domainModelsAtDefaultNamespace(contract.domain)[model]?.fields;
  return Object.fromEntries(
    Object.entries(data).map(([name, value]) => {
      const field = fields?.[name];
      const requiredJson =
        field &&
        !field.nullable &&
        !field.many &&
        !field.dict &&
        field.type.kind === "scalar" &&
        ["pg/json@1", "pg/jsonb@1"].includes(field.type.codecId);
      return [name, value === null && requiredJson ? jsonNull : value];
    })
  );
}

/** Extracts the shape `sync-server`'s `validatePush` reads `payload[keyField]` from, per operation kind. */
export function toSyncPushPayload(operation: string, payload: unknown, keyField: string): Record<string, unknown> {
  // The wire schema accepts any JSON here, so a null / primitive / array
  // payload must fail this one event rather than throw out of the batch.
  if (operation !== "create" && operation !== "update" && operation !== "delete") {
    throw new Error(`Unsupported operation "${operation}"`);
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw new WireValidationError("RECORD_VALIDATION_FAILURE", `Invalid ${operation} payload: expected an object`);
  }
  if (operation === "create") return payload as Record<string, unknown>;
  if (operation === "update") {
    const { key, patch } = payload as { key?: unknown; patch?: unknown };
    if (key === undefined) {
      throw new WireValidationError(
        "KEYPATH_VALIDATION_FAILURE",
        `Unsupported update: filter does not pin "${keyField}" by equality`
      );
    }
    // Without an object patch, applyPushEvent would fall through to its delete branch.
    if (typeof patch !== "object" || patch === null || Array.isArray(patch)) {
      throw new WireValidationError("RECORD_VALIDATION_FAILURE", "Invalid update payload: expected an object patch");
    }
    if (keyField in patch && !Object.is((patch as Record<string, unknown>)[keyField], key)) {
      throw new WireValidationError("KEYPATH_VALIDATION_FAILURE", "Updates cannot change the primary key");
    }
    return { ...(patch as Record<string, unknown>), [keyField]: key };
  }
  return { [keyField]: (payload as { key: unknown }).key };
}

/** A decoded write carries the hash of the record or patch it applies. */
export interface DecodedSqlPushEvent extends SyncPushEvent {
  readonly payloadHash: string;
}

/**
 * Decodes one wire event into the `SyncPushEvent` shape `validatePush` takes:
 * the wire form, plus its payload revived to native values. Revival happens
 * only here, so each event is decoded once however it reaches the adapter.
 *
 * A model the contract can't resolve a key for gets an empty payload:
 * `validatePush` reports it as an unknown model, so it fails as an ordinary
 * non-retryable event result.
 * @throws {WireValidationError | Error} If the event's payload can't be shaped or decoded.
 */
export function decodeWireEvent(
  contract: SyncServerContract,
  getKeyField: GetKeyField,
  model: string,
  event: SqlPushEvent
): DecodedSqlPushEvent {
  let keyField: string | undefined;
  try {
    keyField = getKeyField(contract, model);
  } catch {
    keyField = undefined;
  }
  const payload = event.payload;
  const wirePayload = keyField === undefined ? {} : toSyncPushPayload(event.operation, payload, keyField);
  const decodedPayload = reviveWireValues(contract, model, wirePayload, keyField);
  let payloadHash: string;
  try {
    payloadHash = hashPushPayload(contract, model, event.operation, decodedPayload);
  } catch {
    throw new WireValidationError("RECORD_VALIDATION_FAILURE", "Unable to fingerprint sync payload");
  }
  return {
    id: event.id,
    model,
    operation: event.operation,
    payload: decodedPayload,
    payloadHash,
    wireKey: keyField === undefined ? undefined : wirePayload[keyField],
  };
}

/** The non-retryable result for an event that could not be decoded. */
export function decodeFailureResult(id: string, err: unknown): SqlPushResult {
  return {
    id,
    success: false,
    error: err instanceof WireValidationError ? err.code : err instanceof Error ? err.message : "Unsupported event",
    retryable: false,
  };
}

/** A check that already failed: there is nothing to authorize, so nothing is written. */
type RejectedCheck = Extract<PushCheck, { kind: "validation-failure" | "unknown-model" }>;

function isRejected(check: PushCheck): check is RejectedCheck {
  return check.kind === "validation-failure" || check.kind === "unknown-model";
}

/** The non-retryable result for an event whose `validatePush` check failed. */
function rejectedResult(id: string, check: RejectedCheck): SqlPushResult {
  const error = check.kind === "validation-failure" ? check.error : "Unknown model";
  return { id, success: false, error, retryable: false };
}

/**
 * Decodes, then applies, one wire event. The adapter's public form of
 * `applyPushEventDecoded`, for callers that hold the wire event and the
 * `validatePush` check for it.
 */
export async function applyPushEvent(
  db: unknown,
  contract: SyncServerContract,
  getKeyField: GetKeyField,
  event: SqlPushEvent,
  model: string,
  check: PushCheck,
  scopeKey: string
): Promise<SqlPushResult> {
  if (isRejected(check)) return rejectedResult(event.id, check);
  let decoded: DecodedSqlPushEvent;
  try {
    decoded = decodeWireEvent(contract, getKeyField, model, event);
  } catch (err) {
    return decodeFailureResult(event.id, err);
  }
  return applyPushEventDecoded(db, contract, getKeyField, decoded, check, scopeKey);
}

/**
 * Authorizes, then applies, one decoded outbox event: writes the model row +
 * a stamped `Changelog` row, atomically. Idempotent on the event's id.
 *
 * On Postgres, locks the target FOR UPDATE, then reads each ownership and
 * candidate-parent hop under FOR SHARE, from child to root. Locks are held
 * until commit. Each ORM read follows its locking statement so it sees any
 * ownership change committed while waiting. The scope advisory lock is last.
 *
 * `db` must expose `.transaction(fn)`, calling `fn` with a scope whose
 * `.orm.public` works the same way `db.orm.public` does — the same
 * per-app-generated shape `ormRootFor` already treats as opaque.
 */
export async function applyPushEventDecoded(
  db: unknown,
  contract: SyncServerContract,
  getKeyField: GetKeyField,
  event: DecodedSqlPushEvent,
  check: PushCheck,
  scopeKey: string
): Promise<SqlPushResult> {
  if (isRejected(check)) return rejectedResult(event.id, check);
  // The write targets the event's key, so it must be the key `check` authorized.
  if (!Object.is(event.wireKey, check.key)) {
    return { id: event.id, success: false, error: "KEYPATH_VALIDATION_FAILURE", retryable: false };
  }
  const { model } = event;
  if (check.kind === "scoped" && event.operation === "delete") {
    // A delete has no candidate parents, but its ownership walk still reads each parent by key.
    // `check` comes from the caller, so validate its joins here as well as in `validatePush`.
    assertParentJoinsTargetKeys(contract, getKeyField, model, check);
  }
  const parents =
    check.kind === "scoped" && event.operation !== "delete"
      ? prepareParentReferenceChecks(contract, getKeyField, model, check)
      : [];

  const keyField = getKeyField(contract, model);
  const normalizeStoredKey = (key: unknown) =>
    encodeWireKey(contract, model, keyField, reviveWireKey(contract, model, keyField, key));
  const identity: PushEventIdentity = {
    scopeKey,
    model,
    keyPath: encodeWireKey(contract, model, keyField, event.payload[keyField]),
    operation: event.operation,
    payloadHash: event.payloadHash,
  };
  // Another write already used this event id. Retrying can't apply this one.
  const reusedEventId: SqlPushResult = {
    id: event.id,
    success: false,
    error: `Failed to apply event ${event.id}`,
    retryable: false,
  };

  try {
    return await (db as { transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> }).transaction(async (tx) => {
      const replayResult = async (): Promise<SqlPushResult | undefined> => {
        const applied = await appliedEvent(tx, event.id, identity, normalizeStoredKey);
        if (applied === "same") return { id: event.id, success: true };
        return applied === "other" ? reusedEventId : undefined;
      };
      const applied = await replayResult();
      if (applied) return applied;

      // The decoded payload carries the key; for an update, everything else is the patch.
      const { [keyField]: nativeKey, ...patch } = event.payload;
      const plainReadRow = plainRowReader(tx, contract, getKeyField);
      const readRow = lockingRowReader(db, tx, contract, getKeyField);
      const isAuthorized = (row: Record<string, unknown> | null) =>
        checkAuthorization(readRow, contract, model, check, row);
      const scopeViolation: SqlPushResult = {
        id: event.id,
        success: false,
        error: "SCOPE_VIOLATION",
        retryable: false,
      };

      // Lock the target before walking either its stored or candidate parents.
      if (event.operation !== "create" && !(await lockRow(db, tx, contract, model, nativeKey, "update"))) {
        // A concurrent delete can commit while this lock is waiting.
        const replay = await replayResult();
        if (replay) return replay;
      }
      const startRow = event.operation === "create" ? event.payload : await plainReadRow(model, nativeKey);
      // The original write may have committed while this retry waited on a lock.
      if (!(await isAuthorized(startRow))) return (await replayResult()) ?? scopeViolation;

      if (event.operation !== "delete") {
        const candidate = event.operation === "create" ? event.payload : { ...startRow, ...patch };
        if (event.operation === "update" && !(await isAuthorized(candidate))) {
          return (await replayResult()) ?? scopeViolation;
        }
        if (
          check.kind === "scoped" &&
          !(await checkParentReferences(readRow, contract, model, check, candidate, parents))
        ) {
          return (await replayResult()) ?? scopeViolation;
        }
      }

      const root = ormRootFor(tx, model);
      if (event.operation === "create") {
        await root.select(keyField).create(ormWriteValues(contract, model, event.payload));
      } else if (event.operation === "update") {
        await root
          .select(keyField)
          .where({ [keyField]: nativeKey })
          .update(ormWriteValues(contract, model, patch));
      } else if (event.operation === "delete") {
        await root.where({ [keyField]: nativeKey }).delete();
      } else {
        throw new Error(`Unsupported operation "${event.operation}"`);
      }

      await appendChangelogRow(db, tx, scopeKey, {
        model,
        keyPath: identity.keyPath,
        operation: event.operation,
        outboxEventId: event.id,
        payloadHash: event.payloadHash,
      });

      return { id: event.id, success: true };
    });
  } catch (err) {
    // Log the real error server-side only — it can carry DB-internal detail
    // (constraint names, SQL fragments) that shouldn't reach the client.
    console.error(`push apply failed for event ${event.id}`, err);
    // A timed-out first request can commit after the client's retry started:
    // the retry then hits the first one's unique key. The event did apply.
    let retryable = !isDeterministicWriteFailure(err);
    if (sqlState(err) === "23505") {
      const applied = await wasApplied(db, event.id, identity, normalizeStoredKey);
      if (applied === "same") return { id: event.id, success: true };
      if (applied === undefined) retryable = true;
    }
    return {
      id: event.id,
      success: false,
      error: `Failed to apply event ${event.id}`,
      retryable,
    };
  }
}

/** A fresh read, outside the failed transaction. `undefined` means the read failed, so the outcome is still unknown. */
async function wasApplied(
  db: unknown,
  eventId: string,
  identity: PushEventIdentity,
  normalizeStoredKey: (key: unknown) => unknown
): Promise<"none" | "same" | "other" | undefined> {
  try {
    return await appliedEvent(db, eventId, identity, normalizeStoredKey);
  } catch {
    return undefined;
  }
}
