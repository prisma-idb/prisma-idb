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
import { lockEvent } from "./scope-lock";
import { appendChangelogRow, isEventApplied } from "./changelog";
import { isDeterministicWriteFailure, sqlState } from "./sqlstate";
import { assertFloat4KeyFits, reviveWireValues, WireValidationError } from "./wire-values";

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
    if (Object.hasOwn(patch, keyField) && !Object.is((patch as Record<string, unknown>)[keyField], key)) {
      throw new WireValidationError("KEYPATH_VALIDATION_FAILURE", "Updates cannot change the primary key");
    }
    return { ...(patch as Record<string, unknown>), [keyField]: key };
  }
  return { [keyField]: (payload as { key: unknown }).key };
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
): SyncPushEvent {
  let keyField: string | undefined;
  try {
    keyField = getKeyField(contract, model);
  } catch {
    keyField = undefined;
  }
  const wirePayload = keyField === undefined ? {} : toSyncPushPayload(event.operation, event.payload, keyField);
  const decodedPayload = reviveWireValues(contract, model, wirePayload, keyField);
  if (keyField !== undefined) assertFloat4KeyFits(contract, model, keyField, decodedPayload[keyField]);
  return {
    id: event.id,
    model,
    operation: event.operation,
    payload: decodedPayload,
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
  let decoded: SyncPushEvent;
  try {
    decoded = decodeWireEvent(contract, getKeyField, model, event);
  } catch (err) {
    return decodeFailureResult(event.id, err);
  }
  return applyPushEventDecoded(db, contract, getKeyField, decoded, check, scopeKey);
}

/** A decoded event with the parents its write must check, prepared before any transaction opens. */
interface PreparedEvent {
  readonly event: SyncPushEvent;
  readonly check: Exclude<PushCheck, RejectedCheck>;
  readonly parents: ReturnType<typeof prepareParentReferenceChecks>;
}

/** Validates everything about an event that needs no database read. Returns its rejection if it can never apply. */
function prepareEvent(
  contract: SyncServerContract,
  getKeyField: GetKeyField,
  event: SyncPushEvent,
  check: PushCheck
): PreparedEvent | { readonly rejection: SqlPushResult } {
  if (isRejected(check)) return { rejection: rejectedResult(event.id, check) };
  // The write targets the event's key, so it must be the key `check` authorized.
  if (!Object.is(event.wireKey, check.key)) {
    return { rejection: { id: event.id, success: false, error: "KEYPATH_VALIDATION_FAILURE", retryable: false } };
  }
  if (check.kind === "scoped" && event.operation === "delete") {
    // A delete has no candidate parents, but its ownership walk still reads each parent by key.
    // `check` comes from the caller, so validate its joins here as well as in `validatePush`.
    assertParentJoinsTargetKeys(contract, getKeyField, event.model, check);
  }
  const parents =
    check.kind === "scoped" && event.operation !== "delete"
      ? prepareParentReferenceChecks(contract, getKeyField, event.model, check)
      : [];
  return { event, check, parents };
}

/**
 * `hidden` is an update or delete whose row doesn't exist or isn't the caller's. The two are one
 * outcome, so nothing built on it can tell a caller that someone else's row exists. `refused` is a
 * write that would put a row outside the caller's scope or under a parent they can't reach.
 */
type WriteOutcome = "written" | "hidden" | "refused";

/**
 * Authorizes, then writes, one event's model row inside `tx`.
 *
 * On Postgres, locks the target FOR UPDATE, then reads each ownership and
 * candidate-parent hop under FOR SHARE, from child to root. Locks are held
 * until commit. Each ORM read follows its locking statement so it sees any
 * ownership change committed while waiting.
 */
async function writeEvent(
  db: unknown,
  tx: unknown,
  contract: SyncServerContract,
  getKeyField: GetKeyField,
  { event, check, parents }: PreparedEvent
): Promise<WriteOutcome> {
  const { model } = event;
  // The decoded payload carries the key; for an update, everything else is the patch.
  const keyField = getKeyField(contract, model);
  const { [keyField]: nativeKey, ...patch } = event.payload;
  const plainReadRow = plainRowReader(tx, contract, getKeyField);
  const readRow = lockingRowReader(db, tx, contract, getKeyField);
  const isAuthorized = (row: Record<string, unknown> | null) =>
    checkAuthorization(readRow, contract, model, check, row);

  // Lock the target before walking either its stored or candidate parents.
  if (event.operation !== "create") await lockRow(db, tx, contract, model, nativeKey, "update");
  const startRow = event.operation === "create" ? event.payload : await plainReadRow(model, nativeKey);
  if (!(await isAuthorized(startRow))) return event.operation === "create" ? "refused" : "hidden";

  if (event.operation !== "delete") {
    const candidate = event.operation === "create" ? event.payload : { ...startRow, ...patch };
    if (event.operation === "update" && !(await isAuthorized(candidate))) return "refused";
    if (
      check.kind === "scoped" &&
      !(await checkParentReferences(readRow, contract, model, check, candidate, parents))
    ) {
      return "refused";
    }
  }

  const root = ormRootFor(tx, model);
  if (event.operation === "create") {
    await root.select(keyField).create(ormWriteValues(contract, model, event.payload));
  } else if (event.operation === "update") {
    await root
      .select(keyField)
      .where({ [keyField]: nativeKey })
      .updateFirst(ormWriteValues(contract, model, patch));
  } else if (event.operation === "delete") {
    await root.where({ [keyField]: nativeKey }).deleteFirst();
  } else {
    throw new Error(`Unsupported operation "${event.operation}"`);
  }
  return "written";
}

/** Appends the changelog row of an event `writeEvent` wrote. Takes the scope lock, so it must be the transaction's last lock. */
async function logEvent(db: unknown, tx: unknown, scopeKey: string, { event, check }: PreparedEvent): Promise<void> {
  await appendChangelogRow(db, tx, scopeKey, {
    model: event.model,
    keyPath: check.key,
    operation: event.operation,
    outboxEventId: event.id,
  });
}

const scopeViolation = (id: string): SqlPushResult => ({
  id,
  success: false,
  error: "SCOPE_VIOLATION",
  retryable: false,
});

/** The transaction surface of the app's Prisma client. Its scope works like the client itself, so both stay opaque. */
interface TransactionalDb {
  transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T>;
}

/**
 * Authorizes, then applies, one decoded outbox event: writes the model row +
 * a stamped `Changelog` row, atomically. Idempotent on the event's id.
 *
 * The event's advisory lock is first, so a retried event waits for its first
 * request to finish; `writeEvent` takes the row locks, and the scope advisory
 * lock is last.
 *
 * `db` must expose `.transaction(fn)`, calling `fn` with a scope whose
 * `.orm.public` works the same way `db.orm.public` does — the same
 * per-app-generated shape `ormRootFor` already treats as opaque.
 */
export async function applyPushEventDecoded(
  db: unknown,
  contract: SyncServerContract,
  getKeyField: GetKeyField,
  event: SyncPushEvent,
  check: PushCheck,
  scopeKey: string
): Promise<SqlPushResult> {
  const prepared = prepareEvent(contract, getKeyField, event, check);
  if ("rejection" in prepared) return prepared.rejection;

  try {
    return await (db as TransactionalDb).transaction(async (tx) => {
      // Wait for any other request for this event, so the check below sees its commit.
      await lockEvent(db, tx, event.id);
      if (await isEventApplied(tx, event.id)) return { id: event.id, success: true };
      if ((await writeEvent(db, tx, contract, getKeyField, prepared)) !== "written") return scopeViolation(event.id);
      await logEvent(db, tx, scopeKey, prepared);
      return { id: event.id, success: true };
    });
  } catch (err) {
    // Log the real error server-side only — it can carry DB-internal detail
    // (constraint names, SQL fragments) that shouldn't reach the client.
    console.error(`push apply failed for event ${event.id}`, err);
    // A request from a server without the event lock, such as during a
    // rolling deploy, can commit after this retry's changelog check. The retry
    // then hits the first request's unique key, and the event did apply.
    let retryable = !isDeterministicWriteFailure(err);
    if (sqlState(err) === "23505") {
      const applied = await wasApplied(db, event.id);
      if (applied === true) return { id: event.id, success: true };
      if (applied === undefined) retryable = true;
    }
    return applyFailure(event.id, retryable);
  }
}

const applyFailure = (id: string, retryable: boolean): SqlPushResult => ({
  id,
  success: false,
  error: `Failed to apply event ${id}`,
  retryable,
});

/** The error of an event that is rejected only because another event of its group was. */
export const GROUP_REJECTED = "GROUP_REJECTED";

/** One event of a group: decoded with its check, or already failed because it could not be decoded. */
export type GroupedEvent =
  { readonly event: SyncPushEvent; readonly check: PushCheck } | { readonly failure: SqlPushResult };

/** Aborts a group's transaction with the result of the event that failed. */
class GroupFailure extends Error {
  constructor(
    readonly result: SqlPushResult,
    options?: ErrorOptions
  ) {
    super(`Push event ${result.id} failed`, options);
    this.name = "GroupFailure";
  }
}

/**
 * Applies the events one local transaction queued, in one database
 * transaction: every event applies, or none does. Without this, a client
 * delete that cascades could delete the children on the server and then have
 * its parent's delete rejected.
 *
 * If an event fails, it gets its own result and every other event of the group
 * fails with `GROUP_REJECTED` and the same `retryable`. One case does not fail
 * the group: an update or delete whose row is gone or isn't the caller's, for
 * example because another device deleted it. As under row-level security, that
 * statement matches no row and the transaction continues, so only that event
 * is rejected.
 *
 * That event is logged too. Otherwise a retry would run it again, and a delete
 * could then remove a row that a later event of the group created. The logged
 * entry makes the next pull remove the client's copy.
 *
 * Every event's lock is taken first, in id order, so requests that share events
 * can't deadlock on them. Changelog rows are written after every model row, so
 * the scope lock stays the last lock taken, as in `applyPushEventDecoded`.
 */
export async function applyPushGroup(
  db: unknown,
  contract: SyncServerContract,
  getKeyField: GetKeyField,
  groupId: string,
  group: readonly GroupedEvent[],
  scopeKey: string
): Promise<SqlPushResult[]> {
  const ids = group.map((member) => ("failure" in member ? member.failure.id : member.event.id));
  const rejectAll = (failed: SqlPushResult): SqlPushResult[] =>
    ids.map((id) =>
      id === failed.id ? failed : { id, success: false, error: GROUP_REJECTED, retryable: failed.retryable ?? false }
    );

  const prepared: PreparedEvent[] = [];
  for (const member of group) {
    if ("failure" in member) return rejectAll(member.failure);
    const next = prepareEvent(contract, getKeyField, member.event, member.check);
    if ("rejection" in next) return rejectAll(next.rejection);
    prepared.push(next);
  }

  try {
    return await (db as TransactionalDb).transaction(async (tx) => {
      for (const id of [...ids].sort()) await lockEvent(db, tx, id);
      const applied = new Set<string>();
      let lastApplied = -1;
      for (const [index, id] of ids.entries()) {
        if (!(await isEventApplied(tx, id))) continue;
        applied.add(id);
        lastApplied = index;
      }
      const results: SqlPushResult[] = [];
      const settled: PreparedEvent[] = [];
      const failWith = (id: string, cause: unknown) =>
        new GroupFailure(applyFailure(id, !isDeterministicWriteFailure(cause)), { cause });
      for (const [index, next] of prepared.entries()) {
        const { id } = next.event;
        if (applied.has(id)) {
          results.push({ id, success: true });
          continue;
        }
        // A server without groups refused this event for good and then applied a later one. Running it now could
        // undo the later one, such as a delete of a row that was then created again.
        if (index < lastApplied) {
          results.push(applyFailure(id, false));
          continue;
        }
        let outcome: WriteOutcome;
        try {
          outcome = await writeEvent(db, tx, contract, getKeyField, next);
        } catch (cause) {
          throw failWith(id, cause);
        }
        if (outcome === "refused") throw new GroupFailure(scopeViolation(id));
        settled.push(next);
        results.push(outcome === "hidden" ? scopeViolation(id) : { id, success: true });
      }
      for (const next of settled) {
        try {
          await logEvent(db, tx, scopeKey, next);
        } catch (cause) {
          throw failWith(next.event.id, cause);
        }
      }
      return results;
    });
  } catch (err) {
    if (err instanceof GroupFailure && err.cause === undefined) return rejectAll(err.result);
    console.error(`push apply failed for event group ${groupId}`, err);
    if (!(err instanceof GroupFailure)) return rejectAll(applyFailure(ids[0]!, !isDeterministicWriteFailure(err)));
    // As for a single event: a server without these locks may have applied the event meanwhile. Retry, so the
    // changelog check finds it.
    const maybeApplied = sqlState(err.cause) === "23505" && (await wasApplied(db, err.result.id)) !== false;
    return rejectAll(maybeApplied ? { ...err.result, retryable: true } : err.result);
  }
}

/** A fresh read, outside the failed transaction. `undefined` means the read failed, so the outcome is still unknown. */
async function wasApplied(db: unknown, eventId: string): Promise<boolean | undefined> {
  try {
    return await isEventApplied(db, eventId);
  } catch {
    return undefined;
  }
}
