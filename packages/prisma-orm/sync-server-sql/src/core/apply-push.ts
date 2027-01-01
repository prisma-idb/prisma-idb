import type { GetKeyField, SyncServer, SyncServerContract } from "@prisma-idb/sync-server";
import type { ContractMismatchOutcome } from "./contract-check-gate";
import { applyPushEventDecoded, applyPushGroup, decodeFailureResult, decodeWireEvent } from "./push";
import type { DecodedPushEvent, GroupedEvent, SqlPushResult } from "./push";
import type { ModelWritePolicies } from "./write-policy";
import { violatesWritePolicy } from "./write-policy";
import { withCurrentRecord } from "./rejected-record";

/**
 * Generous headroom over the browser client's own batch size (default 20) —
 * not a tuned limit, just a bound so a crafted request can't force an
 * unbounded number of sequential per-event transactions.
 */
export const DEFAULT_MAX_PUSH_BATCH_SIZE = 1000;

/**
 * One event as it arrives on the push wire. Structurally satisfied by the
 * zod-inferred `PushEventBody` from `@prisma-idb/sync-extension-idb/schemas`,
 * without this package depending on it.
 */
export interface SqlPushWireEvent {
  readonly id: string;
  readonly entityType: string;
  readonly operation: "create" | "update" | "delete";
  readonly payload: unknown;
  /** Set by a client whose local transaction queued several events. They are applied or rejected as one. */
  readonly groupId?: string | null | undefined;
  /** The row's version the client's edit was made on, or `null` if it never received the row. Absent: not checked. */
  readonly baseVersion?: string | null | undefined;
}

/** A push batch with its authenticated scope, contract identity, and optional size limit. */
export interface ApplyPushInput {
  readonly events: readonly SqlPushWireEvent[];
  /** The authenticated caller's scope (e.g. the session's user id) — never taken from the request body. */
  readonly scopeKey: string;
  /** The browser database that sent the events, from the request body. Without it, no event is checked for being stale. */
  readonly deviceId?: string | undefined;
  /** @default DEFAULT_MAX_PUSH_BATCH_SIZE */
  readonly maxBatchSize?: number;
  /** The client's storage hash, as it sent it. Checked against the server's before anything is applied. */
  readonly clientStorageHash?: string | null;
}

/**
 * `batch-too-large` and `duplicate-event-id` describe a request that no
 * well-behaved client sends, so the caller should reject it outright (HTTP
 * 400/413) instead of returning per-event results. `contract-mismatch` is a
 * well-behaved client on an outdated contract: answer 409, which the client
 * treats as retryable. Nothing was applied in any of these cases.
 * A `write-policy-violation` rejects the whole batch (HTTP 403).
 * The `reason` union may gain new values in future releases; callers should
 * handle each known reason explicitly and review new values when upgrading.
 */
export type ApplyPushOutcome =
  | { readonly ok: true; readonly results: readonly SqlPushResult[] }
  | { readonly ok: false; readonly reason: "batch-too-large"; readonly maxBatchSize: number; readonly received: number }
  | { readonly ok: false; readonly reason: "duplicate-event-id"; readonly eventId: string }
  | { readonly ok: false; readonly reason: "write-policy-violation"; readonly eventId: string }
  | ContractMismatchOutcome;

/**
 * Validates and applies a whole push batch, one call. Results are returned in
 * the order the events are applied, which is `events` order when each group's
 * events are next to each other, as the sync worker sends them. An unknown
 * entity type or unsupported operation fails only that event and its group
 * (non-retryable), never the batch.
 *
 * Events with the same `groupId` were written by one local transaction, so
 * they are applied in one database transaction (see `applyPushGroup`).
 * A non-retryable failure also carries `record`, the row's current state for
 * the caller (see `SqlPushResult.record`).
 *
 * Events are applied sequentially, not concurrently: a batch can carry data
 * dependencies (a Todo created right after the Board it belongs to), and
 * running them concurrently makes the Todo's ownership walk race the Board's
 * not-yet-committed transaction.
 * Stop at the first retryable failure, including its result but omitting all
 * later events. The client keeps omitted events pending without counting a
 * try, so dependent events can succeed after their parent is retried.
 */
