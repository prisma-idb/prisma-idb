import { transformRecord } from "./transform-records";
import type { IdbKeyPath } from "./idb-contract-types";
import {
  assertFiniteTransformLiterals,
  assertNoMigrationPlaceholders,
  IDB_MARKER_STORE,
  snapshotRecordTransform,
  type IdbDdlOp,
  type TransformRecordsOp,
} from "./migration-factories";

/**
 * `lib.dom.d.ts` types `IDBObjectStoreParameters.keyPath` / `createIndex`'s
 * key-path parameter as `string | string[]` — a *mutable* array, whereas
 * {@link IdbKeyPath} is `string | readonly string[]`. A readonly array isn't
 * structurally assignable to a mutable one, so this materializes a fresh
 * mutable copy for the DOM call; the native engine only ever reads it.
 */
function toDomKeyPath(keyPath: IdbKeyPath): string | string[] {
  return typeof keyPath === "string" ? keyPath : [...keyPath];
}

/**
 * Execute a single DDL operation against an open `upgradeneeded` transaction.
 *
 * All IndexedDB DDL (createObjectStore, deleteObjectStore, createIndex,
 * deleteIndex) MUST happen inside the version-change transaction that fires
 * in `upgradeneeded`. The `db` and `tx` references are valid only for the
 * duration of that callback.
 *
 * Shared by the runner (target-idb), the browser auto-migrate path
 * (client-idb), and the preflight CLI (family-idb) so all three apply paths
 * use a single, byte-identical implementation.
 *
 * Calls `onDone` after successful completion. Cursor failures abort the
 * transaction; `onError` lets callers retain the original exception.
 *
 * **Idempotency.** Each structural op checks whether its store or index
 * already exists (or is already gone) and does nothing if so. IndexedDB
 * itself has no such tolerance: `createObjectStore` and `createIndex` throw
 * `ConstraintError` on an existing target, which would abort the whole
 * upgrade. Migrations and their markers now commit together, so a normal
 * run never replays an op. The guards cover databases whose schema is ahead
 * of their marker anyway, for example ones left by an older build that
 * wrote the marker in a separate transaction and was closed in between.
 */
export function applyOneDdlOp(
  db: IDBDatabase,
  tx: IDBTransaction,
  op: IdbDdlOp,
  onDone: () => void,
  onError?: (error: unknown) => void
): void {
  assertNoMigrationPlaceholders([op]);
  switch (op.kind) {
    case "createObjectStore": {
      if (!db.objectStoreNames.contains(op.storeName)) {
        db.createObjectStore(op.storeName, {
          keyPath: toDomKeyPath(op.def.keyPath),
          ...(op.def.autoIncrement !== undefined && { autoIncrement: op.def.autoIncrement }),
        });
      }
      break;
    }
    case "dropObjectStore": {
      if (db.objectStoreNames.contains(op.storeName)) db.deleteObjectStore(op.storeName);
      break;
    }
    case "createIndex": {
      const store = tx.objectStore(op.storeName);
      if (!store.indexNames.contains(op.indexName)) {
        store.createIndex(op.indexName, toDomKeyPath(op.def.keyPath), {
          unique: op.def.unique ?? false,
          ...(op.def.multiEntry !== undefined && { multiEntry: op.def.multiEntry }),
        });
      }
      break;
    }
    case "dropIndex": {
      const store = tx.objectStore(op.storeName);
      if (store.indexNames.contains(op.indexName)) store.deleteIndex(op.indexName);
      break;
    }
    case "transformRecords": {
      assertFiniteTransformLiterals(op);
      if (
        op.renameModel !== undefined &&
        (typeof op.renameModel?.from !== "string" || typeof op.renameModel?.to !== "string")
      ) {
        throw new Error(
          "A model rename must name both the source and destination models. Regenerate the migration package."
        );
      }
      const store = tx.objectStore(op.storeName);
      const keys = typeof store.keyPath === "string" ? [store.keyPath] : (store.keyPath ?? []);
      const fields = [
        ...Object.keys(op.fields ?? {}),
        ...Object.keys(op.renameFields ?? {}),
        ...Object.values(op.renameFields ?? {}),
        ...(op.removeFields ?? []),
      ];
      for (const field of fields) {
        if (keys.some((key) => key === field || key.startsWith(`${field}.`))) {
          throw new Error(`IDB: transformRecords on store "${op.storeName}" cannot change key field "${field}"`);
        }
      }
      // A model rename alone changes no stored record, so the store is not walked.
      if (fields.length === 0) break;
      const request = store.openCursor();
      request.onsuccess = () => {
        try {
          const cursor = request.result;
          if (!cursor) {
            onDone();
            return;
          }
          cursor.update(transformRecord(op, cursor.value as Record<string, unknown>, "full"));
          cursor.continue();
        } catch (error) {
          // Preserve the cause for callers instead of reporting only AbortError.
          tx.abort();
          if (onError) onError(error);
          else throw error;
        }
      };
      return;
    }
  }
  onDone();
}

