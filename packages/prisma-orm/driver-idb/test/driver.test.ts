/**
 * Driver tests.
 *
 * What we test here:
 * - createIDBRuntimeDriver produces a descriptor with correct identity
 * - descriptor.create() returns an IdbRuntimeDriverInstance
 * - instance.db resolves to an IDBDatabase
 * - Multiple awaits of instance.db return the same object (shared Promise)
 * - close() resolves without error
 * - A connection closed by a newer version reopens on the next use
 * - Two descriptors for different db names each open their own database
 *
 * IdbPlanBody structural checks are type-level only (compile-time); they
 * don't produce runtime assertions.
 *
 * Isolation strategy: fake-indexeddb/auto provides a global `indexedDB`
 * singleton. Tests use unique db names (via dbName()) to avoid cross-test
 * state. Each instance is closed in afterEach.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IdbRuntimeDriverInstance } from "../src/core/idb-driver";
import type {
  IdbAtomicPlan,
  IdbBatchPlan,
  IdbCursorScanPlan,
  IdbDeletePlan,
  IdbGetAllPlan,
  IdbKeyGetPlan,
  IdbPlanBody,
  IdbPutPlan,
} from "../src/core/plan-body";
import { createIDBRuntimeDriver } from "../src/exports/runtime";

// ── Helpers ──────────────────────────────────────────────────────────────────

let dbCounter = 0;
function dbName(): string {
  return `driver-test-${++dbCounter}`;
}

// ── createIDBRuntimeDriver ────────────────────────────────────────────────────

describe("createIDBRuntimeDriver", () => {
  it("returns a descriptor with correct family / target identity", () => {
    const descriptor = createIDBRuntimeDriver(dbName());
    expect(descriptor.kind).toBe("driver");
    expect(descriptor.familyId).toBe("idb");
    expect(descriptor.targetId).toBe("idb");
  });

  it("descriptor.create() returns an IdbRuntimeDriverInstance", () => {
    const descriptor = createIDBRuntimeDriver(dbName());
    const instance = descriptor.create();
    expect(instance).toBeInstanceOf(IdbRuntimeDriverInstance);
    expect(instance.familyId).toBe("idb");
    expect(instance.targetId).toBe("idb");
    void instance.close();
  });

  it("two calls with different db names produce independent instances", () => {
    const a = createIDBRuntimeDriver(dbName()).create();
    const b = createIDBRuntimeDriver(dbName()).create();
    expect(a.db).not.toBe(b.db);
    void a.close();
    void b.close();
  });
});

// ── IdbRuntimeDriverInstance.db ──────────────────────────────────────────────

describe("IdbRuntimeDriverInstance.db", () => {
  let instance: IdbRuntimeDriverInstance;

  beforeEach(() => {
    instance = createIDBRuntimeDriver(dbName()).create();
  });

  afterEach(async () => {
    await instance.close();
  });

  it("resolves to an IDBDatabase", async () => {
    const db = await instance.db;
    expect(db).toBeDefined();
    // Check the IDB interface shape rather than instanceof (fake-indexeddb
    // uses its own class which may differ from the DOM type declaration).
    expect(typeof db.close).toBe("function");
    expect(typeof db.transaction).toBe("function");
    expect(typeof db.createObjectStore).toBe("function");
  });

  it("multiple awaits return the same database object", async () => {
    const [a, b, c] = await Promise.all([instance.db, instance.db, instance.db]);
    expect(a).toBe(b);
    expect(b).toBe(c);
  });

  it("database opens at version 1 by default", async () => {
    const db = await instance.db;
    expect(db.version).toBe(1);
  });

  it("respects a custom version argument", async () => {
    const versioned = createIDBRuntimeDriver(dbName(), 3).create();
    const db = await versioned.db;
    expect(db.version).toBe(3);
    await versioned.close();
  });
});

// ── A newer version closing the connection ───────────────────────────────────

const MARKER_STORE = "_prisma_next_marker";
const markersChanged = /contract markers changed or can't be read/;

/**
 * Opens `name` at `version`, creating `store` and writing `markerRow` as given, even a malformed one,
 * as another client's upgrade would.
 */
