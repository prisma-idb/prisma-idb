/**
 * Callback-based IDB operation executors.
 *
 * All functions are purely event-driven — no Promises or async/await inside
 * IDB transaction event handlers. This is required because IDB transactions
 * auto-commit when no pending requests exist and the microtask queue drains;
 * interleaving a microtask boundary (await) between IDB requests would risk
 * premature auto-commit.
 *
 * Pattern: each `exec*` function
 *   1. Issues one or more IDB requests **synchronously**.
 *   2. Calls `onComplete(rows)` when the op's work is done (inside onsuccess).
 *   3. Calls `onError(err)` if a request or the transaction fails.
 *
 * The caller (execute/index.ts) resolves the outer Promise from `tx.oncomplete`
 * so write durability is guaranteed before rows are delivered.
 */
import type {
  IdbAddPlan,
  IdbAtomicPlan,
  IdbCountPlan,
  IdbCursorScanPlan,
  IdbDeletePlan,
  IdbGetAllPlan,
  IdbKeyGetPlan,
  IdbKeysPlan,
  IdbPutPlan,
  IdbScanWritePlan,
  IdbUpdatePlan,
} from "../plan-body";
import {
  IdbExecuteError,
  isTransactionInactiveError,
  transactionInactiveError,
  type IdbExecuteErrorCode,
} from "./error";
import { keyIdentity } from "./key-identity";
import { toOptionalIdbKeyRange } from "./key-range";
import { environmentOf } from "./environment";

/** A record returned by an IDB operation. */
type Row = Record<string, unknown>;
/** Deliver rows while the operation is still inside an IDB event callback. */
type OnComplete = (rows: Row[]) => void;
/** Route operation failures to the transaction owner. */
type OnError = (err: unknown) => void;

/**
 * The error for a failed request: `IDB <what> failed on <target>: <cause>`.
 * `target` defaults to the plan's store; pass it when the message also names an index.
 */
function opError(
  code: IdbExecuteErrorCode,
  plan: IdbAtomicPlan,
  what: string,
  cause: unknown,
  target = `store "${plan.storeName}"`
): IdbExecuteError {
  return new IdbExecuteError(
    { code, planKind: plan.kind, storeName: plan.storeName, cause },
    `IDB ${what} failed on ${target}: ${String(cause)}`
  );
}

/** `store "users"` or `store "users" (index "by_name")`, for plans that may read through an index. */
function storeTarget(plan: { storeName: string; indexName?: string }): string {
  const index = plan.indexName !== undefined ? ` (index "${plan.indexName}")` : "";
  return `store "${plan.storeName}"${index}`;
}

/** Route synchronous event-handler failures through the same channel as request errors. */
function guardCallback(
  plan: IdbAtomicPlan,
  code: IdbExecuteErrorCode,
  what: string,
  onError: OnError,
  run: () => void
): () => void {
  return () => {
    try {
      run();
    } catch (cause) {
      onError(cause instanceof IdbExecuteError ? cause : opError(code, plan, what, cause));
    }
  };
}

/** Updates preserve identity. A key move needs referential and sync delete/create semantics. */
function assertUnchangedPrimaryKey(store: IDBObjectStore, plan: IdbAtomicPlan, key: IDBValidKey, row: Row): void {
  const keyPath = store.keyPath;
  if (keyPath == null) return;
  /** Resolve an inline key path, including dotted paths, from the merged record. */
  const extract = (path: string): unknown =>
    path === ""
      ? row
      : path
          .split(".")
          .reduce<unknown>(
            (value, field) => (value !== null && typeof value === "object" ? (value as Row)[field] : undefined),
            row
          );
  const nextKey = (typeof keyPath === "string" ? extract(keyPath) : keyPath.map(extract)) as IDBValidKey;
  if (environmentOf(store).cmp(key, nextKey) !== 0) {
    throw new IdbExecuteError(
      { code: "PRIMARY_KEY_CHANGE_UNSUPPORTED", planKind: plan.kind, storeName: plan.storeName },
      `Cannot change the primary key of a row in store "${plan.storeName}". Primary keys are immutable. Delete the row and create it again only after handling dependent records. Restrictive relations can block the delete, and cascading relations can delete dependent records.`
    );
  }
}

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Dispatch an atomic plan to its IDB operation within a live transaction.
 *
 * All IDB requests are issued synchronously. `onComplete` is called once all
 * requests for this op have resolved (still inside IDB event handlers — no
 * async gap). `onError` is called on the first request failure.
 */