/**
 * Marker write input. The `space` field is the contract-space identifier
 * (`"app"` for the app space; extensions pass their own space id). Fields left out
 * are stored with the empty values {@link IdbMarkerRecord} allows.
 */
export interface MarkerWriteInput {
  readonly space: string;
  readonly storageHash: string;
  readonly profileHash?: string;
  readonly invariants?: readonly string[];
  readonly contractJson?: unknown;
  readonly canonicalVersion?: number | null;
  readonly appTag?: string | null;
  readonly meta?: Record<string, unknown>;
}

/**
 * In-DB marker record shape stored in `_prisma_next_marker`.
 *
 * Installed databases already hold records of this shape, so it stays as it is
 * when Prisma's own signature record changes. `updatedAt` is a `Date` (not an
 * ISO string) because IndexedDB serialises Dates natively via structured-clone.
 */
export interface IdbMarkerRecord {
  readonly space: string;
  readonly storageHash: string;
  readonly profileHash: string;
  readonly contractJson: unknown | null;
  readonly canonicalVersion: number | null;
  readonly updatedAt: Date;
  readonly appTag: string | null;
  readonly meta: Record<string, unknown>;
  readonly invariants: readonly string[];
}

/** Builds the complete marker record with a native IndexedDB timestamp. */
function toMarkerRecord(input: MarkerWriteInput): IdbMarkerRecord {
  return {
    space: input.space,
    storageHash: input.storageHash,
    profileHash: input.profileHash ?? "",
    updatedAt: new Date(),
    invariants: input.invariants ?? [],
    contractJson: input.contractJson ?? null,
    canonicalVersion: input.canonicalVersion ?? null,
    appTag: input.appTag ?? null,
    meta: input.meta ?? {},
  };
}

/**
 * Write contract markers into `_prisma_next_marker` in one `readwrite`
 * transaction, so they all commit or none do.
 *
 * `openAndUpgrade` doesn't use this: it writes markers inside the upgrade
 * itself. This is for callers that need to write a marker outside a
 * migration.
 */
