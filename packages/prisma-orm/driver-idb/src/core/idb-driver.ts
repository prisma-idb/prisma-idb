import type { RuntimeDriverInstance } from "@prisma/orm-framework/components/execution";
import { executeIdbPlan } from "./execute";
import { registerEnvironment } from "./execute/environment";
import { MARKER_STORE_NAME, type IdbMarkerRecord, type IdbPlanBody } from "./plan-body";
import { createTransactionScope, type IdbTransactionScope } from "./transaction-scope";

/** The connection a driver instance holds. Kept off the class so its type stays structural. */
interface ConnectionState {
  /** The current connection, or `undefined` while a newer version has it closed and nothing has reopened it. */
  db: Promise<IDBDatabase> | undefined;
  generation: number;
  closed: boolean;
  /**
   * The contract markers of the last verified connection, read when that connection opened.
   * A reopened connection must find the same markers, or the contract changed and the driver refuses it.
   */
  markers: Promise<ReadonlyMap<string, string> | null> | undefined;
  /** Opens a connection. A reopening connection verifies `markers` against the database it finds. */
  readonly open: (reopening: boolean) => Promise<IDBDatabase>;
}

const connections = new WeakMap<IdbRuntimeDriverInstance, ConnectionState>();

/**
 * Errors that end a reconnect for good. Any other failure to reopen may be transient, so the
 * driver tries again on its next use.
 */
const permanentErrors = new WeakSet<object>();

function permanentError(message: string): Error {
  const error = new Error(message);
  permanentErrors.add(error);
  return error;
}

function databaseDeletedError(dbName: string): Error {
  return permanentError(`IDB: "${dbName}" was deleted while the driver was disconnected.`);
}

function rejected(error: Error): Promise<never> {
  const promise = Promise.reject(error);
  promise.catch(() => {});
  return promise;
}

/** Own the database connection and execute driver plans after it opens. */
export class IdbRuntimeDriverInstance implements RuntimeDriverInstance<"idb", "idb"> {
  readonly familyId = "idb" as const;
  readonly targetId = "idb" as const;

  constructor(dbName: string, version?: number, factory?: IDBFactory, keyRange?: typeof IDBKeyRange) {
    const state: ConnectionState = {
      db: undefined,
      generation: 0,
      closed: false,
      markers: undefined,
      open: (reopening) => {
        const previous = reopening ? state.markers : undefined;
        if (reopening && !previous) throw new Error("IDB: the driver reconnected before it verified a connection.");
        let verified = false;
        let deleted = false;
        // Read as the connection opens, so a marker rewritten later without a version change
        // doesn't become the baseline the next connection is compared with.
        let opening: Promise<ReadonlyMap<string, string> | null> | undefined;
        const opened: Promise<IDBDatabase> = openIdbDatabase(
          dbName,
          reopening ? undefined : version,
          factory,
          keyRange,
          reopening,
          (_db, newVersion) => {
            if (state.db !== opened || state.closed) return;
            if (newVersion === null) {
              deleted = true;
              // A connection still verifying reports the deletion itself, once the verification ends.
              if (verified) state.db = rejected(databaseDeletedError(dbName));
              return;
            }
            // An unverified connection keeps the markers of the last verified one.
            if (verified) state.markers = opening;
            state.db = undefined;
            state.generation++;
          },
          (db) => {
            opening = readContractHashes(db);
          }
        )
          .then(async (db) => {
            if (previous) {
              const [before, after] = await Promise.all([previous, opening!]);
              if (state.closed) {
                db.close();
                throw permanentError("IDB: driver is closed");
              }
              if (deleted) throw databaseDeletedError(dbName);
              // A newer upgrade may have closed this connection during the marker read.
              if (state.db !== opened) return this.db;
              if (
                !before ||
                !after ||
                before.get("app") !== after.get("app") ||
                [...before].some(([space, hash]) => after.get(space) !== hash)
              ) {
                db.close();
                throw permanentError(
                  `IDB: "${dbName}" contract markers changed or can't be read. Create a client with the current contract.`
                );
              }
            }
            verified = true;
            return db;
          })
          .catch((error: unknown) => {
            // A reopen that failed for an ordinary reason leaves the driver able to try again.
            const permanent = typeof error === "object" && error !== null && permanentErrors.has(error);
            if (reopening && !permanent && state.db === opened) state.db = undefined;
            throw error;
          });
        return opened;
      },
    };
    state.db = state.open(false);
    connections.set(this, state);
  }

  /**
   * The live IDBDatabase connection. Resolves once the database is open and
   * ready for use.
   *
   * `execute()` and `transaction()` await this before opening a transaction.
   * The Promise is shared, so concurrent callers get the same database object.
   * When another connection upgrades the database, this connection closes so
   * the upgrade can run. The next read may reconnect if the existing contract
   * spaces still have their previous hashes.
   */
  get db(): Promise<IDBDatabase> {
    const state = connections.get(this)!;
    if (state.closed) return Promise.reject(new Error("IDB: driver is closed"));
    state.db ??= state.open(true);
    return state.db;
  }

  /**
   * Changes each time a newer version closes this driver's connection. The
   * runtime compares it to decide when to check the contract marker again,
   * since the upgrade may have moved the database to another contract.
   */
  get connectionGeneration(): number {
    return connections.get(this)!.generation;
  }

  async close(): Promise<void> {
    const state = connections.get(this)!;
    state.closed = true;
    const db = await state.db?.catch(() => undefined);
    db?.close();
  }

