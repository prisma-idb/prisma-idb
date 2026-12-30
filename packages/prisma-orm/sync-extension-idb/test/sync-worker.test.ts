import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { validateRecord } from "@prisma-idb/target-idb/runtime";
import type { IdbContract } from "@prisma-idb/client-idb/orm";
import { ContractMismatchError } from "../src/core/contract-mismatch-error";
import { createSyncFetchHandlers } from "../src/core/fetch-handlers";
import { pushRequestBodySchema } from "../src/schemas";
import { createSyncWorker } from "../src/core/sync-worker";
import type { ContractMismatchEvent, PullCompletedEvent, PushCompletedEvent } from "../src/core/sync-worker";
import type { SyncIdbClient } from "../src/exports/client";
import type { LogWithRecord, OutboxEvent, PullPage } from "../src/types";
import { asAccessors, changelogId, createTestSyncClient, scanAll, lastPage } from "./helpers";
import { createSyncIdbClient } from "../src/exports/client";
import { defineContract } from "@prisma-idb/family-idb/contract-ts";
import idbFamilyPack from "@prisma-idb/family-idb/pack";
import idbTargetPack from "@prisma-idb/target-idb/pack";
import { OUTBOX_STORE, USERS_STORE, VERSION_META_STORE, SYNC_META_STORE, openTestDb, testDbName } from "./helpers";

// ── Stub client — for state-machine tests where push/pull correctness is
// irrelevant and only the worker's own timing/status logic is under test.
// getNextBatch()/applyPull() run against it for real, but a store scan
// against an empty stub always returns [], so runCycle's push/pull bodies
// are no-ops unless pushHandler/pullHandler themselves inject failures.

const emptyScope = {
  execute: async () => [],
  commit: async () => {},
  rollback: () => {},
};

function makeStubSyncClient(): SyncIdbClient<never> {
  return {
    contract: { domain: { namespaces: {} }, storage: { storageHash: "stub" } } as never,
    orm: {} as never,
    enums: {} as never,
    outbox: { hasPending: async () => false, pendingCount: async () => 0 },
    transaction: (async (_rootKeys: string[], fn: (tx: unknown) => unknown) => fn({})) as never,
    withoutTracking: (async (fn: (rawOrm: unknown) => unknown) => fn({})) as never,
    withTransaction: (async (_stores: string[], fn: (scope: unknown) => unknown) => fn(emptyScope)) as never,
    createSyncWorker: (() => {
      throw new Error("not used in these tests");
    }) as never,
    on: (() => () => {}) as never,
    verifyMarker: (async () => ({})) as never,
    close: async () => {},
    [Symbol.asyncDispose]: async () => {},
    rawClient: {
      orm: {} as never,
      enums: {} as never,
      transaction: (async (_rootKeys: string[], fn: (tx: unknown) => unknown) => fn({})) as never,
      withTransaction: (async (_stores: string[], fn: (scope: unknown) => unknown) => fn(emptyScope)) as never,
      verifyMarker: (async () => ({})) as never,
      close: async () => {},
      [Symbol.asyncDispose]: async () => {},
    },
  };
}

/** Builds a valid pull row for observable worker effects. */
const userLog = (changelogId: string, id: string): Extract<LogWithRecord, { record: unknown }> => ({
  changelogId,
  model: "User",
  operation: "create",
  keyPath: id,
  record: { id, name: id },
});