export function writeMarkers(db: IDBDatabase, inputs: readonly MarkerWriteInput[]): Promise<void> {
  return new Promise((resolve, reject) => {
    if (inputs.length === 0) {
      resolve();
      return;
    }
    if (!db.objectStoreNames.contains(IDB_MARKER_STORE)) {
      reject(new Error(`IDB: cannot write markers, the "${IDB_MARKER_STORE}" store does not exist.`));
      return;
    }
    const tx = db.transaction(IDB_MARKER_STORE, "readwrite");
    const store = tx.objectStore(IDB_MARKER_STORE);
    for (const input of inputs) {
      store.put(toMarkerRecord(input));
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/** Convenience wrapper for the common single-marker case. See {@link writeMarkers}. */
export function writeMarker(db: IDBDatabase, input: MarkerWriteInput): Promise<void> {
  return writeMarkers(db, [input]);
}

/**
 * Read the marker record for a given space from the `_prisma_next_marker`
 * store. Returns `null` when the store doesn't exist (fresh DB) or the
 * record is absent.
 */
export function readMarker(db: IDBDatabase, space: string): Promise<IdbMarkerRecord | null> {
  return new Promise((resolve, reject) => {
    if (!db.objectStoreNames.contains(IDB_MARKER_STORE)) {
      resolve(null);
      return;
    }
    const tx = db.transaction(IDB_MARKER_STORE, "readonly");
    const store = tx.objectStore(IDB_MARKER_STORE);
    const req = store.get(space);
    req.onsuccess = () => {
      const result = req.result as IdbMarkerRecord | undefined;
      resolve(result ?? null);
    };
    req.onerror = () => reject(req.error);
  });
}

/**
 * Puts `markers` into the marker store inside the open version-change transaction,
 * unlike {@link writeMarkers}, which opens its own transaction.
 * Throws when the migration chain never created the marker store.
 */
function putMarkersInUpgrade(db: IDBDatabase, tx: IDBTransaction, markers: readonly MarkerWriteInput[]): void {
  if (markers.length === 0) return;
  if (!db.objectStoreNames.contains(IDB_MARKER_STORE)) {
    throw new Error(
      `IDB: the "${IDB_MARKER_STORE}" store does not exist after applying the migration, ` +
        "so its marker can't be written. The migration chain should create this store in its first migration."
    );
  }
  const markerStore = tx.objectStore(IDB_MARKER_STORE);
  if (markerStore.keyPath !== "space") {
    throw new Error(`IDB: the "${IDB_MARKER_STORE}" store must use the key path "space" to write markers.`);
  }
  for (const marker of markers) markerStore.put(toMarkerRecord(marker));
}

/**
 * Open `dbName` at `targetVersion` and, inside `upgradeneeded`, apply `ops`
 * and then write `markers`. Then close the connection.
 *
 * Schema changes and markers share the one version-change transaction, so
 * they commit together or not at all. The database can never end up with a
 * new schema and an old marker. If anything throws, including a missing
 * marker store, IndexedDB rolls the whole upgrade back and the database
 * stays at its previous version.
 *
 * Markers are written after every op, so a marker store created by one of
 * the ops (on a fresh database) already exists when they're written.
 *
 * Returns the number of ops applied.
 */
export function openAndUpgrade(input: {
  readonly factory: IDBFactory;
  readonly dbName: string;
  readonly targetVersion: number;
  readonly ops: readonly IdbDdlOp[];
  readonly markers?: readonly MarkerWriteInput[];
  readonly onOperationStart?: (op: IdbDdlOp) => void;
  readonly onOperationComplete?: (op: IdbDdlOp) => void;
  /**
   * Runs after a `transformRecords` op rewrites its store, in the same transaction, so a
   * failure rolls back both. Do not `await`; chain through IDB events. Call `onDone()` once
   * to continue, or `onDone(error)` to abort the upgrade and reject with `error`.
   * `op` is a copy of the operation, so identify it by `opIndex`, its position in `ops`.
   */
  readonly onTransformRecords?: (
    tx: IDBTransaction,
    op: TransformRecordsOp,
    onDone: (error?: unknown) => void,
    opIndex: number
  ) => void;
}): Promise<number> {
  return new Promise((resolve, reject) => {
    const ops = input.ops.map((op) => (op.kind === "transformRecords" ? snapshotRecordTransform(op) : op));
    assertNoMigrationPlaceholders(ops);
    const request = input.factory.open(input.dbName, input.targetVersion);

    // `onblocked` fires when another connection is open at an older version and
    // hasn't closed yet. The open request is still live — it will proceed once
    // the blocking connection closes. Rejecting here would abandon a request
    // that would have succeeded, so we just warn and let it resolve naturally.
    // A stale connection from a previous same-page navigation (e.g. the
    // openAndReadMarkers call above us) closes within the same microtask flush;
    // another tab holding an open connection is the only scenario where this
    // would hang indefinitely, so we set a timeout as a last resort.
    let blockedTimer: ReturnType<typeof setTimeout> | undefined;
    const clearBlocked = () => {
      if (blockedTimer !== undefined) clearTimeout(blockedTimer);
      blockedTimer = undefined;
    };

    // An error inside `upgradeneeded` aborts the upgrade, but the open request
    // then fails with a generic `AbortError`. Keep the original error so the
    // caller sees what actually went wrong: either one thrown while applying
    // the ops, or the transaction's own error when a request fails later,
    // such as a marker `put` hitting a quota or constraint error.
    let upgradeError: unknown;
    // Set when the blocked timeout gave up. The request stays queued and cannot be cancelled, so
    // it must not run its upgrade once it is unblocked: its caller has already seen a failure.
    let abandoned = false;

    request.onupgradeneeded = (event) => {
      const target = event.target as IDBOpenDBRequest;
      const db = target.result;
      const tx = target.transaction;
      if (tx === null) {
        reject(new Error("IDB: upgradeneeded fired with null version-change transaction"));
        return;
      }
      if (abandoned) {
        tx.abort();
        return;
      }
      // The open is no longer blocked. An upgrade can run longer than the blocked timeout, and the
      // timer must not reject an upgrade that is running and will commit.
      clearBlocked();
      tx.addEventListener("abort", () => {
        upgradeError ??= tx.error ?? undefined;
      });
      const failUpgrade = (error: unknown): void => {
        upgradeError = error;
        tx.abort();
      };
      /**
       * Runs the op at `index`, then the hook and completion callback, then the next op.
       * Once every op has run, writes the markers. Any thrown error aborts the upgrade.
       */
      const runNext = (index: number): void => {
        try {
          const op = ops[index];
          if (op) {
            input.onOperationStart?.(op);
            applyOneDdlOp(
              db,
              tx,
              op,
              () => finishOp(op, index),
              (error) => {
                upgradeError = error;
              }
            );
          } else {
            putMarkersInUpgrade(db, tx, input.markers ?? []);
          }
        } catch (error) {
          failUpgrade(error);
        }
      };
      /**
       * Runs once an op's DDL has been applied. A `transformRecords` hook may finish
       * asynchronously, so the next op starts from its `onDone`, never more than once.
       */
      const finishOp = (op: IdbDdlOp, index: number): void => {
        let completed = false;
        /**
         * Completes the op exactly once: later calls are ignored. A defined `hookError`, or
         * an error thrown by `onOperationComplete`, aborts the upgrade instead of starting the next op.
         */
        const onDone = (hookError?: unknown) => {
          if (completed) return;
          completed = true;
          try {
            if (hookError !== undefined) throw hookError;
            input.onOperationComplete?.(op);
            runNext(index + 1);
          } catch (error) {
            failUpgrade(error);
          }
        };
        if (op.kind === "transformRecords" && input.onTransformRecords) {
          try {
            input.onTransformRecords(tx, op, onDone, index);
          } catch (error) {
            onDone(error);
          }
        } else {
          onDone();
        }
      };
      runNext(0);
    };

    request.onsuccess = (event) => {
      clearBlocked();
      const db = (event.target as IDBOpenDBRequest).result;
      db.close();
      resolve(ops.length);
    };

    request.onerror = (event) => {
      clearBlocked();
      const err = upgradeError ?? (event.target as IDBOpenDBRequest).error;
      reject(err ?? new Error("IDB: migration open request failed without an error object"));
    };

    request.onblocked = () => {
      console.warn(
        `[prisma-idb] Migration of "${input.dbName}" is waiting for another connection to close. ` +
          "If you have the app open in another tab, close it to proceed."
      );
      // The event can fire again; keep one timer so an earlier one can't outlive clearBlocked().
      clearBlocked();
      blockedTimer = setTimeout(() => {
        abandoned = true;
        reject(
          new Error(
            `IDB: migration of "${input.dbName}" is blocked — another connection is open at an older ` +
              "version and did not close within 30 s. Close other tabs/connections to this database and retry."
          )
        );
      }, 30_000);
    };
  });
}
