/**
 * SyncWorker — push/pull loop with backoff and EventTarget-style events.
 */

import type { IdbContract } from "@prisma-idb/client-idb/orm";
import type { SyncIdbClient } from "./sync-client";
import type { OutboxEvent } from "./outbox-store";
import {
  DEFAULT_MAX_BATCH_SIZE,
  getNextBatch,
  getOldestPendingEvent,
  awaitsResult,
  readForPush,
  markSynced,
  markFailed,
  pruneSyncedEvents,
  OUTBOX_STORE,
} from "./outbox-store";
import { applyPull } from "./apply-pull";
import { planReconciliation, planRestore, restoreRows } from "./reconcile-rejected";
import type { Reconciliation, RowRestore } from "./reconcile-rejected";
import { ContractMismatchError } from "./contract-mismatch-error";
import { createEmitter } from "./emitter";
import { createPullCursor, readDeviceId } from "./pull-cursor";
import { VERSION_META_STORE } from "./version-meta";
import type { PullChange, PullPage, PushResult } from "../types";

// ── Public types ──────────────────────────────────────────────────────────────

/** The worker’s observable cycle or lifecycle state. */
export type SyncWorkerStatus = "idle" | "pushing" | "pulling" | "error" | "stopped";

/** What the worker passes to a handler besides its data: the facts the server needs to vet the request. */
export interface SyncRequestContext {
  /**
   * The emitted client contract's storage hash. Send it with each request
   * and forward it as `clientStorageHash` to the server's `pull`/`applyPush`.
   */
  readonly storageHash: string;
  /**
   * The client contract. A custom transport encodes each event with
   * `toWireEvent(context.contract, event)` before `JSON.stringify`, as the
   * built-in fetch handlers do.
   */
  readonly contract: IdbContract;
}

/** What the worker passes to `pushHandler`. */
export interface SyncPushContext extends SyncRequestContext {
  /**
   * Identifies this browser database. Send it with each push and forward it
   * as `deviceId` to the server's `applyPush`. Without it the server can't
   * tell which events are stale, and applies them all.
   */
  readonly deviceId: string;
}

/** Configures transport handlers, batching, and retry timing. */
export interface SyncWorkerOptions<TContract extends IdbContract> {
  readonly syncClient: SyncIdbClient<TContract>;
  /**
   * Called with a batch of unsynced events. Must return per-event results.
   * Throw `ContractMismatchError` if the server answers 409.
   */
  readonly pushHandler: (events: OutboxEvent[], signal: AbortSignal, context: SyncPushContext) => Promise<PushResult[]>;
  /**
   * Called with the last applied changelog ID (null if none). Returns the next
   * page of logs and whether more follow. While `hasMore` is true, the worker
   * pulls again in the same cycle, pushing any new local edits between pages.
   * The ID is persisted in IndexedDB across reloads.
   * Throw `ContractMismatchError` if the server answers 409.
   */
  readonly pullHandler: (
    fromChangelogId: string | null,
    signal: AbortSignal,
    context: SyncRequestContext
  ) => Promise<PullPage>;
  /** Sync on browser online and visible-page events while started. Default false. */
  readonly syncOnReconnect?: boolean;
  /** Max events per push batch. Default 20. A batch holds more when one transaction queued more, up to `maxBatchSize`. */
  readonly batchSize?: number;
  /**
   * Max events in one request, whatever `batchSize` says. Default 1000, the SQL adapter's default. If you lower
   * `maxBatchSize` on the server, set the same number here. A transaction that queued more events than this is
   * applied event by event.
   */
  readonly maxBatchSize?: number;
  /** Milliseconds between sync cycles when idle. A cycle that finds more pages waiting pulls them all first. Default 5000. */
  readonly intervalMs?: number;
  /**
   * Base backoff in ms, doubled per consecutive failure. Applies to failed
   * cycles and to each outbox event's failed pushes. Default 1000.
   */
  readonly backoffBaseMs?: number;
  /** Max backoff cap in ms, for both. Default 30000. */
  readonly backoffMaxMs?: number;
  /**
   * Max time in ms to wait for `pushHandler`/`pullHandler` to settle before
   * failing the cycle. Without this, a hung request never resolves, no
   * timer is rescheduled, and the worker stalls in "pushing"/"pulling"
   * indefinitely. Default 30000.
   */
  readonly requestTimeoutMs?: number;
}