describe("SyncWorker — state machine", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("coalesces reconnect and visible-page events, detaches on stop, and reattaches on restart", async () => {
    const browserWindow = new EventTarget();
    const browserDocument = Object.assign(new EventTarget(), { visibilityState: "hidden" });
    vi.stubGlobal("window", browserWindow);
    vi.stubGlobal("document", browserDocument);
    const worker = createSyncWorker({
      syncClient: makeStubSyncClient(),
      pushHandler: async () => [],
      pullHandler: async () => lastPage(),
      syncOnReconnect: true,
    });
    const statuses: string[] = [];
    worker.on("statuschange", (status) => statuses.push(status));
    try {
      worker.start();
      await vi.advanceTimersByTimeAsync(0);
      statuses.length = 0;
      browserDocument.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
      expect(statuses).toEqual([]);

      browserWindow.dispatchEvent(new Event("online"));
      await vi.advanceTimersByTimeAsync(0);
      expect(statuses).toEqual(["pushing", "pulling", "idle"]);
      statuses.length = 0;

      browserWindow.dispatchEvent(new Event("online"));
      browserDocument.visibilityState = "visible";
      browserDocument.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
      expect(statuses).toEqual(["pushing", "pulling", "idle"]);
      await worker.stop();

      // A restarted worker must not retain subscriptions to its previous browser targets.
      const nextWindow = new EventTarget();
      const nextDocument = Object.assign(new EventTarget(), { visibilityState: "visible" });
      vi.stubGlobal("window", nextWindow);
      vi.stubGlobal("document", nextDocument);
      worker.start();
      await vi.advanceTimersByTimeAsync(0);
      statuses.length = 0;
      browserWindow.dispatchEvent(new Event("online"));
      browserDocument.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
      expect(statuses).toEqual([]);

      nextDocument.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
      expect(statuses).toEqual(["pushing", "pulling", "idle"]);
    } finally {
      await worker.stop();
      vi.unstubAllGlobals();
    }
  });

  it("leaves browser events to the consumer unless syncOnReconnect is enabled", async () => {
    const browserWindow = new EventTarget();
    const browserDocument = Object.assign(new EventTarget(), { visibilityState: "visible" });
    vi.stubGlobal("window", browserWindow);
    vi.stubGlobal("document", browserDocument);
    const worker = createSyncWorker({
      syncClient: makeStubSyncClient(),
      pushHandler: async () => [],
      pullHandler: async () => lastPage(),
    });
    const statuses: string[] = [];
    worker.on("statuschange", (status) => statuses.push(status));
    try {
      worker.start();
      await vi.advanceTimersByTimeAsync(0);
      statuses.length = 0;
      browserWindow.dispatchEvent(new Event("online"));
      browserDocument.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
      expect(statuses).toEqual([]);
    } finally {
      await worker.stop();
      vi.unstubAllGlobals();
    }
  });

  it("transitions idle -> pushing -> pulling -> idle on a clean cycle", async () => {
    const statuses: string[] = [];
    const worker = createSyncWorker({
      syncClient: makeStubSyncClient(),
      pushHandler: async () => [],
      pullHandler: async () => lastPage(),
    });
    worker.on("statuschange", (s) => statuses.push(s));

    worker.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(statuses).toEqual(["pushing", "pulling", "idle"]);
    expect(worker.status).toBe("idle");
  });

  it("delivers each event to every listener, and stops delivering to an unsubscribed one", async () => {
    const first: string[] = [];
    const second: string[] = [];
    const worker = createSyncWorker({
      syncClient: makeStubSyncClient(),
      pushHandler: async () => [],
      pullHandler: async () => lastPage(),
    });
    const unsubscribeFirst = worker.on("statuschange", (s) => first.push(s));
    worker.on("statuschange", (s) => second.push(s));

    await worker.forceSync();
    unsubscribeFirst();
    await worker.forceSync();

    expect(first).toEqual(["pushing", "pulling", "idle"]);
    expect(second).toEqual(["pushing", "pulling", "idle", "pushing", "pulling", "idle"]);
  });

  it.each([
    { value: "offline", message: "offline" },
    {
      value: {
        toString() {
          throw new Error("cannot stringify");
        },
      },
      message: "Sync cycle failed",
    },
  ])("wraps non-Error failures with message '$message' while preserving the rejection", async ({ value, message }) => {
    const worker = createSyncWorker({
      syncClient: makeStubSyncClient(),
      pushHandler: async () => [],
      pullHandler: async () => {
        throw value;
      },
    });
    const errors: Error[] = [];
    worker.on("error", (error) => errors.push(error));

    await expect(worker.forceSync()).rejects.toEqual(value);

    expect(errors[0]).toBeInstanceOf(Error);
    expect(errors[0]).toMatchObject({ message, cause: value });
  });

  it("preserves the sync failure and notifies remaining subscribers when listeners throw", async () => {
    const failure = new Error("pull failed");
    const worker = createSyncWorker({
      syncClient: makeStubSyncClient(),
      pushHandler: async () => [],
      pullHandler: async () => {
        throw failure;
      },
    });
    const statuses: string[] = [];
    const errors: Error[] = [];
    worker.on("statuschange", (status) => {
      if (status === "error") throw new Error("status listener failed");
    });
    worker.on("statuschange", (status) => statuses.push(status));
    worker.on("error", () => {
      throw new Error("error listener failed");
    });
    worker.on("error", (error) => errors.push(error));

    await expect(worker.forceSync()).rejects.toThrow(failure);

    expect(statuses).toEqual(["pushing", "pulling", "error"]);
    expect(worker.status).toBe("error");
    expect(errors).toEqual([failure]);
  });

  it("suppresses the error event when a statuschange listener stops the worker on error", async () => {
    const failure = new Error("pull failed");
    const worker = createSyncWorker({
      syncClient: makeStubSyncClient(),
      pushHandler: async () => [],
      pullHandler: async () => {
        throw failure;
      },
    });
    const errors: Error[] = [];
    worker.on("statuschange", (status) => {
      if (status === "error") worker.stop();
    });
    worker.on("error", (error) => errors.push(error));

    await expect(worker.forceSync()).rejects.toThrow(failure);

    expect(worker.status).toBe("stopped");
    expect(errors).toEqual([]);
  });

  it("start() is a no-op when already running", async () => {
    let pullCalls = 0;
    const worker = createSyncWorker({
      syncClient: makeStubSyncClient(),
      pushHandler: async () => [],
      pullHandler: async () => {
        pullCalls++;
        return lastPage([]);
      },
      intervalMs: 10_000,
    });

    worker.start();
    worker.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(pullCalls).toBe(1);
  });

  it("stop() prevents the next scheduled cycle", async () => {
    let pullCalls = 0;
    const worker = createSyncWorker({
      syncClient: makeStubSyncClient(),
      pushHandler: async () => [],
      pullHandler: async () => {
        pullCalls++;
        return lastPage([]);
      },
      intervalMs: 1_000,
    });

    worker.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(pullCalls).toBe(1);
    expect(worker.status).toBe("idle");

    worker.stop();
    expect(worker.status).toBe("stopped");

    await vi.advanceTimersByTimeAsync(10_000);
    expect(pullCalls).toBe(1);
  });

  it("grows backoff exponentially on consecutive failures, capped at backoffMaxMs", async () => {
    const worker = createSyncWorker({
      syncClient: makeStubSyncClient(),
      pushHandler: async () => [],
      pullHandler: async () => {
        throw new Error("pull failed");
      },
      backoffBaseMs: 1_000,
      backoffMaxMs: 5_000,
    });
    const statuses: string[] = [];
    const errors: Error[] = [];
    worker.on("statuschange", (s) => statuses.push(s));
    worker.on("error", (error) => {
      expect(worker.status).toBe("error");
      errors.push(error);
    });

    worker.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(worker.status).toBe("error");
    expect(errors).toEqual([new Error("pull failed")]);

    // 1st retry: backoffBaseMs * 2^0 = 1000ms
    await vi.advanceTimersByTimeAsync(999);
    expect(statuses.filter((s) => s === "pulling")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(statuses.filter((s) => s === "pulling")).toHaveLength(2);

    // 2nd retry: backoffBaseMs * 2^1 = 2000ms
    await vi.advanceTimersByTimeAsync(1_999);
    expect(statuses.filter((s) => s === "pulling")).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(statuses.filter((s) => s === "pulling")).toHaveLength(3);

    // 3rd retry: backoffBaseMs * 2^2 = 4000ms (still under the 5000ms cap, so
    // this one isn't clamped yet).
    await vi.advanceTimersByTimeAsync(3_999);
    expect(statuses.filter((s) => s === "pulling")).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(statuses.filter((s) => s === "pulling")).toHaveLength(4);

    // 4th retry would naturally be backoffBaseMs * 2^3 = 8000ms, but that
    // exceeds backoffMaxMs = 5000ms — verify it's actually clamped down to
    // 5000ms rather than firing at the uncapped 8000ms.
    await vi.advanceTimersByTimeAsync(4_999);
    expect(statuses.filter((s) => s === "pulling")).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(statuses.filter((s) => s === "pulling")).toHaveLength(5);
  });

  it("resets backoff to consecutiveFailures = 0 after a successful cycle", async () => {
    let shouldFail = true;
    const worker = createSyncWorker({
      syncClient: makeStubSyncClient(),
      pushHandler: async () => [],
      pullHandler: async () => {
        if (shouldFail) throw new Error("first cycle fails");
        return lastPage([]);
      },
      backoffBaseMs: 1_000,
      intervalMs: 500,
    });

    worker.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(worker.status).toBe("error");

    shouldFail = false;
    await vi.advanceTimersByTimeAsync(1_000); // first backoff retry succeeds
    expect(worker.status).toBe("idle");

    // Next tick uses the normal interval (500ms), not another backoff step —
    // confirms consecutiveFailures was reset to 0.
    const statuses: string[] = [];
    worker.on("statuschange", (s) => statuses.push(s));
    await vi.advanceTimersByTimeAsync(499);
    expect(statuses).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(statuses).toContain("pushing");
  });

  it("aborts a hung handler after requestTimeoutMs and surfaces it as a cycle failure", async () => {
    let receivedSignal: AbortSignal | undefined;
    const worker = createSyncWorker({
      syncClient: makeStubSyncClient(),
      pushHandler: async () => [],
      pullHandler: (_from, signal) => {
        receivedSignal = signal;
        return new Promise(() => {}); // never resolves
      },
      requestTimeoutMs: 5_000,
    });

    worker.start();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(worker.status).toBe("error");
    expect(receivedSignal?.aborted).toBe(true);
  });

  it("forceSync() de-duplicates against an already-in-flight cycle instead of starting a second one", async () => {
    let pullCalls = 0;
    let resolvePull: (() => void) | undefined;
    const worker = createSyncWorker({
      syncClient: makeStubSyncClient(),
      pushHandler: async () => [],
      pullHandler: () => {
        pullCalls++;
        return new Promise((resolve) => {
          resolvePull = () => resolve(lastPage());
        });
      },
    });

    const first = worker.forceSync();
    await vi.advanceTimersByTimeAsync(0);
    const second = worker.forceSync({ overrideBackoff: true });

    resolvePull?.();
    await Promise.all([first, second]);

    expect(pullCalls).toBe(1);
  });
});