export function executeOpInTx(
  store: IDBObjectStore,
  plan: IdbAtomicPlan,
  onComplete: OnComplete,
  onError: OnError
): void {
  try {
    dispatchOp(store, plan, onComplete, onError);
  } catch (err) {
    // Requests are issued synchronously, so a dead transaction surfaces here as a
    // thrown DOMException. Route every failure to onError so the caller can abort.
    if (isTransactionInactiveError(err)) return onError(transactionInactiveError(plan.kind, plan.storeName, err));
    onError(err);
  }
}

/** Select the executor for an atomic plan without introducing asynchronous gaps. */
function dispatchOp(store: IDBObjectStore, plan: IdbAtomicPlan, onComplete: OnComplete, onError: OnError): void {
  switch (plan.kind) {
    case "key-get":
      return execKeyGet(store, plan, onComplete, onError);
    case "get-all":
      return execGetAll(store, plan, onComplete, onError);
    case "cursor-scan":
      return execCursorScan(store, plan, onComplete, onError);
    case "count":
      return execCount(store, plan, onComplete, onError);
    case "keys":
      return execKeys(store, plan, onComplete, onError);
    case "add":
      return execAdd(store, plan, onComplete, onError);
    case "put":
      return execPut(store, plan, onComplete, onError);
    case "update":
      return execUpdate(store, plan, onComplete, onError);
    case "delete":
      return execDelete(store, plan, onComplete, onError);
    case "scan-write":
      return execScanWrite(store, plan, onComplete, onError);
    default: {
      // Unreachable for a well-typed plan; a stale driver build receiving a newer plan kind
      // would otherwise never call onComplete/onError and hang the caller.
      const unknown: never = plan;
      return onError(new Error(`Unknown IDB plan kind: ${String((unknown as { kind?: unknown }).kind)}`));
    }
  }
}

/** Returns the IDB transaction mode appropriate for a given atomic plan. */
export function planTxMode(plan: IdbAtomicPlan): IDBTransactionMode {
  return plan.kind === "add" ||
    plan.kind === "put" ||
    plan.kind === "update" ||
    plan.kind === "delete" ||
    plan.kind === "scan-write"
    ? "readwrite"
    : "readonly";
}

// ── Per-operation executors ──────────────────────────────────────────────────

/** Read one primary key and return no rows when it is absent. */
function execKeyGet(store: IDBObjectStore, plan: IdbKeyGetPlan, onComplete: OnComplete, onError: OnError): void {
  const req = store.get(plan.key);
  req.onsuccess = () => {
    const value = req.result as Row | undefined;
    onComplete(value !== undefined ? [value] : []);
  };
  req.onerror = () => onError(opError("KEY_GET_FAILED", plan, "key-get", req.error));
}

/** Read a bounded range from a store or index, handling a zero cap explicitly. */
function execGetAll(store: IDBObjectStore, plan: IdbGetAllPlan, onComplete: OnComplete, onError: OnError): void {
  // getAll(undefined, 0) would read everything, so a zero cap is answered without a request.
  if (plan.count === 0) return onComplete([]);

  const source = plan.indexName !== undefined ? store.index(plan.indexName) : store;
  const req = source.getAll(toOptionalIdbKeyRange(plan.range, environmentOf(store).keyRange), plan.count);
  req.onsuccess = () => onComplete(req.result as Row[]);
  req.onerror = () => onError(opError("GET_ALL_FAILED", plan, "get-all", req.error, storeTarget(plan)));
}

/** Count a store or index range without materializing record values. */
function execCount(store: IDBObjectStore, plan: IdbCountPlan, onComplete: OnComplete, onError: OnError): void {
  const source: IDBObjectStore | IDBIndex = plan.indexName !== undefined ? store.index(plan.indexName) : store;
  const range = toOptionalIdbKeyRange(plan.range, environmentOf(store).keyRange);
  const req = range !== undefined ? source.count(range) : source.count();
  req.onsuccess = () => onComplete([{ count: req.result }]);
  req.onerror = () => onError(opError("COUNT_FAILED", plan, "count", req.error, storeTarget(plan)));
}

