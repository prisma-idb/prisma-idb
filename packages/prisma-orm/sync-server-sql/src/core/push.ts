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
import { canonicalKey, isStale, writeRowVersion } from "./row-version";
import type { PushOrigin } from "./row-version";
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
  /** The row's version the client's edit was made on (see `isStale`). */
  readonly baseVersion?: string | null | undefined;
}

/** A decoded event, with the base version its write is checked against. */
export interface DecodedPushEvent extends SyncPushEvent {
  readonly baseVersion: string | null | undefined;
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
  /** The version of the row in `record`. Absent if no push of this scope wrote the row since versions exist. */
  readonly version?: string;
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
): DecodedPushEvent {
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
    baseVersion: event.baseVersion,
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
  origin: PushOrigin
): Promise<SqlPushResult> {
  if (isRejected(check)) return rejectedResult(event.id, check);
  let decoded: DecodedPushEvent;
  try {
    decoded = decodeWireEvent(contract, getKeyField, model, event);
  } catch (err) {
    return decodeFailureResult(event.id, err);
  }
  return applyPushEventDecoded(db, contract, getKeyField, decoded, check, origin);
}

/** A decoded event with the parents its write must check, prepared before any transaction opens. */
interface PreparedEvent {
  readonly event: DecodedPushEvent;
  readonly check: Exclude<PushCheck, RejectedCheck>;
  readonly parents: ReturnType<typeof prepareParentReferenceChecks>;
}

/** Validates everything about an event that needs no database read. Returns its rejection if it can never apply. */
function prepareEvent(
  contract: SyncServerContract,
  getKeyField: GetKeyField,
  event: DecodedPushEvent,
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
 * write that would put a row outside the caller's scope or under a parent they can't reach. `stale`
 * is a write to a row that another device changed after the version the write is based on.
 * `missing` is an update or delete of the caller's own root row when it doesn't exist. It succeeds
 * and changes nothing.
 */
type WriteOutcome = "written" | "missing" | "hidden" | "refused" | "stale";

/** The outcomes that let the transaction continue, and are logged. */
type LoggedOutcome = Exclude<WriteOutcome, "refused" | "stale">;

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
  origin: PushOrigin,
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
  const locked = event.operation !== "create" && (await lockRow(db, tx, contract, model, nativeKey, "update"));
  const storedRow = locked ? await plainReadRow(model, nativeKey) : null;
  const startRow = event.operation === "create" ? event.payload : storedRow;
  if (!(await isAuthorized(startRow))) return event.operation === "create" ? "refused" : "hidden";
  if (startRow === null) return "missing";
  // Every write of an existing row holds the lock taken above, so its version can't change until this commits.
  const versionedKey = canonicalKey(contract, getKeyField, model, check.key);
  const stale = () => isStale(tx, origin, model, versionedKey, event.baseVersion);
  if (await stale()) return "stale";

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
    // There was no row to lock. If another device was deleting it, the insert waited for that delete to commit.
    if (await stale()) return "stale";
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

/**
 * Appends the changelog row of an event, and makes it the row's version if the
 * event wrote the row. Takes the scope lock, so it must be the transaction's
 * last lock.
 */
async function logEvent(
  db: unknown,
  tx: unknown,
  contract: SyncServerContract,
  getKeyField: GetKeyField,
  origin: PushOrigin,
  { event, check }: PreparedEvent,
  outcome: LoggedOutcome
): Promise<void> {
  const version = await appendChangelogRow(db, tx, origin.scopeKey, {
    model: event.model,
    keyPath: check.key,
    operation: event.operation,
    outboxEventId: event.id,
  });
  if (outcome !== "written") return;
  const key = canonicalKey(contract, getKeyField, event.model, check.key);
  await writeRowVersion(tx, origin, { model: event.model, key, version });
}

const scopeViolation = (id: string): SqlPushResult => ({
  id,
  success: false,
  error: "SCOPE_VIOLATION",
  retryable: false,
});

/** The error of an event whose row another device wrote after the version the event is based on. */
export const STALE_WRITE = "STALE_WRITE";

/** The result of an event that was not written. The client then takes the server's row. */
function rejectedWrite(id: string, outcome: "hidden" | "refused" | "stale"): SqlPushResult {
  return outcome === "stale" ? { id, success: false, error: STALE_WRITE, retryable: false } : scopeViolation(id);
}

/** Aborts a push transaction with the result of the event that failed. */
class PushFailure extends Error {
  constructor(
    readonly result: SqlPushResult,
    options?: ErrorOptions
  ) {
    super(`Push event ${result.id} failed`, options);
    this.name = "PushFailure";
  }
}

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
  event: DecodedPushEvent,
  check: PushCheck,
  origin: PushOrigin
): Promise<SqlPushResult> {
  const prepared = prepareEvent(contract, getKeyField, event, check);
  if ("rejection" in prepared) return prepared.rejection;

  try {
    return await (db as TransactionalDb).transaction(async (tx) => {
      // Wait for any other request for this event, so the check below sees its commit.
      await lockEvent(db, tx, event.id);
      if (await isEventApplied(tx, event.id)) return { id: event.id, success: true };
      const outcome = await writeEvent(db, tx, contract, getKeyField, origin, prepared);
      // Thrown, because a stale create has already inserted its row.
      if (outcome !== "written" && outcome !== "missing") throw new PushFailure(rejectedWrite(event.id, outcome));
      await logEvent(db, tx, contract, getKeyField, origin, prepared, outcome);
      return { id: event.id, success: true };
    });
  } catch (err) {
    if (err instanceof PushFailure) return err.result;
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
  { readonly event: DecodedPushEvent; readonly check: PushCheck } | { readonly failure: SqlPushResult };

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
 * A stale event does fail the group: another device changed a row that this
 * transaction read as it was before.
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
  origin: PushOrigin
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
      const settled: { readonly event: PreparedEvent; readonly outcome: LoggedOutcome }[] = [];
      const failWith = (id: string, cause: unknown) =>
        new PushFailure(applyFailure(id, !isDeterministicWriteFailure(cause)), { cause });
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
          outcome = await writeEvent(db, tx, contract, getKeyField, origin, next);
        } catch (cause) {
          throw failWith(id, cause);
        }
        if (outcome === "refused" || outcome === "stale") throw new PushFailure(rejectedWrite(id, outcome));
        settled.push({ event: next, outcome });
        results.push(outcome === "hidden" ? scopeViolation(id) : { id, success: true });
      }
      for (const { event, outcome } of settled) {
        try {
          await logEvent(db, tx, contract, getKeyField, origin, event, outcome);
        } catch (cause) {
          throw failWith(event.event.id, cause);
        }
      }
      return results;
    });
  } catch (err) {
    if (err instanceof PushFailure && err.cause === undefined) return rejectAll(err.result);
    console.error(`push apply failed for event group ${groupId}`, err);
    if (!(err instanceof PushFailure)) return rejectAll(applyFailure(ids[0]!, !isDeterministicWriteFailure(err)));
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
