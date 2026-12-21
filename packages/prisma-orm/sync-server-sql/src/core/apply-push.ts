import type { GetKeyField, SyncServer, SyncPushEvent, SyncServerContract } from "@prisma-idb/sync-server";
import type { ContractMismatchOutcome } from "./contract-check-gate";
import { applyPushEventDecoded, decodeFailureResult, decodeWireEvent } from "./push";
import type { SqlPushResult } from "./push";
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
}

/** A push batch with its authenticated scope, contract identity, and optional size limit. */
export interface ApplyPushInput {
  readonly events: readonly SqlPushWireEvent[];
  /** The authenticated caller's scope (e.g. the session's user id) — never taken from the request body. */
  readonly scopeKey: string;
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
 * `events` order: an unknown entity type or unsupported
 * operation fails only that event (non-retryable), never the batch.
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
  const { events, scopeKey, maxBatchSize = DEFAULT_MAX_PUSH_BATCH_SIZE } = input;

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

  // Preflight the entire batch before any event opens a transaction. An event
  // for a model that doesn't sync fails on its own as unknown below, so a
  // policy left on that model can't reject the whole batch.
  for (const event of events) {
    if (!syncServer.isSyncedModel(event.entityType)) continue;
    if (violatesWritePolicy(writePolicies, event.entityType, event)) {
      return { ok: false, reason: "write-policy-violation", eventId: event.id };
    }
  }

  const { pushEvents, resolved } = decodeWireEvents(syncServer, contract, getKeyField, events);

  const checksById = new Map(
    syncServer.validatePush(pushEvents, { scopeKey }).map((validation) => [validation.eventId, validation])
  );
  const decodedById = new Map(pushEvents.map((event) => [event.id, event]));
  const results: SqlPushResult[] = [];
  for (const event of events) {
    let result = resolved.get(event.id);
    if (!result) {
      const { check } = checksById.get(event.id)!;
      result = await applyPushEventDecoded(db, contract, getKeyField, decodedById.get(event.id)!, check, scopeKey);
    }
    results.push(await withCurrentRecord(db, syncServer, contract, getKeyField, scopeKey, event, result));
    if (!result.success && result.retryable) break;
  }

  return { ok: true, results };
}

/**
 * Decodes each wire event into the `SyncPushEvent` shape `validatePush` takes.
 * An event that cannot be decoded gets its non-retryable failure result in
 * `resolved` instead, so one bad event never fails the batch.
 *
 * An event for a model that doesn't sync fails as unknown before decoding, as
 * `validatePush` would report it. Its payload follows no contract the server
 * checks, so a decode error would only hide that reason.
 */
function decodeWireEvents(
  syncServer: SyncServer,
  contract: SyncServerContract,
  getKeyField: GetKeyField,
  events: readonly SqlPushWireEvent[]
): { pushEvents: SyncPushEvent[]; resolved: Map<string, SqlPushResult> } {
  const pushEvents: SyncPushEvent[] = [];
  const resolved = new Map<string, SqlPushResult>();
  for (const event of events) {
    if (!syncServer.isSyncedModel(event.entityType)) {
      resolved.set(event.id, { id: event.id, success: false, error: "Unknown model", retryable: false });
      continue;
    }
    try {
      pushEvents.push(decodeWireEvent(contract, getKeyField, event.entityType, event));
    } catch (err) {
      resolved.set(event.id, decodeFailureResult(event.id, err));
    }
  }
  return { pushEvents, resolved };
}