/** Read primary keys for existence checks without fetching record values. */
function execKeys(store: IDBObjectStore, plan: IdbKeysPlan, onComplete: OnComplete, onError: OnError): void {
  const source: IDBObjectStore | IDBIndex = plan.indexName !== undefined ? store.index(plan.indexName) : store;
  const fail = (cause: unknown) => onError(opError("KEYS_FAILED", plan, "keys read", cause, storeTarget(plan)));
  const range = toOptionalIdbKeyRange(plan.range, environmentOf(store).keyRange);

  // getKey() requires a query (null/absent throws), so a range-less single-key
  // read is expressed as getAllKeys(undefined, 1) instead.
  if (plan.take === 1 && range !== undefined) {
    const req = source.getKey(range);
    req.onsuccess = () => onComplete(req.result === undefined ? [] : [{ key: req.result }]);
    req.onerror = () => fail(req.error);
    return;
  }

  if (plan.take === 0) {
    onComplete([]);
    return;
  }

  const req = source.getAllKeys(range, plan.take);
  req.onsuccess = () => onComplete((req.result as IDBValidKey[]).map((key) => ({ key })));
  req.onerror = () => fail(req.error);
}

/** Filter cursor rows and stop at the page limit unless sorting needs the full range. */
function execCursorScan(
  store: IDBObjectStore,
  plan: IdbCursorScanPlan,
  onComplete: OnComplete,
  onError: OnError
): void {
  // Capture plan fields to avoid repeated property access inside the hot loop.
  const comparator = plan.comparator;
  const filter = plan.filter;
  const skip = plan.skip;
  const take = plan.take;

  // Nothing can be returned, so don't open a cursor.
  if (take === 0) return onComplete([]);

  const source: IDBObjectStore | IDBIndex = plan.indexName !== undefined ? store.index(plan.indexName) : store;

  // openCursor accepts null to mean "no range restriction".
  const req = source.openCursor(
    toOptionalIdbKeyRange(plan.range, environmentOf(store).keyRange) ?? null,
    plan.direction ?? "next"
  );
  const collected: Row[] = [];
  let skippedCount = 0;

  req.onsuccess = guardCallback(plan, "CURSOR_SCAN_FAILED", "cursor-scan callback", onError, () => {
    const cursor = req.result as IDBCursorWithValue | null;

    if (cursor === null) {
      // Cursor exhausted. If a comparator is set we collected all matching rows
      // before sorting; apply sort + skip/take now.
      if (comparator !== undefined) {
        collected.sort(comparator);
        const offset = skip ?? 0;
        onComplete(take !== undefined ? collected.slice(offset, offset + take) : collected.slice(offset));
      } else {
        onComplete(collected);
      }
      return;
    }

    const row = cursor.value as Row;

    if (filter === undefined || filter(row)) {
      if (comparator !== undefined) {
        // Must collect ALL matching rows before sorting — can't apply skip/take
        // inline because earlier rows might be sorted out.
        collected.push(row);
      } else {
        // No comparator: apply skip/take inline so we avoid collecting rows
        // that will be discarded.
        if (skip !== undefined && skippedCount < skip) {
          skippedCount++;
        } else if (take === undefined || collected.length < take) {
          collected.push(row);
          if (take !== undefined && collected.length === take) {
            // Take limit reached — stop the cursor early. The transaction has
            // no more pending requests and will auto-commit, triggering
            // tx.oncomplete → resolve(rows) in the outer wrapper.
            onComplete(collected);
            return; // intentionally no cursor.continue()
          }
        }
      }
    }

    cursor.continue();
  });

  req.onerror = () => onError(opError("CURSOR_SCAN_FAILED", plan, "cursor-scan", req.error));
}

/**
 * The record as stored: `record` itself, plus the generated key when an
 * `autoIncrement` store with an inline `keyPath` filled it in. IDB writes the
 * generated key into its own stored copy, never into the caller's object, so
 * the echo needs it set from `req.result`.
 */
function withGeneratedKey(
  store: IDBObjectStore,
  record: Record<string, unknown>,
  key: IDBValidKey
): Record<string, unknown> {
  if (!store.autoIncrement || typeof store.keyPath !== "string" || record[store.keyPath] !== undefined) return record;
  return { ...record, [store.keyPath]: key };
}

/**
 * The latest date given to an `afterNewestIn` add, per transaction and then per store and index.
 * Adds issued together each read the index before any of them is stored, so the index alone would
 * give them all the same date.
 */