  /**
   * Read the contract marker from the `_prisma_next_marker` store.
   *
   * Reads the `"app"` marker, the one for the contract the client was built from.
   * Extension spaces, such as the sync stores, keep their own marker rows, and
   * the runtime has no contract for them to compare against, so they are not read.
   *
   * Returns `null` when the marker store does not exist (fresh database
   * that hasn't been initialised yet) or when no marker record is present.
   *
   * Called by `IdbRuntimeImpl.verifyMarker()` to check that the live IDB
   * schema matches the contract.
   */
  async readMarker(): Promise<IdbMarkerRecord | null> {
    const db = await this.db;
    if (!db.objectStoreNames.contains(MARKER_STORE_NAME)) {
      return null;
    }
    return new Promise((resolve, reject) => {
      const tx = db.transaction(MARKER_STORE_NAME, "readonly");
      const store = tx.objectStore(MARKER_STORE_NAME);

      const appReq = store.get("app");
      appReq.onsuccess = () => {
        const result = appReq.result as IdbMarkerRecord | undefined;
        resolve(result ?? null);
      };
      appReq.onerror = () => reject(appReq.error);

      tx.onerror = () => reject(tx.error);
    });
  }

  /**
   * Open a multi-store readwrite transaction and wrap it in an
   * {@link IdbTransactionScope}.
   *
   * Awaits the live `IDBDatabase` connection before opening the transaction.
   * Used by `withMutationScope()` in `client-idb` to run cross-store writes
   * atomically.
   */
  async transaction(storeNames: string[], mode: IDBTransactionMode = "readwrite"): Promise<IdbTransactionScope> {
    const db = await this.db;
    return createTransactionScope(db, storeNames, mode);
  }

  /**
   * Execute an IDB plan body and yield rows as an async iterable.
   *
   * Opens a new IDB transaction for each call, collects all rows inside the
   * transaction (collect-then-yield; see execute/index.ts for rationale),
   * and yields them after the transaction commits.
   *
   * Called by `IdbRuntimeImpl.runDriver()` in `@prisma-idb/runtime-idb`.
   */
  execute(plan: IdbPlanBody): AsyncIterable<Record<string, unknown>> {
    const connection = () => this.db;
    return {
      /** Wait for commit before exposing materialized rows to the runtime. */
      [Symbol.asyncIterator]() {
        return (async function* () {
          const db = await connection();
          const rows = await executeIdbPlan(db, plan);
          yield* rows;
        })();
      },
    };
  }
}

/** Read the markers from one connection without keeping the version change blocked. */
function readContractHashes(db: IDBDatabase): Promise<ReadonlyMap<string, string> | null> {
  if (!db.objectStoreNames.contains(MARKER_STORE_NAME)) return Promise.resolve(new Map());
  return new Promise((resolve) => {
    try {
      const request = db.transaction(MARKER_STORE_NAME).objectStore(MARKER_STORE_NAME).getAll();
      request.onerror = () => resolve(null);
      request.onsuccess = () => {
        const hashes = new Map<string, string>();
        for (const marker of request.result as IdbMarkerRecord[]) {
          if (typeof marker?.space !== "string" || typeof marker.storageHash !== "string") {
            resolve(null);
            return;
          }
          hashes.set(marker.space, marker.storageHash);
        }
        resolve(hashes);
      };
    } catch {
      resolve(null);
    }
  });
}

/**
 * Opens an IDB database and resolves once it is ready for use.
 *
 * Wraps the IDB event-based open API in a Promise. The driver does not own schema,
 * so it has no `upgradeneeded` handler for a first connection. Migrations are applied
 * by `openAndUpgrade` (target-idb), which opens the database at a specific version
 * and runs DDL inside the version-change transaction.
 *
 * When version is omitted the IDB spec opens the database at its current version
 * (or version 1 for a brand-new database). This is the correct runtime behaviour
 * per ADR 001: the migration runner owns version bumping; the runtime just connects
 * to whatever schema is already in place.
 *
 * A `reopening` connection adds an `upgradeneeded` handler. The database already
 * existed once, so an upgrade here means it was deleted. The handler aborts the
 * upgrade, which discards the empty database instead of creating it, and rejects.
 */
function openIdbDatabase(
  dbName: string,
  version: number | undefined,
  factory: IDBFactory = indexedDB,
  keyRange: typeof IDBKeyRange | undefined = globalThis.IDBKeyRange,
  reopening: boolean,
  onVersionChange: (db: IDBDatabase, newVersion: number | null) => void,
  onConnect: (db: IDBDatabase) => void
): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const req = factory.open(dbName, version);

    if (reopening) {
      req.onupgradeneeded = () => {
        req.transaction!.abort();
        reject(databaseDeletedError(dbName));
      };
    }

    req.onerror = () => {
      reject(req.error);
    };

    req.onblocked = () => {
      reject(new Error(`IDB open blocked for "${dbName}": another connection is open with an older version.`));
    };

    req.onsuccess = () => {
      const db = req.result;
      // Ops on this connection compare keys and build ranges with the factory it came from.
      registerEnvironment(db, { cmp: (a, b) => factory.cmp(a, b), keyRange });
      // Start the marker read before anything can close this connection.
      onConnect(db);
      // Multi-tab safety: when another connection, in this tab or another one,
      // opens this database at a higher version, the IDB spec fires
      // `versionchange` on every other open connection. If we don't close, that
      // open request waits on `blocked` until we do. Closing here releases the
      // lock. After an upgrade, the driver opens a new connection on its next
      // use. After a deletion (`newVersion` is null) it doesn't, so it never
      // recreates an empty database.
      db.onversionchange = (event) => {
        onVersionChange(db, event.newVersion);
        db.close();
      };
      resolve(db);
    };
  });
}