/**
 * Rejects with a timeout error if `makePromise` doesn't settle within `ms`.
 * `makePromise` receives an `AbortSignal` that is aborted on timeout, so the
 * underlying request (e.g. a `fetch` call) can be cancelled instead of left
 * running after we've already given up on it.
 */
function withTimeout<T>(makePromise: (signal: AbortSignal) => Promise<T>, ms: number, label: string): Promise<T> {
  const controller = new AbortController();
  return new Promise((resolve, reject) => {
    const timeoutHandle = setTimeout(() => {
      controller.abort();
      reject(new Error(`SyncWorker: ${label} timed out after ${ms}ms`));
    }, ms);
    makePromise(controller.signal).then(
      (value) => {
        clearTimeout(timeoutHandle);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timeoutHandle);
        reject(err);
      }
    );
  });
}

/** Preserves Error details and safely wraps other thrown values for subscribers. */
function toSyncError(value: unknown): Error {
  if (value instanceof Error) return value;
  let message = "Sync cycle failed";
  try {
    message = String(value);
  } catch {
    // Some thrown values cannot be converted to a string; preserve them as the cause.
  }
  return new Error(message, { cause: value });
}

/** Failed tries after which the oldest pending event is reported as stalled. */
const STALLED_AFTER_TRIES = 10;

/** Summarizes a push attempt and pending work that prevents pulling. */
export interface PushCompletedEvent {
  synced: number;
  failed: number;
  /**
   * Events the server rejected for good whose local write could not be
   * replaced by the server's row. The push result carried no usable `record`,
   * or another local row with an unsent edit holds a unique value the row needs.
   * The local write stays until a pull overwrites it.
   */
  unreconciled: number;
  /**
   * True if retryable events remain in the outbox. The worker then skips this
   * cycle's pull, so server state never lands over an edit the server has not seen.
   */
  pullBlocked: boolean;
  /**
   * Set when the oldest pending event has failed `STALLED_AFTER_TRIES` times
   * or more. Events are pushed in order, so everything behind it waits too.
   */
  stalled?: { eventId: string; tries: number; lastError: string | null };
}
/** Summarizes records consumed from a pull page and whether application halted. Emitted once per page. */
export interface PullCompletedEvent {
  applied: number;
  /** Committed changelog entries from this pull page, in order. */
  changes: PullChange[];
  skipped: number;
  validationFailed: number;
  /** True if the page stopped early at a row that could not be applied yet; the next pull restarts there. */
  halted: boolean;
}

/** Identifies the request refused because client and server contracts differ. */
export interface ContractMismatchEvent {
  /** The request the server refused. */
  during: "push" | "pull";
}

/** Payload types for lifecycle, failure, push, pull, and contract-mismatch notifications. */
type SyncEventMap = {
  statuschange: SyncWorkerStatus;
  /** A failed cycle other than a contract mismatch, emitted after status becomes "error". */
  error: Error;
  pushcompleted: PushCompletedEvent;
  pullcompleted: PullCompletedEvent;
  /** The server refused a request because this client's contract is out of step with its own. The pull cursor, queued edits and their payloads are preserved. */
  contractmismatch: ContractMismatchEvent;
};

/** Options for the cycle started by `forceSync`. */
export interface ForceSyncOptions {
  /** Bypass pending events' retry delays for this cycle. Default false. */
  readonly overrideBackoff?: boolean;
}

/** Controls one serialized push and pull loop and exposes its notifications. */
export interface SyncWorker {
  /** Begin the push/pull loop. No-op if already running. */
  start(): void;
  /** Stop notifications and new cycles, then wait for the active cycle to settle, including on failure. */
  stop(): Promise<void>;
  /**
   * Start a cycle without waiting for the scheduled loop. Event retry delays still
   * apply unless `overrideBackoff` is true. Concurrent calls join the active cycle
   * without changing its options.
   */
  forceSync(options?: ForceSyncOptions): Promise<void>;
  /** Register an event listener. Returns an unsubscribe function. */
  on<K extends keyof SyncEventMap>(event: K, cb: (payload: SyncEventMap[K]) => void): () => void;
  /** Current worker status. */
  readonly status: SyncWorkerStatus;
}

// ── Factory ───────────────────────────────────────────────────────────────────