const lastAddedDates = new WeakMap<IDBTransaction, Map<string, number>>();

/** The last time a `Date` can hold. A record dated past it would be left out of the index. */
const MAX_TIME = 8.64e15;

/** Insert without overwriting, dating the record after the newest one in the `afterNewestIn` index if the plan names it. */
function execAdd(store: IDBObjectStore, plan: IdbAddPlan, onComplete: OnComplete, onError: OnError): void {
  if (plan.afterNewestIn === undefined) return addRecord(store, plan, onComplete, onError);
  const index = store.index(plan.afterNewestIn);
  const req = index.openKeyCursor(null, "prev");
  req.onsuccess = guardCallback(plan, "ADD_FAILED", "add", onError, () => {
    if (typeof index.keyPath !== "string" || index.keyPath.includes(".")) {
      throw new TypeError(`Index "${index.name}" can't date added records: its key must be one top-level Date field.`);
    }
    const field = index.keyPath;
    const date = plan.record[field];
    if (!(date instanceof Date)) return addRecord(store, plan, onComplete, onError);

    const dates = lastAddedDates.get(store.transaction) ?? new Map<string, number>();
    lastAddedDates.set(store.transaction, dates);
    const target = JSON.stringify([store.name, index.name]);
    const stored = req.result?.key;
    const newest = Math.max(stored instanceof Date ? stored.getTime() : -Infinity, dates.get(target) ?? -Infinity);
    const time = Math.min(Math.max(date.getTime(), newest + 1), MAX_TIME);
    dates.set(target, time);
    addRecord(store, { ...plan, record: { ...plan.record, [field]: new Date(time) } }, onComplete, onError);
  });
  req.onerror = () => onError(opError("ADD_FAILED", plan, "add", req.error));
}

/** Add the record as given, then echo any generated inline key. */
function addRecord(store: IDBObjectStore, plan: IdbAddPlan, onComplete: OnComplete, onError: OnError): void {
  // Use the optional out-of-line key when provided; otherwise IDB derives the
  // key from the record via the store's keyPath.
  const req = plan.key !== undefined ? store.add(plan.record, plan.key) : store.add(plan.record);
  // Echo the record back — IDB has no RETURNING clause.
  req.onsuccess = () => onComplete([withGeneratedKey(store, plan.record, req.result)]);
  req.onerror = () => onError(opError("ADD_FAILED", plan, "add", req.error));
}

/** Replace or insert a record and echo any generated inline key. */
function execPut(store: IDBObjectStore, plan: IdbPutPlan, onComplete: OnComplete, onError: OnError): void {
  // Use the optional out-of-line key when provided; otherwise IDB derives the
  // key from the record via the store's keyPath.
  const req = plan.key !== undefined ? store.put(plan.record, plan.key) : store.put(plan.record);
  // Echo the record back — IDB has no RETURNING clause.
  req.onsuccess = () => onComplete([withGeneratedKey(store, plan.record, req.result)]);
  req.onerror = () => onError(opError("PUT_FAILED", plan, "put", req.error));
}

/** Read, merge, and write a patch in one transaction while preserving primary-key identity. */
function execUpdate(store: IDBObjectStore, plan: IdbUpdatePlan, onComplete: OnComplete, onError: OnError): void {
  // Step 1: read the current record.
  const getReq = store.get(plan.key);
  getReq.onsuccess = guardCallback(plan, "PUT_FAILED", "update (put phase)", onError, () => {
    const existing = getReq.result as Row | undefined;
    // A missing row is not updated: `put` is the operation that inserts.
    if (existing === undefined) {
      onComplete([]);
      return;
    }
    // Step 2: shallow-merge patch onto existing record.
    const merged: Row = { ...existing, ...plan.patch };
    // Step 3: write the merged record back.
    assertUnchangedPrimaryKey(store, plan, plan.key, merged);
    const putReq = store.keyPath === null ? store.put(merged, plan.key) : store.put(merged);
    putReq.onsuccess = () => onComplete([merged]);
    putReq.onerror = () => onError(opError("PUT_FAILED", plan, "update (put phase)", putReq.error));
  });
  getReq.onerror = () => onError(opError("KEY_GET_FAILED", plan, "update (get phase)", getReq.error));
}