function upgradeWith(name: string, version: number, store: string, markerRow?: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, version);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore(store, { keyPath: "id" });
      if (markerRow !== undefined) {
        const markers = db.objectStoreNames.contains(MARKER_STORE)
          ? request.transaction!.objectStore(MARKER_STORE)
          : db.createObjectStore(MARKER_STORE, { keyPath: "space" });
        markers.put(markerRow);
      }
    };
    request.onsuccess = () => {
      request.result.close();
      resolve();
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("upgrade blocked"));
  });
}

/** Opens `name` at `version`, creating `store`, as another client's upgrade would. */
function upgradeTo(name: string, version: number, store: string, storageHash?: string, space = "app"): Promise<void> {
  return upgradeWith(name, version, store, storageHash === undefined ? undefined : { space, storageHash });
}

/** Writes a marker row into the open database without a version change, as `writeMarker` does. */
function putMarker(name: string, row: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name);
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction(MARKER_STORE, "readwrite");
      tx.objectStore(MARKER_STORE).put(row);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => reject(tx.error);
    };
    request.onerror = () => reject(request.error);
  });
}

function deleteDatabase(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

/**
 * Whether `name` exists. The probe queues behind any open request already pending for `name`, so a database
 * a rejected reconnection created is seen. A database the probe has to create is discarded again.
 */
function databaseExists(name: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name);
    let created = false;
    request.onupgradeneeded = () => {
      created = true;
      request.transaction!.abort();
    };
    request.onsuccess = () => {
      request.result.close();
      resolve(!created);
    };
    request.onerror = () => (created ? resolve(false) : reject(request.error));
  });
}

function rowsOf(instance: IdbRuntimeDriverInstance, plan: IdbPlanBody): Promise<unknown[]> {
  return (async () => {
    const rows: unknown[] = [];
    for await (const row of instance.execute(plan)) rows.push(row);
    return rows;
  })();
}

/** An `indexedDB` that counts the connections it opens and can fail the next open the way a browser does. */
function observedFactory() {
  let opens = 0;
  let failNext = false;
  const factory = {
    open(name: string, version?: number) {
      opens++;
      if (!failNext) return indexedDB.open(name, version);
      failNext = false;
      const request = {} as IDBOpenDBRequest;
      Object.defineProperty(request, "error", { value: new DOMException("The open failed.", "UnknownError") });
      queueMicrotask(() => request.onerror?.(new Event("error")));
      return request;
    },
    cmp: (a: unknown, b: unknown) => indexedDB.cmp(a, b),
  } as IDBFactory;
  return {
    factory,
    opens: () => opens,
    failNextOpen: () => {
      failNext = true;
    },
  };
}

/**
 * Keeps the marker store of `name` busy, as a slow transaction on another connection would, so a marker
 * read on a reopened connection stays pending until `release()` or until that connection gets `versionchange`.
 */
async function holdMarkerStore(name: string) {
  const holder = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  holder.onversionchange = () => holder.close();
  const markers = holder.transaction(MARKER_STORE, "readwrite").objectStore(MARKER_STORE);
  let released = false;
  const hold = () => {
    if (!released) markers.get("app").onsuccess = hold;
  };
  hold();
  return {
    release() {
      released = true;
      holder.close();
    },
  };
}

/**
 * Holds the marker store, and runs `interrupt()` when the first marker read on a connection at `version`
 * starts. That connection's `versionchange` then releases the store, so the interrupted read can finish.
 */
async function interruptMarkerRead(name: string, version: number, interrupt: () => Promise<void>) {
  const busy = await holdMarkerStore(name);
  let interruption: Promise<void> | undefined;
  const originalGetAll = IDBObjectStore.prototype.getAll;
  const getAll = vi.spyOn(IDBObjectStore.prototype, "getAll").mockImplementation(function (
    this: IDBObjectStore,
    ...args
  ) {
    const db = this.transaction.db;
    if (db.name === name && db.version === version && this.name === MARKER_STORE && !interruption) {
      db.addEventListener("versionchange", () => busy.release(), { once: true });
      interruption = interrupt();
    }
    return originalGetAll.apply(this, args);
  });
  return {
    get interruption() {
      return interruption;
    },
    async dispose() {
      busy.release();
      getAll.mockRestore();
      await interruption;
    },
  };
}