/** Creates a serialized push and pull worker with per-event and per-cycle backoff. */
export function createSyncWorker<TContract extends IdbContract>(options: SyncWorkerOptions<TContract>): SyncWorker {
  const {
    syncClient,
    pushHandler,
    pullHandler,
    batchSize = 20,
    maxBatchSize = DEFAULT_MAX_BATCH_SIZE,
    intervalMs = 5_000,
    backoffBaseMs = 1_000,
    backoffMaxMs = 30_000,
    requestTimeoutMs = 30_000,
    syncOnReconnect = false,
  } = options;
  const backoff = { baseMs: backoffBaseMs, maxMs: backoffMaxMs };

  let status: SyncWorkerStatus = "idle";
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let consecutiveFailures = 0;
  const cursor = createPullCursor(syncClient);
  // Shared across tick() and forceSync() so at most one push/pull cycle runs
  // at a time — otherwise both can call getNextBatch concurrently and push
  // the same unsynced events twice.
  let inFlightCycle: Promise<void> | null = null;
  let stopping: Promise<void> | null = null;

  const emitter = createEmitter<SyncEventMap>();

  /** A stopped worker may announce its stopped status, but no later cycle effects. */
  function emit<K extends keyof SyncEventMap>(event: K, payload: SyncEventMap[K]): void {
    if (!stopped || (event === "statuschange" && payload === "stopped")) emitter.emit(event, payload);
  }

  /** Publishes a status change only when the observable state changes. */
  function setStatus(next: SyncWorkerStatus): void {
    if (status === next || (stopped && next !== "stopped")) return;
    status = next;
    emit("statuschange", next);
  }

  const requestContext: SyncRequestContext = {
    storageHash: syncClient.contract.storage.storageHash,
    contract: syncClient.contract,
  };

  /** Emits the contract-mismatch notification for a refused transport request. */
  function reportContractMismatch(error: unknown, during: ContractMismatchEvent["during"]): void {
    if (error instanceof ContractMismatchError) emit("contractmismatch", { during });
  }

  /**
   * Pushes batches until the outbox has nothing left to send now: it is empty,
   * or its oldest event is waiting out a retry backoff. Returns whether a
   * retryable event remains, in which case the cycle must not pull. The override
   * bypasses event delays, but a retryable failure still ends this push phase.
   */
  async function pushPending(overrideBackoff: boolean): Promise<boolean> {
    setStatus("pushing");
    const totals = { synced: 0, failed: 0, unreconciled: 0 };
    let sentAny = false;
    let pullBlocked = false;
    let failure: { readonly error: unknown } | undefined;
    try {
      while (!stopped) {
        const events = await getNextBatch(syncClient.rawClient, {
          limit: batchSize,
          maxBatchSize,
          ...(!overrideBackoff && { backoff }),
        });
        if (stopped || events.length === 0) break;
        sentAny = true;
        const results = await sendBatch(events);
        const counts = await recordPushResults(events, results);
        totals.synced += counts.synced;
        totals.failed += counts.failed;
        totals.unreconciled += counts.unreconciled;
        // Stop at a retryable failure rather than resend its event at once, whatever the backoff.
        // A handler that answers for none of the events would otherwise resend the same batch forever.
        if (counts.retryableFailure || counts.matched === 0) break;
      }
    } catch (error) {
      failure = { error };
    }
    // Also runs when a request throws, so a failing transport still reports `stalled`.
    try {
      pullBlocked = await reportPush(totals, sentAny);
    } catch (reportError) {
      if (!failure) throw reportError;
      // The push failure is the one to report; a failed status read must not replace it.
      console.error("[prisma-idb] Could not read the outbox to report a failed push", reportError);
    }
    if (failure) throw failure.error;
    return pullBlocked;
  }

  /**
   * Sends one batch. If the request throws or times out, records a retryable
   * failed attempt on every event, so `tries` and backoff advance as they do
   * for a server-reported failure, then rethrows for the cycle's own backoff.
   */
  async function sendBatch(events: OutboxEvent[]): Promise<PushResult[]> {
    const context = { ...requestContext, deviceId: await readDeviceId(syncClient) };
    try {
      return await withTimeout(
        (signal) =>
          pushHandler(
            events.map((event) => readForPush(syncClient.contract, event)),
            signal,
            context
          ),
        requestTimeoutMs,
        "pushHandler"
      );
    } catch (error) {
      reportContractMismatch(error, "push");
      const message = toSyncError(error).message;
      try {
        await syncClient.withTransaction([OUTBOX_STORE, VERSION_META_STORE], async (scope) => {
          for (const { id } of events) {
            // Another tab can have settled the event meanwhile, and a rejected event must not become retryable again.
            if (await awaitsResult(scope, id)) await markFailed(scope, id, message);
          }
        });
      } catch (bookkeepingError) {
        // The transport failure is the one to report; failing to record it must not replace it.
        console.error("[prisma-idb] Could not record a failed push attempt", bookkeepingError);
      }
      throw error;
    }
  }

  /** Emits `pushcompleted` if a push was attempted or is still owed. Returns whether pull must wait. */
  async function reportPush(totals: { synced: number; failed: number; unreconciled: number }, sentAny: boolean) {
    const oldest = await getOldestPendingEvent(syncClient.rawClient);
    const stalled =
      oldest !== null && oldest.tries >= STALLED_AFTER_TRIES
        ? { eventId: oldest.id, tries: oldest.tries, lastError: oldest.lastError }
        : undefined;
    if (sentAny || oldest !== null)
      emit("pushcompleted", { ...totals, pullBlocked: oldest !== null, ...(stalled && { stalled }) });
    return oldest !== null;
  }

  /**
   * Records one batch's results in a single transaction. A result the server
   * rejected for good also replaces the local row with the server's, in the
   * same transaction as the failure, so the pending flag never clears while
   * the rejected write is still there.
   */
  async function recordPushResults(events: OutboxEvent[], results: PushResult[]) {
    const eventsById = new Map(events.map((event) => [event.id, event]));
    // In the order the events were sent, whatever order the server answered in: a
    // rejected event's reconcile relies on the later events of its row being handled after it.
    const sentOrder = new Map(events.map((event, index) => [event.id, index]));
    const matched = results
      .filter(({ id }) => eventsById.has(id))
      .sort((a, b) => sentOrder.get(a.id)! - sentOrder.get(b.id)!);
    const reconciliations = new Map<string, Reconciliation>();
    for (const result of matched) {
      const event = eventsById.get(result.id);
      if (!event || result.success || result.retryable !== false) continue;
      const reconciliation = planReconciliation(syncClient.contract, event, result);
      if (reconciliation) reconciliations.set(result.id, reconciliation);
    }

    const modelStores = [...new Set([...reconciliations.values()].map(({ storeName }) => storeName))];
    let synced = 0;
    let failed = 0;
    let unreconciled = 0;
    await syncClient.withTransaction([OUTBOX_STORE, VERSION_META_STORE, ...modelStores], async (scope) => {
      const restores: RowRestore[] = [];
      for (const result of matched) {
        if (!(await awaitsResult(scope, result.id))) continue;
        if (result.success) {
          await markSynced(scope, result.id);
          synced++;
        } else {
          await markFailed(scope, result.id, result.error ?? "unknown error", result.retryable);
          const reconciliation = reconciliations.get(result.id);
          if (!reconciliation && result.retryable === false) unreconciled++;
          const restore = reconciliation && (await planRestore(scope, reconciliation));
          if (restore) restores.push(restore);
          failed++;
        }
      }
      unreconciled += await restoreRows(scope, restores);
      await pruneSyncedEvents(scope);
    });
    const retryableFailure = matched.some((result) => !result.success && result.retryable !== false);
    return { synced, failed, unreconciled, matched: matched.length, retryableFailure };
  }

  /** Requests one pull page, reporting a refused contract before rethrowing. */
  async function requestPullPage(fromChangelogId: string | null): Promise<PullPage> {
    try {
      return await withTimeout(
        (signal) => pullHandler(fromChangelogId, signal, requestContext),
        requestTimeoutMs,
        "pullHandler"
      );
    } catch (error) {
      reportContractMismatch(error, "pull");
      throw error;
    }
  }

  /**
   * Applies pull pages until the server reports no more, saving after each
   * page only the cursor position it consumed safely. Between pages it pushes
   * the local edits made meanwhile, and stops if any are left to push.
   */
  async function pullChanges(overrideBackoff: boolean): Promise<void> {
    while (true) {
      setStatus("pulling");
      await cursor.load();
      if (stopped) return;
      const fromChangelogId = cursor.value;
      const { logs, hasMore } = await requestPullPage(fromChangelogId);
      const { applied, changes, skipped, validationFailed, halted, lastChangelogId } = await applyPull(
        syncClient,
        logs
      );
      cursor.advance(lastChangelogId);
      emit("pullcompleted", { applied, changes, skipped, validationFailed, halted });
      await cursor.save();
      // A halted page, or one that left the cursor in place, would only return the same rows again.
      if (stopped || !hasMore || halted || cursor.value === fromChangelogId) return;
      if (await pushPending(overrideBackoff)) return;
    }
  }

  /**
   * Push first, then pull only if nothing is left to push. The two never
   * overlap, so a pull never lands on an unsent local edit. A pull of several
   * pages pushes between them under the same rule.
   */
  async function runCycle(overrideBackoff: boolean): Promise<void> {
    try {
      await syncClient.withTransaction([OUTBOX_STORE], pruneSyncedEvents);
    } catch {
      // History cleanup is best-effort; a failure must not block pending pushes.
    }
    if (stopped) return;
    const pullBlocked = await pushPending(overrideBackoff);
    if (!stopped && !pullBlocked) await pullChanges(overrideBackoff);
  }

  /** Starts a cycle with its own retry policy, or joins the active cycle without changing that policy. */
  function runExclusive(overrideBackoff = false): Promise<void> {
    if (inFlightCycle !== null) return inFlightCycle;
    inFlightCycle = runCycle(overrideBackoff)
      .catch((error: unknown) => {
        // Report once per cycle, even when scheduled and forced callers share it.
        if (!stopped) {
          setStatus("error");
          if (!stopped && !(error instanceof ContractMismatchError)) emit("error", toSyncError(error));
        }
        throw error;
      })
      .finally(() => {
        inFlightCycle = null;
      });
    return inFlightCycle;
  }

  /** Sets `timer`, clearing it to `null` right before `tick` runs so tick's own reschedule guard works. */
  function scheduleTick(delay: number): void {
    timer = setTimeout(() => {
      timer = null;
      void tick();
    }, delay);
  }

  /** Runs one scheduled cycle and reschedules according to its failure count. */
  async function tick(): Promise<void> {
    if (stopped) return;
    try {
      await runExclusive();
      // stop() may have run while runExclusive() was in flight; don't
      // clobber the "stopped" status it already set.
      if (stopped) return;
      consecutiveFailures = 0;
      setStatus("idle");
    } catch {
      if (stopped) return;
      consecutiveFailures++;
    }
    // Guarded by `timer === null` because forceSync() may have already
    // rescheduled while this cycle was in flight (shared via runExclusive) —
    // without the guard both continuations would set `timer`, leaking the
    // first one uncleared.
    if (!stopped && timer === null) {
      const backoff = Math.min(
        consecutiveFailures > 0 ? backoffBaseMs * Math.pow(2, consecutiveFailures - 1) : intervalMs,
        backoffMaxMs
      );
      scheduleTick(backoff);
    }
  }

  let removeReconnectListeners: (() => void) | null = null;

  /** Attaches browser listeners once per started lifecycle, including after restart. */
  function listenForReconnect(): void {
    if (!syncOnReconnect || removeReconnectListeners !== null) return;
    const browserWindow = typeof window === "undefined" ? undefined : window;
    const browserDocument = typeof document === "undefined" ? undefined : document;
    /** Shares overlapping event requests through the worker's exclusive cycle. */
    function reconnect(): void {
      // runExclusive reports failures through the error event; event handlers have no caller to reject to.
      void worker.forceSync().catch(() => {});
    }
    /** A hidden-page event must not initiate network work. */
    function visibilityChanged(): void {
      if (browserDocument?.visibilityState === "visible") reconnect();
    }
    browserWindow?.addEventListener("online", reconnect);
    browserDocument?.addEventListener("visibilitychange", visibilityChanged);
    removeReconnectListeners = () => {
      browserWindow?.removeEventListener("online", reconnect);
      browserDocument?.removeEventListener("visibilitychange", visibilityChanged);
      removeReconnectListeners = null;
    };
  }

  const worker: SyncWorker = {
    get status() {
      return status;
    },
    start() {
      if (timer !== null || stopping !== null) return;
      stopped = false;
      listenForReconnect();
      void tick();
    },
    stop() {
      stopped = true;
      removeReconnectListeners?.();
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      // Install the drain guard before notifying listeners, which can call start().
      stopping ??= (inFlightCycle ?? Promise.resolve())
        .catch(() => {})
        .finally(() => {
          stopping = null;
        });
      setStatus("stopped");
      return stopping;
    },
    async forceSync(options) {
      if (stopped) return;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      try {
        await runExclusive(options?.overrideBackoff);
        // stop() may have run while runExclusive() was in flight; don't
        // clobber the "stopped" status it already set.
        if (!stopped) {
          consecutiveFailures = 0;
          setStatus("idle");
        }
      } finally {
        if (!stopped && timer === null) {
          scheduleTick(intervalMs);
        }
      }
    },
    on: emitter.on,
  };
  return worker;
}