/** Delete each key in the requested range and echo its previous row. */
function execDelete(store: IDBObjectStore, plan: IdbDeletePlan, onComplete: OnComplete, onError: OnError): void {
  // `plan.key` may be a single key or an `IDBKeyRange` spanning several
  // records (deleteMany). Walk a cursor over it so every matched record is
  // captured (and its key individually deleted) before moving on — this
  // both echoes the deleted row(s), mirroring add/put/update, and gives an
  // accurate affected-row count for both the single-key and range cases via
  // the same drain-and-count `runExecute()` already uses for every other op.
  const req = store.openCursor(plan.key);
  const collected: Row[] = [];

  req.onsuccess = guardCallback(plan, "DELETE_FAILED", "delete callback", onError, () => {
    const cursor = req.result as IDBCursorWithValue | null;
    if (cursor === null) {
      onComplete(collected);
      return;
    }
    collected.push(cursor.value as Row);
    const delReq = cursor.delete();
    delReq.onsuccess = guardCallback(plan, "DELETE_FAILED", "delete callback", onError, () => cursor.continue());
    delReq.onerror = () => onError(opError("DELETE_FAILED", plan, "delete", delReq.error));
  });
  req.onerror = () => onError(opError("DELETE_FAILED", plan, "delete", req.error));
}

/** Write each matching cursor row once, even when its indexed value moves forward. */
function execScanWrite(store: IDBObjectStore, plan: IdbScanWritePlan, onComplete: OnComplete, onError: OnError): void {
  // A zero limit writes nothing; without this the first match would be written before the limit check.
  if (plan.take === 0) return onComplete([]);

  // Cursor must be opened on a readwrite transaction (enforced by planTxMode).
  const source = plan.indexName !== undefined ? store.index(plan.indexName) : store;
  const req = source.openCursor(toOptionalIdbKeyRange(plan.range, environmentOf(store).keyRange) ?? null, "next");
  const collected: Row[] = [];
  // An index cursor revisits a record whose indexed field the patch moved forward (or that has several
  // multiEntry entries). Track written primary keys so each record is written and counted once.
  const writtenKeys = plan.indexName !== undefined && plan.write === "put-merged" ? new Set<string>() : undefined;

  req.onsuccess = guardCallback(plan, "PUT_FAILED", "scan-write callback", onError, () => {
    const cursor = req.result as IDBCursorWithValue | null;

    if (cursor === null) {
      // Cursor exhausted — deliver all collected rows.
      onComplete(collected);
      return;
    }

    const row = cursor.value as Row;

    // Skip rows that don't match the filter.
    if (plan.filter !== undefined && !plan.filter(row)) {
      cursor.continue();
      return;
    }

    if (writtenKeys !== undefined && writtenKeys.has(keyIdentity(cursor.primaryKey))) {
      cursor.continue();
      return;
    }

    if (plan.write === "delete") {
      // Capture the row value before deleting (so deleteAll can return it).
      collected.push(row);
      const delReq = cursor.delete();
      delReq.onsuccess = guardCallback(plan, "PUT_FAILED", "scan-write callback", onError, () => {
        if (plan.take !== undefined && collected.length >= plan.take) {
          onComplete(collected);
          return; // intentionally no cursor.continue() — transaction auto-commits
        }
        cursor.continue();
      });
      delReq.onerror = () => onError(opError("DELETE_FAILED", plan, "scan-write (delete)", delReq.error));
    } else {
      // put-merged: shallow-merge patch onto existing row, write back in-place.
      const merged: Row = { ...row, ...plan.patch };
      assertUnchangedPrimaryKey(store, plan, cursor.primaryKey, merged);
      const updReq = cursor.update(merged);
      updReq.onsuccess = guardCallback(plan, "PUT_FAILED", "scan-write callback", onError, () => {
        writtenKeys?.add(keyIdentity(cursor.primaryKey));
        collected.push(merged);
        if (plan.take !== undefined && collected.length >= plan.take) {
          onComplete(collected);
          return; // intentionally no cursor.continue()
        }
        cursor.continue();
      });
      updReq.onerror = () => onError(opError("PUT_FAILED", plan, "scan-write (put-merged)", updReq.error));
    }
  });

  req.onerror = () => onError(opError("CURSOR_SCAN_FAILED", plan, "scan-write cursor", req.error));
}