describe("a connection closed by a newer version", () => {
  const meta = { target: "idb", storageHash: "test", lane: "test" } as const;
  const getAllUsers = { meta, kind: "get-all", storeName: "users" } as IdbGetAllPlan;
  const putUser = { meta, kind: "put", storeName: "users", record: { id: "u1" } } as IdbPutPlan;

  it("lets the upgrade run, then opens a new connection on the next use", async () => {
    const name = dbName();
    const instance = createIDBRuntimeDriver(name).create();
    const first = await instance.db;

    await upgradeTo(name, 2, "users");

    await rowsOf(instance, putUser);
    expect(await rowsOf(instance, getAllUsers)).toEqual([{ id: "u1" }]);
    const second = await instance.db;
    expect(second).not.toBe(first);
    expect(second.version).toBe(2);

    const scope = await instance.transaction(["users"], "readonly");
    expect(scope).toBeDefined();
    await instance.close();
  });

  it("rejects, with the deletion as the reason, after the database is deleted while connected", async () => {
    const name = dbName();
    await upgradeTo(name, 1, "users");
    const instance = createIDBRuntimeDriver(name).create();
    await instance.db;
    await deleteDatabase(name);

    await expect(instance.db).rejects.toThrow(/was deleted/);
    await expect(rowsOf(instance, getAllUsers)).rejects.toThrow(/was deleted/);
    await expect(instance.transaction(["users"])).rejects.toThrow(/was deleted/);
    expect(await databaseExists(name)).toBe(false);
    await expect(instance.close()).resolves.toBeUndefined();
  });

  it("rejects writes from an invalidated driver when the app contract changed, and does not retry", async () => {
    const name = dbName();
    await upgradeTo(name, 1, "users", "old");
    const observed = observedFactory();
    const instance = createIDBRuntimeDriver(name, undefined, { factory: observed.factory }).create();
    await instance.db;
    await upgradeTo(name, 2, "another", "new");
    await expect(rowsOf(instance, putUser)).rejects.toThrow(markersChanged);
    const opens = observed.opens();
    await expect(rowsOf(instance, putUser)).rejects.toThrow(markersChanged);
    expect(observed.opens()).toBe(opens);
    await expect(instance.close()).resolves.toBeUndefined();
    const current = createIDBRuntimeDriver(name).create();
    expect(await rowsOf(current, getAllUsers)).toEqual([]);
    await current.close();
  });

  it("does not reopen after the caller closes an invalidated driver", async () => {
    const name = dbName();
    const observed = observedFactory();
    const instance = createIDBRuntimeDriver(name, undefined, { factory: observed.factory }).create();
    await instance.db;
    await upgradeTo(name, 2, "users");
    await instance.close();
    await expect(instance.db).rejects.toThrow(/closed/);
    expect(observed.opens()).toBe(1);
  });

  it("does not hand out its connection after the caller closes it", async () => {
    const name = dbName();
    await upgradeTo(name, 1, "users");
    const instance = createIDBRuntimeDriver(name).create();
    await instance.db;
    await instance.close();
    await expect(instance.db).rejects.toThrow(/closed/);
    await expect(rowsOf(instance, getAllUsers)).rejects.toThrow(/closed/);
    await expect(instance.transaction(["users"])).rejects.toThrow(/closed/);
  });

  it("stays closed when the caller closes it while it reconnects", async () => {
    const name = dbName();
    await upgradeTo(name, 1, "users", "app");
    const instance = createIDBRuntimeDriver(name).create();
    await instance.db;
    await upgradeTo(name, 2, "extension", "app");
    const busy = await holdMarkerStore(name);
    try {
      const reconnecting = instance.db;
      const closing = instance.close();
      busy.release();
      await expect(reconnecting).rejects.toThrow(/closed/);
      await expect(closing).resolves.toBeUndefined();
    } finally {
      busy.release();
    }
  });

  it("checks the contract spaces that existed at the last successful connection", async () => {
    const name = dbName();
    await upgradeTo(name, 1, "users", "app");
    const instance = createIDBRuntimeDriver(name).create();
    await instance.db;
    await upgradeTo(name, 2, "extension", "extension-v1", "extension");
    expect((await instance.db).version).toBe(2);
    await upgradeTo(name, 3, "extensionMetadata", "extension-v2", "extension");
    await expect(instance.db).rejects.toThrow(markersChanged);
    await instance.close();
  });

  it("rejects when the app marker appeared while the driver was disconnected", async () => {
    const name = dbName();
    await upgradeTo(name, 1, "users");
    const instance = createIDBRuntimeDriver(name).create();
    await instance.db;
    await upgradeTo(name, 2, "another", "app");
    await expect(instance.db).rejects.toThrow(markersChanged);
    await instance.close();
  });

  it.each([
    {
      unreadable: "before the upgrade",
      first: { space: "app", storageHash: 7 },
      second: { space: "app", storageHash: 7 },
    },
    {
      unreadable: "after the upgrade, in a new space",
      first: { space: "app", storageHash: "x" },
      second: { space: "extension", storageHash: 7 },
    },
  ])("rejects when the markers are unreadable $unreadable", async ({ first, second }) => {
    const name = dbName();
    await upgradeWith(name, 1, "users", first);
    const instance = createIDBRuntimeDriver(name).create();
    await instance.db;
    await upgradeWith(name, 2, "another", second);
    await expect(instance.db).rejects.toThrow(markersChanged);
    await instance.close();
  });

  it("compares against the markers the connection verified, not the ones it holds when closed", async () => {
    const name = dbName();
    await upgradeTo(name, 1, "users", "A");
    const instance = createIDBRuntimeDriver(name).create();
    await instance.db;
    await putMarker(name, { space: "app", storageHash: "B" });
    await upgradeTo(name, 2, "extension", "extension-v1", "extension");
    await expect(instance.db).rejects.toThrow(markersChanged);
    await instance.close();
  });

  it("waits for the next connection when an upgrade interrupts marker verification", async () => {
    const name = dbName();
    await upgradeTo(name, 1, "users", "app");
    const instance = createIDBRuntimeDriver(name).create();
    await instance.db;
    await upgradeTo(name, 2, "extension", "extension-v1", "extension");
    const interrupted = await interruptMarkerRead(name, 2, () => upgradeTo(name, 3, "extensionMetadata"));
    try {
      const scope = await instance.transaction(["users"], "readonly");
      await scope.commit();
      await interrupted.interruption;
      expect((await instance.db).version).toBe(3);
    } finally {
      await interrupted.dispose();
      await instance.close();
    }
  });

  it("keeps the last verified markers when an upgrade interrupts verification of a changed app marker", async () => {
    const name = dbName();
    await upgradeTo(name, 1, "users", "old");
    const instance = createIDBRuntimeDriver(name).create();
    await instance.db;
    await upgradeTo(name, 2, "another", "new");
    const interrupted = await interruptMarkerRead(name, 2, () => upgradeTo(name, 3, "third"));
    try {
      await expect(instance.db).rejects.toThrow(markersChanged);
      expect(interrupted.interruption).toBeDefined();
      await expect(instance.db).rejects.toThrow(markersChanged);
    } finally {
      await interrupted.dispose();
      await instance.close();
    }
  });

  it("does not recreate a database deleted while the driver was invalidated", async () => {
    const name = dbName();
    const instance = createIDBRuntimeDriver(name).create();
    await instance.db;
    await upgradeTo(name, 2, "users");
    await deleteDatabase(name);
    await expect(instance.db).rejects.toThrow(/deleted/);
    expect(await databaseExists(name)).toBe(false);
  });

  it("rejects when the database is deleted while the driver verifies a reconnection", async () => {
    const name = dbName();
    await upgradeTo(name, 1, "users", "app");
    const instance = createIDBRuntimeDriver(name).create();
    await instance.db;
    await upgradeTo(name, 2, "extension", "app");
    const interrupted = await interruptMarkerRead(name, 2, () => deleteDatabase(name));
    try {
      await expect(instance.db).rejects.toThrow(/was deleted/);
      expect(interrupted.interruption).toBeDefined();
      await expect(instance.db).rejects.toThrow(/was deleted/);
    } finally {
      await interrupted.dispose();
      await instance.close();
    }
    expect(await databaseExists(name)).toBe(false);
  });

  it("tries again on the next use after a reconnection fails for an ordinary reason", async () => {
    const name = dbName();
    await upgradeTo(name, 1, "users", "app");
    const observed = observedFactory();
    const instance = createIDBRuntimeDriver(name, undefined, { factory: observed.factory }).create();
    await instance.db;
    await upgradeTo(name, 2, "extension", "app");

    observed.failNextOpen();
    await expect(rowsOf(instance, putUser)).rejects.toMatchObject({ name: "UnknownError" });
    await rowsOf(instance, putUser);
    expect(await rowsOf(instance, getAllUsers)).toEqual([{ id: "u1" }]);
    expect(observed.opens()).toBe(3);
    await instance.close();
  });

  it("finishes a transaction that is open when the upgrade arrives, before the upgrade runs", async () => {
    const name = dbName();
    await upgradeTo(name, 1, "users", "app");
    const instance = createIDBRuntimeDriver(name).create();
    const first = await instance.db;
    const scope = await instance.transaction(["users"]);
    let versionChanged = false;
    first.addEventListener("versionchange", () => (versionChanged = true), { once: true });
    let upgraded = false;
    const upgrade = upgradeTo(name, 2, "extension", "app").then(() => {
      upgraded = true;
    });

    // Each request is issued from the previous one's callback, so the transaction stays active.
    while (!versionChanged) await scope.execute(getAllUsers as unknown as IdbAtomicPlan);
    await scope.execute(putUser as unknown as IdbAtomicPlan);
    expect(upgraded).toBe(false);
    await scope.commit();
    await upgrade;

    expect(await rowsOf(instance, getAllUsers)).toEqual([{ id: "u1" }]);
    await instance.close();
  });

  it("returns the rows of a query that is running when the upgrade arrives", async () => {
    const name = dbName();
    await upgradeTo(name, 1, "users", "app");
    const instance = createIDBRuntimeDriver(name).create();
    await rowsOf(instance, putUser);

    const query = rowsOf(instance, getAllUsers);
    const upgrade = upgradeTo(name, 2, "extension", "app");

    expect(await query).toEqual([{ id: "u1" }]);
    await upgrade;
    expect(await rowsOf(instance, getAllUsers)).toEqual([{ id: "u1" }]);
    await instance.close();
  });

  it("uses an explicit version for the initial connection only", async () => {
    const name = dbName();
    const instance = createIDBRuntimeDriver(name, 1).create();
    expect((await instance.db).version).toBe(1);
    await upgradeTo(name, 2, "users");
    expect((await instance.db).version).toBe(2);
    await instance.close();
  });
});