describe("SyncWorker — push/pull correctness (real client)", () => {
  // forceSync() reschedules a real setTimeout(intervalMs) on completion
  // unless the worker is stopped — track and stop every worker created in
  // this block so none of them fire (and touch a torn-down client) after
  // their test has finished.
  const workers: ReturnType<typeof createSyncWorker>[] = [];

  function trackedWorker(options: Parameters<typeof createSyncWorker>[0]): ReturnType<typeof createSyncWorker> {
    const worker = createSyncWorker(options);
    workers.push(worker);
    return worker;
  }

  afterEach(async () => {
    await Promise.all(workers.splice(0).map((worker) => worker.stop()));
    vi.useRealTimers();
  });

  it.each(["success", "rejection", "timeout"])(
    "stop() drains an in-flight push without late events (%s)",
    async (outcome) => {
      const { client } = await createTestSyncClient();
      await asAccessors(client.orm)["users"]!.create({ id: "u1", name: "Alice" });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      let finishPush!: () => void;
      let enteredPush!: () => void;
      const pushing = new Promise<void>((resolve) => {
        enteredPush = resolve;
      });
      const worker = trackedWorker({
        syncClient: client,
        pushHandler: (events) =>
          new Promise((resolve, reject) => {
            finishPush = () =>
              outcome === "rejection"
                ? reject(new Error("offline"))
                : resolve(events.map(({ id }) => ({ id, success: true })));
            enteredPush();
          }),
        pullHandler: async () => lastPage([userLog(changelogId(1), "late")]),
        requestTimeoutMs: 100,
      });
      const events: unknown[] = [];
      worker.on("statuschange", (event) => events.push(event));
      worker.on("pushcompleted", (event) => events.push(event));
      worker.on("pullcompleted", (event) => events.push(event));
      worker.on("error", (event) => events.push(event));
      const cycle = worker.forceSync().catch(() => {});
      await pushing;

      let drained = false;
      const stopping = worker.stop();
      void stopping.then(() => {
        drained = true;
      });
      await Promise.resolve();
      expect(drained).toBe(false);
      const eventsAtStop = [...events];
      // Neither a forced cycle nor start() may revive a worker while it drains.
      worker.start();
      const forcedWhileStopping = worker.forceSync();
      if (outcome === "timeout") await vi.advanceTimersByTimeAsync(100);
      else finishPush();
      await Promise.all([stopping, cycle, forcedWhileStopping]);
      // A transport that ignores its aborted signal must have no effects when it finally resolves.
      if (outcome === "timeout") {
        finishPush();
        await vi.advanceTimersByTimeAsync(0);
      }
      await worker.forceSync();
      await worker.stop();

      expect(worker.status).toBe("stopped");
      expect(events).toEqual(eventsAtStop);
      expect(await asAccessors(client.orm)["users"]!.findUnique("late")).toBeNull();
      const outbox = await scanAll(client, "_idb_sync_outbox");
      expect(outbox).toMatchObject(outcome !== "success" ? [{ synced: false, tries: 1 }] : [{ synced: true }]);
      await client.close();
    }
  );

  it("start() resumes syncing and scheduled cycles on the same worker after await stop()", async () => {
    const { client } = await createTestSyncClient();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const cursors: (string | null)[] = [];
    const worker = trackedWorker({
      syncClient: client,
      pushHandler: async (events) => events.map(({ id }) => ({ id, success: true })),
      pullHandler: async (cursor) => {
        cursors.push(cursor);
        if (cursor === null) return lastPage([userLog(changelogId(1), "before-stop")]);
        if (cursor === changelogId(1)) return lastPage([userLog(changelogId(2), "after-restart")]);
        return lastPage([]);
      },
      intervalMs: 1_000,
    });
    function nextIdle(): Promise<void> {
      return new Promise((resolve) => {
        const unsubscribe = worker.on("statuschange", (status) => {
          if (status === "idle") {
            unsubscribe();
            resolve();
          }
        });
      });
    }

    const firstCycle = nextIdle();
    worker.start();
    await firstCycle;
    await worker.stop();
    expect(worker.status).toBe("stopped");
    await asAccessors(client.orm)["users"]!.create({ id: "local", name: "Local" });

    const restartedCycle = nextIdle();
    worker.start();
    await restartedCycle;

    expect(worker.status).toBe("idle");
    expect(await scanAll(client, "users")).toEqual([
      { id: "after-restart", name: "after-restart" },
      { id: "before-stop", name: "before-stop" },
      { id: "local", name: "Local" },
    ]);
    expect(await scanAll(client, "_idb_sync_outbox")).toMatchObject([{ synced: true }]);
    expect(cursors).toEqual([null, changelogId(1)]);

    const scheduledCycle = nextIdle();
    await vi.advanceTimersByTimeAsync(1_000);
    await scheduledCycle;
    expect(cursors).toEqual([null, changelogId(1), changelogId(2)]);
    await worker.stop();
    await client.close();
  });

  it.each(["success", "retryable", "permanent", "transport"] as const)(
    "publishes committed outbox status once per push batch (%s)",
    async (outcome) => {
      const { client } = await createTestSyncClient();
      expect(await client.outbox.hasPending()).toBe(false);
      expect(await client.outbox.pendingCount()).toBe(0);
      await asAccessors(client.orm)["users"]!.createAll([
        { id: "u1", name: "Alice" },
        { id: "u2", name: "Bob" },
      ]);
      expect(await client.outbox.hasPending()).toBe(true);
      expect(await client.outbox.pendingCount()).toBe(2);
      const snapshots: Promise<{ pending: boolean; count: number; rows: unknown[] }>[] = [];
      client.on("outboxchange", () => {
        snapshots.push(
          Promise.all([
            client.outbox.hasPending(),
            client.outbox.pendingCount(),
            scanAll(client, "_idb_sync_outbox"),
          ]).then(([pending, count, rows]) => ({ pending, count, rows }))
        );
      });
      const worker = trackedWorker({
        syncClient: client,
        pushHandler: async (events) => {
          if (outcome === "transport") throw new Error("offline");
          return events.map(({ id }) => ({
            id,
            success: outcome === "success",
            retryable: outcome !== "permanent",
            error: "rejected",
          }));
        },
        pullHandler: async () => lastPage(),
      });

      if (outcome === "transport") await expect(worker.forceSync()).rejects.toThrow("offline");
      else await worker.forceSync();

      const pending = outcome === "retryable" || outcome === "transport";
      const row = outcome === "success" ? { synced: true, tries: 0 } : { synced: false, tries: 1, retryable: pending };
      expect(await Promise.all(snapshots)).toMatchObject([{ pending, count: pending ? 2 : 0, rows: [row, row] }]);
      await worker.stop();
      await client.close();
    }
  );

  async function seedAcknowledgedEvents(client: SyncIdbClient<IdbContract>, count: number): Promise<void> {
    await client.withTransaction(["_idb_sync_outbox"], async (scope) => {
      for (let i = 0; i < count; i++) {
        const event: OutboxEvent = {
          id: `history-${String(i).padStart(3, "0")}`,
          entityType: "User",
          operation: "create",
          payload: {},
          createdAt: new Date(i),
          synced: true,
          syncedAt: null,
          lastAttemptedAt: null,
          tries: 0,
          lastError: null,
          migrationError: null,
          retryable: true,
          versionMetaId: null,
          groupId: null,
        };
        await scope.execute({ kind: "put", storeName: "_idb_sync_outbox", record: event } as never);
      }
    });
  }

  it("preserves a push failure whose string conversion throws and records a retryable outbox error", async () => {
    const { client } = await createTestSyncClient();
    await asAccessors(client.orm)["users"]!.create({ id: "u1", name: "Alice" });
    const failure = {
      toString() {
        throw new Error("cannot stringify");
      },
    };
    const worker = trackedWorker({
      syncClient: client,
      pushHandler: async () => {
        throw failure;
      },
      pullHandler: async () => lastPage(),
    });
    const errors: Error[] = [];
    worker.on("error", (error) => errors.push(error));

    await expect(worker.forceSync()).rejects.toEqual(failure);

    expect(worker.status).toBe("error");
    expect(errors).toEqual([new Error("Sync cycle failed", { cause: failure })]);
    expect(errors[0]?.cause).toEqual(failure);
    expect(await scanAll(client, "_idb_sync_outbox")).toMatchObject([
      { tries: 1, lastError: "Sync cycle failed", synced: false, retryable: true },
    ]);
    await client.close();
  });

  it("reports the transport failure when recording the failed attempt also fails", async () => {
    const { client } = await createTestSyncClient();
    await asAccessors(client.orm)["users"]!.create({ id: "u1", name: "Alice" });
    const transportFailure = new TypeError("Network request failed");
    const bookkeepingFailure = new Error("QuotaExceededError");
    const withTransaction = client.withTransaction.bind(client);
    // The transaction that records the failed attempt spans the outbox and the version metadata.
    vi.spyOn(client, "withTransaction").mockImplementation(((stores, fn) =>
      stores.includes("_idb_sync_version_meta") && stores.length === 2
        ? Promise.reject(bookkeepingFailure)
        : withTransaction(stores, fn)) as typeof client.withTransaction);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const worker = trackedWorker({
      syncClient: client,
      pushHandler: async () => {
        throw transportFailure;
      },
      pullHandler: async () => lastPage(),
    });
    const errors: Error[] = [];
    worker.on("error", (error) => errors.push(error));

    try {
      await expect(worker.forceSync()).rejects.toBe(transportFailure);
      expect(errors).toEqual([transportFailure]);
      expect(consoleError).toHaveBeenCalledWith(
        "[prisma-idb] Could not record a failed push attempt",
        bookkeepingFailure
      );
    } finally {
      vi.restoreAllMocks();
      await client.close();
    }
  });

  it.each(["push", "pull"] as const)("emits one error for overlapping forced cycles when %s fails", async (during) => {
    const { client } = await createTestSyncClient();
    await asAccessors(client.orm)["users"]!.create({ id: "u1", name: "Alice" });
    const failure = new TypeError("Network request failed", { cause: "offline" });
    const worker = trackedWorker({
      syncClient: client,
      pushHandler: async (events) => {
        if (during === "push") throw failure;
        return events.map((event) => ({ id: event.id, success: true }));
      },
      pullHandler: async () => {
        throw failure;
      },
    });
    const errors: Error[] = [];
    worker.on("error", (error) => {
      expect(worker.status).toBe("error");
      errors.push(error);
    });

    await Promise.all([
      expect(worker.forceSync()).rejects.toThrow(failure),
      expect(worker.forceSync()).rejects.toThrow(failure),
    ]);

    expect(worker.status).toBe("error");
    expect(errors).toEqual([failure]);
    expect(errors[0]).toBeInstanceOf(TypeError);
    expect(errors[0]).toMatchObject({ cause: "offline" });
  });

  describe("acknowledged retention", () => {
    it("continues pushing and pulling when cycle-start pruning fails", async () => {
      const { client } = await createTestSyncClient();
      await seedAcknowledgedEvents(client, 105);
      await asAccessors(client.orm)["users"]!.create({ id: "u1", name: "Alice" });
      const pushHandler = async (events: OutboxEvent[]) => events.map((event) => ({ id: event.id, success: true }));
      const pullHandler = async () => lastPage([userLog(changelogId(1), "remote")]);
      const worker = trackedWorker({ syncClient: client, pushHandler, pullHandler });
      const spy = vi.spyOn(client, "withTransaction").mockRejectedValueOnce(new Error("cleanup failure"));

      try {
        await expect(worker.forceSync()).resolves.toBeUndefined();
      } finally {
        spy.mockRestore();
      }

      expect(await scanAll(client, "users")).toEqual([
        { id: "remote", name: "remote" },
        { id: "u1", name: "Alice" },
      ]);
      expect(worker.status).toBe("idle");
      const retained = await scanAll(client, "_idb_sync_outbox");
      expect(retained).toHaveLength(100);
      expect(retained.every((event) => event["synced"] === true)).toBe(true);
    });

    it("prunes existing history during an idle cycle and remains idempotent", async () => {
      const { client } = await createTestSyncClient();
      await seedAcknowledgedEvents(client, 105);
      const worker = trackedWorker({
        syncClient: client,
        pushHandler: async () => [],
        pullHandler: async () => lastPage(),
      });

      await worker.forceSync();

      const retained = await scanAll(client, "_idb_sync_outbox");
      expect(retained).toHaveLength(100);
      expect(retained[0]?.["id"]).toBe("history-005");
      await worker.forceSync();
      expect(await scanAll(client, "_idb_sync_outbox")).toEqual(retained);
    });
    it("bounds history after each result batch and counts every success", async () => {
      const { client } = await createTestSyncClient();
      await seedAcknowledgedEvents(client, 100);
      for (let i = 0; i < 45; i++) await asAccessors(client.orm)["users"]!.create({ id: `u${i}`, name: `User ${i}` });
      const retainedCounts: number[] = [];
      const batchSizes: number[] = [];
      const worker = trackedWorker({
        syncClient: client,
        pushHandler: async (events) => {
          retainedCounts.push((await scanAll(client, "_idb_sync_outbox")).filter((e) => e["synced"]).length);
          batchSizes.push(events.length);
          return [...events].reverse().map((e) => ({ id: e.id, success: true }));
        },
        pullHandler: async () => {
          retainedCounts.push((await scanAll(client, "_idb_sync_outbox")).filter((e) => e["synced"]).length);
          return lastPage([]);
        },
      });
      const completed: PushCompletedEvent[] = [];
      worker.on("pushcompleted", (event) => completed.push(event));

      await worker.forceSync();

      expect(batchSizes).toEqual([20, 20, 5]);
      expect(retainedCounts).toEqual([100, 100, 100, 100]);
      expect(completed).toEqual([{ synced: 45, failed: 0, unreconciled: 0, pullBlocked: false }]);
      expect(await scanAll(client, "_idb_sync_outbox")).toHaveLength(100);
    });

    it.each(["during cleanup", "after cleanup"])(
      "rolls back result writes, reconciliation and pruning on failure %s",
      async (failure) => {
        const { client } = await createTestSyncClient();
        await seedAcknowledgedEvents(client, 100);
        await asAccessors(client.orm)["users"]!.create({ id: "accepted", name: "Accepted" });
        await asAccessors(client.orm)["users"]!.create({ id: "rejected", name: "Local" });
        const beforeOutbox = await scanAll(client, "_idb_sync_outbox");
        const beforeMeta = await scanAll(client, "_idb_sync_version_meta");
        const beforeUsers = await scanAll(client, "users");
        const deleted: string[] = [];
        const reconciled: unknown[] = [];
        const original = client.withTransaction.bind(client);
        const spy = vi.spyOn(client, "withTransaction").mockImplementation(((stores, fn) =>
          original(stores, async (scope) => {
            if (!stores.includes("_idb_sync_version_meta") || !stores.includes("_idb_sync_outbox")) return fn(scope);
            const execute = scope.execute.bind(scope);
            scope.execute = async (plan) => {
              const rows = await execute(plan);
              if (plan.kind === "put" && plan.storeName === "users") reconciled.push(plan.record);
              if (plan.kind === "delete" && plan.storeName === "_idb_sync_outbox") {
                deleted.push(String(plan.key));
                if (failure === "during cleanup") throw new Error("cleanup failure");
              }
              return rows;
            };
            await fn(scope);
            throw new Error("result transaction failure");
          })) as typeof client.withTransaction);
        const pullHandler = async () => lastPage([userLog(changelogId(1), "remote")]);
        const worker = trackedWorker({
          syncClient: client,
          pushHandler: async (events) =>
            [...events].reverse().map((event) =>
              event.versionMetaId === 'User::"rejected"'
                ? {
                    id: event.id,
                    success: false,
                    retryable: false,
                    error: "rejected",
                    record: { id: "rejected", name: "Server" },
                  }
                : { id: event.id, success: true }
            ),
          pullHandler,
        });
        try {
          await expect(worker.forceSync()).rejects.toThrow(
            failure === "during cleanup" ? "cleanup failure" : "result transaction failure"
          );
        } finally {
          spy.mockRestore();
        }

        expect(deleted).toEqual(["history-000"]);
        expect(reconciled).toEqual([{ id: "rejected", name: "Server" }]);
        expect(await scanAll(client, "_idb_sync_outbox")).toEqual(beforeOutbox);
        expect(await scanAll(client, "_idb_sync_version_meta")).toEqual(beforeMeta);
        expect(await scanAll(client, "users")).toEqual(beforeUsers);
      }
    );
  });

  it("pushes queued outbox events, marks them synced on success, and emits pushcompleted", async () => {
    const { client } = await createTestSyncClient();
    await asAccessors(client.orm)["users"]!.create({ id: "u1", name: "Alice" });

    const pushed: OutboxEvent[] = [];
    const worker = trackedWorker({
      syncClient: client,
      pushHandler: async (events) => {
        pushed.push(...events);
        return events.map((e) => ({ id: e.id, success: true }));
      },
      pullHandler: async () => lastPage(),
    });

    let pushCompleted: PushCompletedEvent | undefined;
    worker.on("pushcompleted", (p) => {
      pushCompleted = p;
    });

    await worker.forceSync();

    expect(pushed).toHaveLength(1);
    expect(pushed[0]!.entityType).toBe("User");
    expect(pushCompleted).toEqual({ synced: 1, failed: 0, unreconciled: 0, pullBlocked: false });

    const outbox = await scanAll(client, "_idb_sync_outbox");
    expect((outbox[0] as { synced: boolean }).synced).toBe(true);
  });

  it("pushes a create queued before a nullable field existed with that field as null", async () => {
    // The contract has gained `nickname` since the event was queued.
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: { User: { store: "users", key: "id", fields: { id: "String", name: "String", nickname: "String?" } } },
    }) as unknown as IdbContract;
    const name = testDbName();
    (await openTestDb(name, [USERS_STORE, OUTBOX_STORE, VERSION_META_STORE, SYNC_META_STORE])).close();
    const client = createSyncIdbClient({ contract, dbName: name, trackedModels: "*" });
    const queued: OutboxEvent = {
      id: "queued-before-nickname",
      entityType: "User",
      operation: "create",
      payload: { id: "u1", name: "Alice" },
      createdAt: new Date(),
      synced: false,
      syncedAt: null,
      lastAttemptedAt: null,
      tries: 0,
      lastError: null,
      migrationError: null,
      retryable: true,
      versionMetaId: null,
      groupId: null,
    };
    await client.withTransaction(["_idb_sync_outbox"], async (scope) => {
      await scope.execute({ kind: "add", storeName: "_idb_sync_outbox", record: queued } as never);
    });
    expect(validateRecord(contract, "User", queued.payload).ok).toBe(false);

    const pushed: OutboxEvent[] = [];
    const worker = trackedWorker({
      syncClient: client,
      pushHandler: async (events) => {
        pushed.push(...events);
        return events.map((e) => ({ id: e.id, success: true }));
      },
      pullHandler: async () => lastPage(),
    });
    await worker.forceSync();

    expect(pushed.map((event) => event.payload)).toEqual([{ id: "u1", name: "Alice", nickname: null }]);
    expect(validateRecord(contract, "User", pushed[0]!.payload)).toEqual({ ok: true });
    // The stored event keeps the payload it was queued with.
    const stored = (await scanAll(client, "_idb_sync_outbox")).find((event) => event["id"] === queued.id);
    expect(stored?.["payload"]).toEqual({ id: "u1", name: "Alice" });
    await client.close();
  });

  it("marks a failed push event non-fatally (retryable) and emits the failure count", async () => {
    const { client } = await createTestSyncClient();
    await asAccessors(client.orm)["users"]!.create({ id: "u1", name: "Alice" });

    const worker = trackedWorker({
      syncClient: client,
      pushHandler: async (events) => events.map((e) => ({ id: e.id, success: false, error: "server rejected" })),
      pullHandler: async () => lastPage(),
    });

    let pushCompleted: PushCompletedEvent | undefined;
    worker.on("pushcompleted", (p) => {
      pushCompleted = p;
    });

    await worker.forceSync();

    expect(pushCompleted).toEqual({ synced: 0, failed: 1, unreconciled: 0, pullBlocked: true });
    const outbox = await scanAll(client, "_idb_sync_outbox");
    expect((outbox[0] as { tries: number; lastError: string }).tries).toBe(1);
    expect((outbox[0] as { tries: number; lastError: string }).lastError).toBe("server rejected");
  });

  it.each([true, false])("ignores results for unsent events (success = %s)", async (success) => {
    const { client } = await createTestSyncClient();
    await asAccessors(client.orm)["users"]!.create({ id: "u1", name: "Alice" });
    await asAccessors(client.orm)["users"]!.create({ id: "u2", name: "Bob" });
    const before = await scanAll(client, "_idb_sync_outbox");
    const metaBefore = await scanAll(client, "_idb_sync_version_meta");
    let unsent: Record<string, unknown> | undefined;
    const worker = trackedWorker({
      syncClient: client,
      batchSize: 1,
      pushHandler: async (events) => {
        unsent = before.find((event) => event["id"] !== events[0]!.id)!;
        return [
          { id: events[0]!.id, success: false, error: "temporary failure", retryable: true },
          { id: unsent["id"] as string, success, error: "rejected", retryable: false, record: null },
          { id: "unknown-event", success },
        ];
      },
      pullHandler: async () => lastPage(),
    });
    let completed: PushCompletedEvent | undefined;
    worker.on("pushcompleted", (event) => (completed = event));

    await worker.forceSync();

    expect(completed).toEqual({ synced: 0, failed: 1, unreconciled: 0, pullBlocked: true });
    expect((await scanAll(client, "_idb_sync_outbox")).find((event) => event["id"] === unsent!["id"])).toEqual(unsent);
    expect(
      (await scanAll(client, "_idb_sync_version_meta")).find((meta) => meta["id"] === unsent!["versionMetaId"])
    ).toEqual(metaBefore.find((meta) => meta["id"] === unsent!["versionMetaId"]));
    expect(await scanAll(client, "users")).toHaveLength(2);
  });

  it("keeps events omitted from push results pending without counting a try", async () => {
    const { client } = await createTestSyncClient();
    await asAccessors(client.orm)["users"]!.create({ id: "u1", name: "Alice" });
    await asAccessors(client.orm)["posts"]!.create({ id: "p1", title: "Hello", authorId: "u1" });

    const batches: OutboxEvent[][] = [];
    const worker = trackedWorker({
      syncClient: client,
      pushHandler: async (events) => {
        batches.push([...events]);
        if (batches.length === 1) {
          return [{ id: events[0]!.id, success: false, error: "temporary failure", retryable: true }];
        }
        return events.map((event) => ({ id: event.id, success: true }));
      },
      pullHandler: async () => lastPage(),
    });

    await worker.forceSync();
    const firstBatch = batches[0]!;
    expect(firstBatch).toHaveLength(2);
    const outbox = await scanAll(client, "_idb_sync_outbox");
    expect(outbox.find((event) => event["id"] === firstBatch[0]!.id)).toMatchObject({
      synced: false,
      retryable: true,
      tries: 1,
    });
    expect(outbox.find((event) => event["id"] === firstBatch[1]!.id)).toMatchObject({
      synced: false,
      retryable: true,
      tries: 0,
    });

    // The failed event waits out its backoff (1 s by default) before the next attempt.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 1_001 });
    try {
      await worker.forceSync();
    } finally {
      vi.useRealTimers();
    }
    expect(batches[1]!.map((event) => event.id)).toEqual(firstBatch.map((event) => event.id));
    expect((await scanAll(client, "_idb_sync_outbox")).every((event) => event["synced"])).toBe(true);
  });

  it("reports applied creates, updates and deletes, including ownership revocations, without skipped entries", async () => {
    const { client } = await createTestSyncClient();
    await client.withoutTracking(async (orm) => {
      for (const id of ["updated", "deleted", "revoked"]) {
        await asAccessors(orm)["users"]!.create({ id, name: "Before" });
      }
    });
    const created = userLog(changelogId(1), "created");
    const worker = trackedWorker({
      syncClient: client,
      pushHandler: async () => [],
      pullHandler: async () =>
        lastPage([
          created,
          { ...userLog(changelogId(2), "updated"), operation: "update", record: { id: "updated", name: "After" } },
          { ...userLog(changelogId(3), "deleted"), operation: "delete", record: null },
          { ...userLog(changelogId(4), "revoked"), operation: "update", record: null },
          created,
          { ...userLog(changelogId(5), "invalid"), record: { id: "invalid", name: 42 } },
          { ...userLog(changelogId(6), "unknown"), model: "Unknown" },
        ]),
    });
    const completed: PullCompletedEvent[] = [];
    worker.on("pullcompleted", (event) => completed.push(event));

    await worker.forceSync();

    expect(completed).toEqual([
      {
        applied: 4,
        changes: [
          { model: "User", key: "created", op: "create" },
          { model: "User", key: "updated", op: "update" },
          { model: "User", key: "deleted", op: "delete" },
          { model: "User", key: "revoked", op: "delete" },
        ],
        skipped: 3,
        validationFailed: 1,
        halted: false,
      },
    ]);
    expect(await scanAll(client, "users")).toEqual([
      { id: "created", name: "created" },
      { id: "updated", name: "After" },
    ]);
  });

  it.each([false, true])("reports native Bytes keys after deletion and recreation (compound: %s)", async (compound) => {
    const keyPath = compound ? ["tenant", "id"] : "id";
    const dbName = testDbName();
    (
      await openTestDb(dbName, [{ name: "assets", keyPath }, OUTBOX_STORE, VERSION_META_STORE, SYNC_META_STORE])
    ).close();
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: { Asset: { store: "assets", key: keyPath, fields: { tenant: "String", id: "Bytes", name: "String" } } },
    }) as unknown as IdbContract;
    const client = createSyncIdbClient({ contract, dbName, trackedModels: "*" });
    const worker = trackedWorker({
      syncClient: client,
      pushHandler: async () => [],
      pullHandler: async () =>
        lastPage(
          (["create", "delete", "delete", "create"] as const).map((operation, index) => ({
            changelogId: changelogId(index + 1),
            model: "Asset",
            operation,
            keyPath: compound ? ["t1", "AQI="] : "AQI=",
            record: operation === "delete" ? null : { tenant: "t1", id: "AQI=", name: "Remote" },
          }))
        ),
    });
    const completed: PullCompletedEvent[] = [];
    worker.on("pullcompleted", (event) => completed.push(event));
    try {
      await worker.forceSync();

      const key = new Uint8Array([1, 2]);
      expect(completed[0]?.changes).toEqual(
        ["create", "delete", "delete", "create"].map((op) => ({
          model: "Asset",
          key: compound ? ["t1", key] : key,
          op,
        }))
      );
      expect(await scanAll(client, "assets")).toEqual([{ tenant: "t1", id: key, name: "Remote" }]);
    } finally {
      await worker.stop();
      await client.close();
    }
  });
  describe("contract check", () => {
    it("passes the client contract's storage hash to both handlers", async () => {
      const { client } = await createTestSyncClient();
      await asAccessors(client.orm)["users"]!.create({ id: "u1", name: "Alice" });
      const storageHashes: string[] = [];
      const worker = trackedWorker({
        syncClient: client,
        pushHandler: async (events, _signal, context) => {
          storageHashes.push(context.storageHash);
          return events.map((event) => ({ id: event.id, success: true }));
        },
        pullHandler: async (_from, _signal, context) => {
          storageHashes.push(context.storageHash);
          return lastPage([]);
        },
      });

      await worker.forceSync();

      const expected = client.contract.storage.storageHash;
      expect(storageHashes).toEqual([expected, expected]);
    });

    it("leaves the cursor untouched and reports the mismatch when a pull is refused", async () => {
      const { client } = await createTestSyncClient();
      const seed = trackedWorker({
        syncClient: client,
        pushHandler: async () => [],
        pullHandler: async () => lastPage([userLog(changelogId(7), "u7")]),
      });
      await seed.forceSync();
      await seed.stop();
      const worker = trackedWorker({
        syncClient: client,
        pushHandler: async () => [],
        pullHandler: createSyncFetchHandlers({
          pushUrl: "https://sync.test/push",
          pullUrl: "https://sync.test/pull",
          fetch: async () => new Response("Contract mismatch", { status: 409 }),
        }).pullHandler,
      });
      const mismatches: ContractMismatchEvent[] = [];
      const errors: Error[] = [];
      worker.on("contractmismatch", (event) => mismatches.push(event));
      worker.on("error", (error) => errors.push(error));

      await expect(worker.forceSync()).rejects.toBeInstanceOf(ContractMismatchError);

      expect(mismatches).toEqual([{ during: "pull" }]);
      expect(errors).toEqual([]);
      await worker.stop();
      const from: (string | null)[] = [];
      const recovered = trackedWorker({
        syncClient: client,
        pushHandler: async () => [],
        pullHandler: async (cursor) => {
          from.push(cursor);
          return lastPage([]);
        },
      });
      await recovered.forceSync();
      expect(from).toEqual([changelogId(7)]);
    });

    it("keeps refused edits queued and unchanged, and sends them once the server accepts", async () => {
      const { client } = await createTestSyncClient();
      await asAccessors(client.orm)["users"]!.create({ id: "u1", name: "Alice" });
      const queued = await scanAll(client, "_idb_sync_outbox");

      let refuse = true;
      const worker = trackedWorker({
        syncClient: client,
        pushHandler: createSyncFetchHandlers({
          pushUrl: "https://sync.test/push",
          pullUrl: "https://sync.test/pull",
          fetch: async (input, init) => {
            if (refuse) return new Response("Contract mismatch", { status: 409 });
            const { events } = pushRequestBodySchema.parse(await new Request(input, init).json());
            return Response.json(events.map((event) => ({ id: event.id, success: true })));
          },
        }).pushHandler,
        pullHandler: async () => lastPage(),
      });
      const mismatches: ContractMismatchEvent[] = [];
      const errors: Error[] = [];
      worker.on("contractmismatch", (event) => mismatches.push(event));
      worker.on("error", (error) => errors.push(error));

      await expect(worker.forceSync()).rejects.toBeInstanceOf(ContractMismatchError);

      expect(mismatches).toEqual([{ during: "push" }]);
      expect(errors).toEqual([]);
      const [refused] = await scanAll(client, "_idb_sync_outbox");
      expect(refused).toMatchObject({
        id: queued[0]!["id"],
        payload: queued[0]!["payload"],
        synced: false,
        retryable: true,
        tries: 1,
      });

      refuse = false;
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 1_001 });
      try {
        await worker.forceSync();
      } finally {
        vi.useRealTimers();
      }
      expect(await scanAll(client, "_idb_sync_outbox")).toMatchObject([{ synced: true }]);
    });
  });

  describe("pull cursor", () => {
    it.each(["invalid-record", "server-marker"])(
      "persists a corrupt tail row's cursor, reports %s corruption and resumes past it",
      async (kind) => {
        const { client } = await createTestSyncClient();
        const firstPage: LogWithRecord[] = [
          userLog(changelogId(9), "u9"),
          kind === "invalid-record"
            ? { ...userLog(changelogId(10), "u10"), record: { id: "u10", name: 42 } }
            : {
                changelogId: changelogId(10),
                model: "User",
                operation: "delete",
                keyPath: "u10",
                validationError: "KEYPATH_VALIDATION_FAILURE",
              },
        ];
        /** Serves the next page only after the corrupt tail cursor has been restored. */
        const pullHandler = async (cursor: string | null): Promise<PullPage> => {
          if (cursor === null) return lastPage(firstPage);
          if (cursor === changelogId(10)) return lastPage([userLog(changelogId(11), "u11")]);
          return lastPage([]);
        };
        const worker = trackedWorker({
          syncClient: client,
          pushHandler: async () => [],
          pullHandler,
        });
        const completed: PullCompletedEvent[] = [];
        worker.on("pullcompleted", (event) => completed.push(event));
        await worker.forceSync();
        expect(completed).toEqual([
          {
            applied: 1,
            changes: [{ model: "User", key: "u9", op: "create" }],
            skipped: 1,
            validationFailed: 1,
            halted: false,
          },
        ]);
        await worker.stop();
        const restarted = trackedWorker({
          syncClient: client,
          pushHandler: async () => [],
          pullHandler,
        });
        await restarted.forceSync();

        expect(await scanAll(client, "users")).toEqual([
          { id: "u11", name: "u11" },
          { id: "u9", name: "u9" },
        ]);
      }
    );

    it("advances the cursor across batches in id order", async () => {
      const { client } = await createTestSyncClient();
      const batches: LogWithRecord[][] = [
        [userLog(changelogId(9), "u9")],
        [userLog(changelogId(10), "u10")],
        [userLog(changelogId(11), "u11")],
      ];
      const cursors: (string | null)[] = [];
      const worker = trackedWorker({
        syncClient: client,
        pushHandler: async () => [],
        pullHandler: async (from) => {
          cursors.push(from);
          return lastPage(batches.shift() ?? []);
        },
      });

      const completed: PullCompletedEvent[] = [];
      worker.on("pullcompleted", (event) => completed.push(event));
      await worker.forceSync();
      await worker.forceSync();
      await worker.forceSync();
      await worker.forceSync();

      expect(cursors).toEqual([null, changelogId(9), changelogId(10), changelogId(11)]);
      expect(completed.map((event) => event.changes)).toEqual([
        [{ model: "User", key: "u9", op: "create" }],
        [{ model: "User", key: "u10", op: "create" }],
        [{ model: "User", key: "u11", op: "create" }],
        [],
      ]);
    });

    it("never moves the cursor back when a batch only carries older ids", async () => {
      const { client } = await createTestSyncClient();
      const batches: LogWithRecord[][] = [[userLog(changelogId(10), "u10")], [userLog(changelogId(9), "u9")]];
      const cursors: (string | null)[] = [];
      const worker = trackedWorker({
        syncClient: client,
        pushHandler: async () => [],
        pullHandler: async (from) => {
          cursors.push(from);
          return lastPage(batches.shift() ?? []);
        },
      });

      await worker.forceSync();
      await worker.forceSync();
      await worker.forceSync();

      expect(cursors).toEqual([null, changelogId(10), changelogId(10)]);
    });

    it("pulls every waiting page in one cycle, pushing edits made between pages before the next pull", async () => {
      const { client } = await createTestSyncClient();
      const history = [1, 2, 3, 4, 5].map((n) => userLog(changelogId(n), `u${n}`));
      const calls: string[] = [];
      const worker = trackedWorker({
        syncClient: client,
        pushHandler: async (events) => {
          calls.push(`push:${events.length}`);
          return events.map((event) => ({ id: event.id, success: true }));
        },
        pullHandler: async (from) => {
          calls.push(`pull:${from}`);
          if (from === null) await asAccessors(client.orm)["users"]!.create({ id: "local", name: "Local" });
          const rest = history.filter((log) => from === null || log.changelogId > from);
          return { logs: rest.slice(0, 2), hasMore: rest.length > 2 };
        },
      });

      await worker.forceSync();

      expect(calls).toEqual(["pull:null", "push:1", `pull:${changelogId(2)}`, `pull:${changelogId(4)}`]);
      expect((await scanAll(client, "users")).map((user) => user["id"])).toEqual([
        "local",
        "u1",
        "u2",
        "u3",
        "u4",
        "u5",
      ]);
      expect(await client.outbox.hasPending()).toBe(false);
    });

    it("moves past a page whose rows all belong to a removed model", async () => {
      const { client } = await createTestSyncClient();
      const cursors: (string | null)[] = [];
      const worker = trackedWorker({
        syncClient: client,
        pushHandler: async () => [],
        pullHandler: async (from) => {
          cursors.push(from);
          if (from === null) {
            const removed = [1, 2].map((n) => ({ ...userLog(changelogId(n), `gone${n}`), model: "Removed" }));
            return { logs: removed, hasMore: true };
          }
          return lastPage(from === changelogId(2) ? [userLog(changelogId(3), "kept")] : []);
        },
      });

      await worker.forceSync();

      expect(cursors).toEqual([null, changelogId(2)]);
      expect(await scanAll(client, "users")).toEqual([{ id: "kept", name: "kept" }]);
    });

    it("ends the cycle when a page that reports more leaves the cursor in place", async () => {
      const { client } = await createTestSyncClient();
      const cursors: (string | null)[] = [];
      const worker = trackedWorker({
        syncClient: client,
        pushHandler: async () => [],
        // A faulty server that resends the same row and always claims more.
        pullHandler: async (from) => {
          cursors.push(from);
          return { logs: [userLog(changelogId(1), "u1")], hasMore: true };
        },
      });

      await worker.forceSync();

      expect(cursors).toEqual([null, changelogId(1)]);
    });
  });

  describe("pull cursor under failure", () => {
    const userLog = (changelogId: string, id: string): Extract<LogWithRecord, { record: unknown }> => ({
      changelogId,
      model: "User",
      operation: "create",
      keyPath: id,
      record: { id, name: id },
    });
    const history = [1, 2, 3, 4, 5].map((n) => userLog(changelogId(n), `u${n}`));

    /** A server that returns the next `pageSize` changes after the cursor, oldest first. */
    const pagedServer = (pageSize: number) => async (cursor: string | null) =>
      lastPage(history.filter((entry) => cursor === null || entry.changelogId > cursor).slice(0, pageSize));

    it("sends the same device id after a reload, and another one from another database", async () => {
      const deviceIds: string[] = [];
      const pushOnce = async (client: Awaited<ReturnType<typeof createTestSyncClient>>["client"], id: string) => {
        await asAccessors(client.orm)["users"]!.create({ id, name: "Alice" });
        const worker = trackedWorker({
          syncClient: client,
          pushHandler: async (events, _signal, { deviceId }) => {
            deviceIds.push(deviceId);
            return events.map((event) => ({ id: event.id, success: true }));
          },
          pullHandler: async () => lastPage(),
        });
        await worker.forceSync();
        await worker.stop();
      };
      const { client } = await createTestSyncClient();
      await pushOnce(client, "u1");
      await pushOnce(client, "u2");
      await pushOnce((await createTestSyncClient()).client, "u1");

      expect(deviceIds[0]).toMatch(/^[0-9a-f-]{36}$/);
      expect(deviceIds[1]).toBe(deviceIds[0]);
      expect(deviceIds[2]).not.toBe(deviceIds[0]);
    });

    it.each([false, true])("recovers from a failed IndexedDB cursor save (reload: %s)", async (reload) => {
      const { client } = await createTestSyncClient();
      const put = IDBObjectStore.prototype.put;
      let failSave = true;
      // IndexedDB is the persistence boundary; model a quota failure without replacing sync internals.
      const fault = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
        this: IDBObjectStore,
        ...args
      ) {
        if (this.name === "_idb_sync_meta" && failSave) throw new DOMException("storage full", "QuotaExceededError");
        return put.apply(this, args);
      });
      try {
        const from: (string | null)[] = [];
        const server = pagedServer(2);
        const options = {
          syncClient: client,
          pushHandler: async () => [],
          pullHandler: async (cursor: string | null) => {
            from.push(cursor);
            return server(cursor);
          },
        };
        const crashed = trackedWorker(options);
        await expect(crashed.forceSync()).rejects.toThrow("storage full");
        expect(await scanAll(client, "users")).toHaveLength(2);
        if (reload) await crashed.stop();

        failSave = false;
        const recovered = reload ? trackedWorker(options) : crashed;
        const pulls: PullCompletedEvent[] = [];
        recovered.on("pullcompleted", (p) => pulls.push(p));
        await recovered.forceSync();
        expect(from).toEqual([null, reload ? null : changelogId(2)]);
        expect(pulls[0]).toEqual({
          applied: reload ? 0 : 2,
          changes: reload
            ? []
            : [
                { model: "User", key: "u3", op: "create" },
                { model: "User", key: "u4", op: "create" },
              ],
          skipped: reload ? 2 : 0,
          validationFailed: 0,
          halted: false,
        });
        await recovered.forceSync();
        await recovered.forceSync();
        expect(await scanAll(client, "users")).toHaveLength(5);
        await recovered.stop();

        const next = trackedWorker(options);
        await next.forceSync();
        expect(from.at(-1)).toBe(changelogId(5));
      } finally {
        fault.mockRestore();
      }
    });

    it("re-pulls from a held cursor after a failed row and applies the page once it recovers", async () => {
      const { client } = await createTestSyncClient();
      const from: (string | null)[] = [];
      const server = pagedServer(3);
      const worker = trackedWorker({
        syncClient: client,
        pushHandler: async () => [],
        pullHandler: async (cursor) => {
          from.push(cursor);
          return server(cursor);
        },
      });
      const pulls: PullCompletedEvent[] = [];
      worker.on("pullcompleted", (p) => pulls.push(p));

      // The second row's transaction fails once, as a full disk would.
      const original = client.withTransaction.bind(client);
      let calls = 0;
      vi.spyOn(client, "withTransaction").mockImplementation(((...args: Parameters<typeof original>) =>
        args[0].includes("users") && ++calls === 2
          ? Promise.reject(new Error("QuotaExceededError"))
          : original(...args)) as never);

      await worker.forceSync();
      await worker.forceSync();

      expect(pulls.map((p) => p.halted)).toEqual([true, false]);
      expect(pulls.map((p) => p.changes)).toEqual([
        [{ model: "User", key: "u1", op: "create" }],
        [
          { model: "User", key: "u2", op: "create" },
          { model: "User", key: "u3", op: "create" },
          { model: "User", key: "u4", op: "create" },
        ],
      ]);
      expect(from).toEqual([null, changelogId(1)]);
      expect(await scanAll(client, "users")).toHaveLength(4);
    });
  });

  describe("push before pull", () => {
    it("drains every batch before pulling", async () => {
      const { client } = await createTestSyncClient();
      for (const id of ["u1", "u2", "u3", "u4", "u5"]) await asAccessors(client.orm)["users"]!.create({ id, name: id });
      const calls: string[] = [];
      const worker = trackedWorker({
        syncClient: client,
        batchSize: 2,
        pushHandler: async (events) => {
          calls.push(`push:${events.length}`);
          return events.map((e) => ({ id: e.id, success: true }));
        },
        pullHandler: async () => {
          calls.push("pull");
          return lastPage([]);
        },
      });

      await worker.forceSync();

      expect(calls).toEqual(["push:2", "push:2", "push:1", "pull"]);
    });

    it("overrides event backoff for one cycle, drains in order, and resumes pull", async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
      const { client } = await createTestSyncClient();
      await asAccessors(client.orm)["users"]!.create({ id: "u1", name: "Alice" });
      let serverUp = false;
      const delivered: unknown[] = [];
      const from: (string | null)[] = [];
      const worker = trackedWorker({
        syncClient: client,
        batchSize: 1,
        pushHandler: async (events) => {
          if (!serverUp) return [{ id: events[0]!.id, success: false, error: "offline", retryable: true }];
          delivered.push(...events.map((event) => event.payload));
          return events.map((event) => ({ id: event.id, success: true }));
        },
        pullHandler: async (cursor) => {
          from.push(cursor);
          return lastPage(cursor === null ? [userLog(changelogId(1), "remote")] : []);
        },
      });

      await worker.forceSync();
      vi.setSystemTime(Date.now() + 1);
      await asAccessors(client.orm)["users"]!.create({ id: "u2", name: "Bob" });
      serverUp = true;
      await worker.forceSync();
      await worker.forceSync({ overrideBackoff: false });
      expect(delivered).toEqual([]);
      expect(from).toEqual([]);

      await worker.forceSync({ overrideBackoff: true });
      expect(delivered).toEqual([
        { id: "u1", name: "Alice" },
        { id: "u2", name: "Bob" },
      ]);
      expect(await client.outbox.hasPending()).toBe(false);
      expect(await scanAll(client, "users")).toEqual([
        { id: "remote", name: "remote" },
        { id: "u1", name: "Alice" },
        { id: "u2", name: "Bob" },
      ]);
      await worker.forceSync();
      expect(from).toEqual([null, changelogId(1)]);
    });

    it.each(["retryable result", "throw", "timeout"] as const)(
      "records one failed override attempt on %s and preserves later backoff and the pull cursor",
      async (failure) => {
        vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
        const { client } = await createTestSyncClient();
        let serverUp = false;
        const from: (string | null)[] = [];
        const worker = trackedWorker({
          syncClient: client,
          requestTimeoutMs: 10,
          pushHandler: async (events) => {
            if (serverUp) return events.map((event) => ({ id: event.id, success: true }));
            if (failure === "throw") throw new Error("offline");
            if (failure === "timeout") return new Promise(() => {});
            return events.map((event) => ({ id: event.id, success: false, error: "offline", retryable: true }));
          },
          pullHandler: async (cursor) => {
            from.push(cursor);
            return lastPage(cursor === null ? [userLog(changelogId(1), "remote")] : []);
          },
        });
        const pushes: PushCompletedEvent[] = [];
        worker.on("pushcompleted", (event) => pushes.push(event));
        await worker.forceSync();
        await asAccessors(client.orm)["users"]!.create({ id: "u1", name: "Alice" });

        for (const options of [undefined, { overrideBackoff: true }]) {
          const cycle = worker.forceSync(options);
          if (failure === "retryable result") await cycle;
          else await expect(cycle).rejects.toThrow(failure === "throw" ? "offline" : "timed out");
        }
        expect(await scanAll(client, "_idb_sync_outbox")).toEqual([
          expect.objectContaining({ synced: false, retryable: true, tries: 2, lastError: expect.any(String) }),
        ]);
        expect(pushes.at(-1)).toMatchObject({ pullBlocked: true });
        expect(from).toEqual([null]);
        expect(await scanAll(client, "_idb_sync_meta")).toContainEqual({ id: "pull-cursor", value: changelogId(1) });

        serverUp = true;
        await worker.forceSync();
        await worker.forceSync({ overrideBackoff: false });
        expect(await client.outbox.hasPending()).toBe(true);
        expect(from).toEqual([null]);
        vi.setSystemTime(Date.now() + 2_000);
        await worker.forceSync();
        expect(await client.outbox.hasPending()).toBe(false);
        expect(from).toEqual([null, changelogId(1)]);
      }
    );

    it("skips the pull while a retryable event remains, and pulls once it succeeds", async () => {
      const { client } = await createTestSyncClient();
      await asAccessors(client.orm)["users"]!.create({ id: "u1", name: "Alice" });
      const pullHandler = async (): Promise<PullPage> => lastPage([userLog(changelogId(1), "remote")]);
      let failPush = true;
      const worker = trackedWorker({
        syncClient: client,
        backoffBaseMs: 0,
        pushHandler: async (events) =>
          events.map((e) =>
            failPush ? { id: e.id, success: false, error: "db down", retryable: true } : { id: e.id, success: true }
          ),
        pullHandler,
      });
      const pushes: PushCompletedEvent[] = [];
      worker.on("pushcompleted", (p) => pushes.push(p));

      await worker.forceSync();
      expect(await scanAll(client, "users")).toEqual([{ id: "u1", name: "Alice" }]);
      expect(pushes.at(-1)).toMatchObject({ pullBlocked: true });

      failPush = false;
      await worker.forceSync();
      expect(await scanAll(client, "users")).toEqual([
        { id: "remote", name: "remote" },
        { id: "u1", name: "Alice" },
      ]);
      expect(pushes.at(-1)).toMatchObject({ synced: 1, pullBlocked: false });
    });

    it("keeps retrying an event past 10 failed tries, reports it as stalled, and delivers it once the server recovers", async () => {
      const { client } = await createTestSyncClient();
      await asAccessors(client.orm)["users"]!.create({ id: "u1", name: "Alice" });
      let serverUp = false;
      const attempts: number[] = [];
      const worker = trackedWorker({
        syncClient: client,
        backoffBaseMs: 1_000,
        backoffMaxMs: 30_000,
        pushHandler: async (events) => {
          attempts.push(Date.now());
          return events.map((e) =>
            serverUp ? { id: e.id, success: true } : { id: e.id, success: false, error: "db down", retryable: true }
          );
        },
        pullHandler: async () => lastPage(),
      });
      const pushes: PushCompletedEvent[] = [];
      worker.on("pushcompleted", (p) => pushes.push(p));

      vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
      try {
        for (let i = 0; i < 12; i++) {
          vi.setSystemTime(Date.now() + 30_000);
          await worker.forceSync();
        }
        expect(attempts).toHaveLength(12);
        expect(pushes[9]).toMatchObject({ stalled: { tries: 10, lastError: "db down" } });
        expect(pushes[8]?.stalled).toBeUndefined();

        serverUp = true;
        await worker.forceSync({ overrideBackoff: true });
      } finally {
        vi.useRealTimers();
      }
      const [event] = await scanAll(client, "_idb_sync_outbox");
      expect(event).toMatchObject({ synced: true, tries: 12 });
    });

    it.each(["throw", "timeout"] as const)(
      "counts a push that fails by %s as a retryable try, so it reaches the stalled signal",
      async (mode) => {
        const { client } = await createTestSyncClient();
        await asAccessors(client.orm)["users"]!.create({ id: "u1", name: "Alice" });
        const worker = trackedWorker({
          syncClient: client,
          backoffBaseMs: 0,
          requestTimeoutMs: 1,
          pushHandler: async () => {
            if (mode === "throw") throw new Error("offline");
            return new Promise(() => {});
          },
          pullHandler: async () => lastPage(),
        });
        const pushes: PushCompletedEvent[] = [];
        worker.on("pushcompleted", (p) => pushes.push(p));

        for (let i = 0; i < 12; i++) await expect(worker.forceSync()).rejects.toThrow();

        const [event] = await scanAll(client, "_idb_sync_outbox");
        expect(event).toMatchObject({ synced: false, retryable: true, tries: 12 });
        expect(event!["lastError"]).toEqual(expect.any(String));
        expect(pushes.at(-1)).toMatchObject({ pullBlocked: true, stalled: { tries: 12 } });
      }
    );

    it("does not resend an event inside its backoff, and does not send later events past it", async () => {
      const { client } = await createTestSyncClient();
      await asAccessors(client.orm)["users"]!.create({ id: "u1", name: "Alice" });
      await asAccessors(client.orm)["users"]!.create({ id: "u2", name: "Bob" });
      const batches: string[][] = [];
      const worker = trackedWorker({
        syncClient: client,
        pushHandler: async (events) => {
          batches.push(events.map((e) => e.id));
          return [{ id: events[0]!.id, success: false, error: "db down", retryable: true }];
        },
        pullHandler: async () => lastPage(),
      });

      await worker.forceSync();
      await worker.forceSync();

      expect(batches).toHaveLength(1);
      expect(batches[0]).toHaveLength(2);
    });
  });
});