export async function applyPush(
  db: unknown,
  syncServer: SyncServer,
  contract: SyncServerContract,
  getKeyField: GetKeyField,
  input: ApplyPushInput,
  writePolicies: ModelWritePolicies = {}
): Promise<ApplyPushOutcome> {
  const { events, scopeKey, deviceId, maxBatchSize = DEFAULT_MAX_PUSH_BATCH_SIZE } = input;
  const origin = { scopeKey, deviceId };

  if (events.length > maxBatchSize) {
    return { ok: false, reason: "batch-too-large", maxBatchSize, received: events.length };
  }

  // Results are matched back to events by id, which only holds up if ids
  // are unique within the batch. A client's outbox ids always are.
  const seen = new Set<string>();
  for (const event of events) {
    if (seen.has(event.id)) return { ok: false, reason: "duplicate-event-id", eventId: event.id };
    seen.add(event.id);
  }

  // Preflight the entire batch before any event opens a transaction.
  for (const event of events) {
    if (violatesWritePolicy(writePolicies, event.entityType, event)) {
      return { ok: false, reason: "write-policy-violation", eventId: event.id };
    }
  }

  const { pushEvents, resolved } = decodeWireEvents(contract, getKeyField, events);

  const checksById = new Map(
    syncServer.validatePush(pushEvents, { scopeKey }).map((validation) => [validation.eventId, validation])
  );
  const decodedById = new Map(pushEvents.map((event) => [event.id, event]));
  const results: SqlPushResult[] = [];
  const prepared = (event: SqlPushWireEvent): GroupedEvent => {
    const failure = resolved.get(event.id);
    return failure ? { failure } : { event: decodedById.get(event.id)!, check: checksById.get(event.id)!.check };
  };
  for (const unit of groupEvents(events)) {
    const [first] = unit;
    let unitResults: readonly SqlPushResult[];
    if (unit.length > 1) {
      unitResults = await applyPushGroup(db, contract, getKeyField, first.groupId!, unit.map(prepared), origin);
    } else {
      const single = prepared(first);
      unitResults = [
        "failure" in single
          ? single.failure
          : await applyPushEventDecoded(db, contract, getKeyField, single.event, single.check, origin),
      ];
    }
    for (const [index, event] of unit.entries()) {
      results.push(
        await withCurrentRecord(db, syncServer, contract, getKeyField, scopeKey, event, unitResults[index]!)
      );
    }
    if (unitResults.some((result) => !result.success && result.retryable)) break;
  }

  return { ok: true, results };
}

/** Splits a batch into the units that apply together: each group's events, in the place of its first, or one event. */
function groupEvents(events: readonly SqlPushWireEvent[]): [SqlPushWireEvent, ...SqlPushWireEvent[]][] {
  const units: [SqlPushWireEvent, ...SqlPushWireEvent[]][] = [];
  const byGroup = new Map<string, [SqlPushWireEvent, ...SqlPushWireEvent[]]>();
  for (const event of events) {
    const group = event.groupId == null ? undefined : byGroup.get(event.groupId);
    if (group) {
      group.push(event);
      continue;
    }
    const unit: [SqlPushWireEvent, ...SqlPushWireEvent[]] = [event];
    units.push(unit);
    if (event.groupId != null) byGroup.set(event.groupId, unit);
  }
  return units;
}

/**
 * Decodes each wire event into the `SyncPushEvent` shape `validatePush` takes.
 * An event that cannot be decoded gets its non-retryable failure result in
 * `resolved` instead, so one bad event never fails the batch.
 */
function decodeWireEvents(
  contract: SyncServerContract,
  getKeyField: GetKeyField,
  events: readonly SqlPushWireEvent[]
): { pushEvents: DecodedPushEvent[]; resolved: Map<string, SqlPushResult> } {
  const pushEvents: DecodedPushEvent[] = [];
  const resolved = new Map<string, SqlPushResult>();
  for (const event of events) {
    try {
      pushEvents.push(decodeWireEvent(contract, getKeyField, event.entityType, event));
    } catch (err) {
      resolved.set(event.id, decodeFailureResult(event.id, err));
    }
  }
  return { pushEvents, resolved };
}