// ── IdbRuntimeDriverInstance.close ───────────────────────────────────────────

describe("IdbRuntimeDriverInstance.close", () => {
  it("resolves without error after the db is open", async () => {
    const instance = createIDBRuntimeDriver(dbName()).create();
    await instance.db; // ensure open before closing
    await expect(instance.close()).resolves.toBeUndefined();
  });

  it("can be called before the db Promise resolves", async () => {
    // close() awaits db internally, so this exercises the race.
    const instance = createIDBRuntimeDriver(dbName()).create();
    await expect(instance.close()).resolves.toBeUndefined();
  });
});

// ── IdbPlanBody type-level structural checks ──────────────────────────────────
//
// These are compile-time-only assertions: if the types are structurally wrong
// the file won't compile. They don't produce runtime assertions.

// Minimal valid PlanMeta required by ExecutionPlan
const meta = {
  target: "idb",
  storageHash: "test-hash",
  lane: "read",
} as const;

// cursor-scan
const _cursorScan = {
  meta,
  kind: "cursor-scan",
  storeName: "users",
} satisfies IdbCursorScanPlan;

// key-get
const _keyGet = {
  meta,
  kind: "key-get",
  storeName: "users",
  key: "abc-123",
} satisfies IdbKeyGetPlan;

// get-all
const _getAll = {
  meta,
  kind: "get-all",
  storeName: "users",
  indexName: "by-email",
  range: { kind: "only", key: "user@example.com" },
} satisfies IdbGetAllPlan;

// put
const _put = {
  meta,
  kind: "put",
  storeName: "users",
  record: { id: "abc-123", name: "Alice" },
} satisfies IdbPutPlan;

// delete
const _delete = {
  meta,
  kind: "delete",
  storeName: "users",
  key: "abc-123",
} satisfies IdbDeletePlan;

// batch
const _batch = {
  meta,
  kind: "batch",
  storeNames: ["users", "posts"],
  ops: [_put, _delete] satisfies ReadonlyArray<IdbAtomicPlan>,
} satisfies IdbBatchPlan;

// union assignability
const _plans: IdbPlanBody[] = [_cursorScan, _keyGet, _getAll, _put, _delete, _batch];
void _plans; // suppress noUnusedLocals
