import type { ExecutionPlan } from "@prisma/orm-framework/components/runtime";

// ── Marker store ─────────────────────────────────────────────────────────────

/**
 * Name of the object store that holds the contract marker.
 * The client-idb marker compatibility test checks the migration writer and this reader.
 *
 * Created during `upgradeneeded` by the migration runner. `IdbRuntime.verifyMarker()`
 * compares its stored hash with the contract's to detect schema drift.
 *
 * Upstream equivalent: `_prisma_marker` table in SQLite/Postgres,
 * `_prisma_marker` collection in MongoDB.
 */
export const MARKER_STORE_NAME = "_prisma_next_marker";

/**
 * Shape of a marker record stored in {@link MARKER_STORE_NAME}.
 *
 * Mirrors the framework's `ContractMarkerRecord` plus the `space` keying
 * field. Records are keyed by `space` (`"app"` for the single app space) so
 * the storage layout can accommodate future IDB extension spaces.
 *
 * `updatedAt` is a JavaScript `Date` (not an ISO string) because IndexedDB
 * serialises Dates natively via structured-clone.
 *
 * Non-key fields are optional for forward compatibility with future contract
 * versions that may add or remove marker metadata.
 */
export interface IdbMarkerRecord {
  /** Contract-space identifier (`"app"` for the single app space). */
  readonly space?: string;
  /** The `storageHash` from the contract that was last signed. */
  readonly storageHash: string;
  /** The `profileHash` from the contract that was last signed. */
  readonly profileHash?: string;
  /** Date the marker was last written. */
  readonly updatedAt?: Date | string;
  readonly invariants?: readonly string[];
  readonly contractJson?: unknown;
  readonly canonicalVersion?: number | null;
  readonly appTag?: string | null;
  readonly meta?: Record<string, unknown>;
}

/**
 * A key range as plain data. The driver builds the matching `IDBKeyRange` when it runs the plan, so a
 * plan's `range` fields never hold an `IDBKeyRange`. (`IdbDeletePlan.key` is the one exception: it still
 * takes an `IDBKeyRange`.) Each variant maps to the `IDBKeyRange` factory of the same name:
 *
 * - `only`: exactly `key`.
 * - `lower`: keys at or above `key`; above only when `open` is true.
 * - `upper`: keys at or below `key`; below only when `open` is true.
 * - `bound`: keys from `lower` to `upper`. Each end is closed unless `lowerOpen` or `upperOpen` is true.
 *
 * For a compound index, the keys are arrays.
 */
export type IdbKeyRangeDescriptor =
  | { readonly kind: "only"; readonly key: IDBValidKey }
  | { readonly kind: "lower"; readonly key: IDBValidKey; readonly open?: boolean }
  | { readonly kind: "upper"; readonly key: IDBValidKey; readonly open?: boolean }
  | {
      readonly kind: "bound";
      readonly lower: IDBValidKey;
      readonly upper: IDBValidKey;
      readonly lowerOpen?: boolean;
      readonly upperOpen?: boolean;
    };

/** The order a cursor walks keys in: ascending (`next`) or descending (`prev`). */
export type IdbScanDirection = "next" | "prev";

/**
 * In-memory predicate applied to each row while iterating a cursor.
 * Returns true if the row should be included in the result set.
 */
export type IdbRowFilter = (row: Record<string, unknown>) => boolean;

/**
 * In-memory comparator for ORDER BY.
 * Follows the same contract as Array.prototype.sort: negative / zero / positive.
 */
export type IdbRowComparator = (a: Record<string, unknown>, b: Record<string, unknown>) => number;

/**
 * Full cursor scan over an object store or index.
 *
 * Used for `findMany`, `findFirst`, and any query where an exact key lookup
 * isn't possible. Supports key-range restriction, in-memory filtering,
 * in-memory ordering, and OFFSET + LIMIT.
 *
 * When `indexName` is set, the cursor iterates the named secondary index
 * instead of the primary key order.
 *
 * Without a `comparator`, rows come back in cursor order (shaped by `indexName`
 * and `direction`), and the cursor stops as soon as `take` rows are collected.
 * That is how a caller gets `orderBy` + `take` without reading the whole range.
 * With a `comparator`, the cursor reads the whole range before sorting.
 */
export interface IdbCursorScanPlan extends ExecutionPlan {
  readonly kind: "cursor-scan";
  readonly storeName: string;
  readonly indexName?: string; // if set, iterate via this index
  readonly range?: IdbKeyRangeDescriptor; // restrict the cursor's key range
  readonly direction?: IdbScanDirection; // defaults to "next"
  readonly filter?: IdbRowFilter; // in-memory WHERE
  readonly comparator?: IdbRowComparator; // in-memory ORDER BY (when index order isn't enough)
  readonly skip?: number; // OFFSET
  readonly take?: number; // LIMIT (undefined = no limit)
}

/**
 * Primary-key O(1) lookup via `store.get(key)`.
 *
 * Used for `findUnique` on `@id` fields.
 */
export interface IdbKeyGetPlan extends ExecutionPlan {
  readonly kind: "key-get";
  readonly storeName: string;
  readonly key: IDBValidKey;
}

/**
 * Bulk read via `getAll`, in key order. Cheaper than a cursor when no row
 * filter, skip or early stop is needed.
 *
 * - Without `indexName`, reads the store; with it, reads through that index.
 * - Without `range`, reads everything.
 * - `count` caps the number of rows. `count: 0` returns no rows.
 *
 * Used for `findUnique` on `@@unique` fields and for index-backed `findMany`
 * on `@@index` fields.
 */
export interface IdbGetAllPlan extends ExecutionPlan {
  readonly kind: "get-all";
  readonly storeName: string;
  readonly indexName?: string;
  readonly range?: IdbKeyRangeDescriptor;
  readonly count?: number;
}

/**
 * Fields an `add` or `put` takes from another record, read in the same
 * transaction just before the write. `fields` maps a field of the written
 * record to a field of the source record. A field the source record lacks is
 * left out of the written record too. If the source record doesn't exist, the
 * written record keeps its own values.
 *
 * A batch that also reads or writes the source must declare its store in `storeNames`.
 */
export interface IdbCopyFrom {
  readonly storeName: string;
  readonly key: IDBValidKey;
  readonly fields: Readonly<Record<string, string>>;
}

/**
 * Insert a single record via `store.add(record[, key])`.
 *
 * Used for Prisma `create` semantics. IndexedDB rejects `add()` when the
 * primary key already exists, which preserves the "create never overwrites"
 * contract expected by callers.
 *
 * `key` is only needed for out-of-line key stores (`keyPath: null`).
 */
export interface IdbAddPlan extends ExecutionPlan {
  readonly kind: "add";
  readonly storeName: string;
  readonly record: Record<string, unknown>;
  readonly key?: IDBValidKey;
  readonly copyFrom?: IdbCopyFrom;
}

/**
 * Upsert or replace a single record via `store.put(record[, key])`.
 *
 * Used for upsert paths where the full replacement record is already known.
 * The driver echoes `record` back as the result row — IDB does not have
 * RETURNING.
 *
 * `key` is only needed for out-of-line key stores (`keyPath: null`).
 */
export interface IdbPutPlan extends ExecutionPlan {
  readonly kind: "put";
  readonly storeName: string;
  readonly record: Record<string, unknown>;
  readonly key?: IDBValidKey;
  readonly copyFrom?: IdbCopyFrom;
}

/**
 * Atomic partial update: get → merge → put in a single readwrite transaction.
 *
 * Used for updates where only a subset of fields change. The driver:
 *   1. Reads the current record via `store.get(key)`.
 *   2. Shallow-merges `patch` onto the existing record with `{ ...existing, ...patch }`.
 *   3. Writes the merged record back via `store.put(merged)`.
 *   4. Echoes the merged record as the result row.
 *
 * This preserves fields not mentioned in `patch` — unlike `IdbPutPlan` which
 * does a full replacement. The get and put are issued inside the same
 * readwrite transaction so no other writer can interleave.
 *
 * If no record exists for `key`, the driver writes nothing and yields no row.
 * `IdbPutPlan` is the plan that inserts.
 */
export interface IdbUpdatePlan extends ExecutionPlan {
  readonly kind: "update";
  readonly storeName: string;
  readonly key: IDBValidKey;
  readonly patch: Record<string, unknown>;
}

/**
 * Delete one or more records by key or key range.
 *
 * Used for `delete` and `deleteMany`. The driver walks a cursor over
 * `key` (a single key or a range) and yields each deleted row, so callers
 * can echo them back and `execute()` can report an accurate affected-row
 * count — same convention as `add`/`put`/`update`.
 */
export interface IdbDeletePlan extends ExecutionPlan {
  readonly kind: "delete";
  readonly storeName: string;
  readonly key: IDBValidKey | IDBKeyRange;
}

/**
 * Cursor scan with in-place write for each matching row.
 *
 * Used for `updateFirst` (take:1), `updateAll`, `updateAndCount`, `deleteAll`,
 * `deleteAndCount`. Opens a readwrite cursor and applies `write` to each
 * row that passes `filter`:
 *
 * - `"put-merged"`: shallow-merges `patch` onto the row and calls
 *   `cursor.update(merged)`. Yields merged rows.
 * - `"delete"`: captures `cursor.value` then calls `cursor.delete()`.
 *   Yields the deleted rows (so callers can echo them back).
 *
 * With `take`, the cursor stops after the first `take` matches (no
 * `cursor.continue()` call after the limit is reached).
 *
 * `indexName` and `range` narrow the rows the cursor visits; `filter` still
 * applies to each of them.
 */
export interface IdbScanWritePlan extends ExecutionPlan {
  readonly kind: "scan-write";
  readonly storeName: string;
  readonly indexName?: string; // if set, walk this index instead of the primary key order
  readonly range?: IdbKeyRangeDescriptor; // restrict the walk to this key range
  readonly filter?: IdbRowFilter;
  readonly take?: number;
  readonly write: "put-merged" | "delete";
  readonly patch?: Record<string, unknown>;
}

/**
 * Native count via `store.count(range)` / `index.count(range)`.
 *
 * Used by the ORM `.count()` terminal when the whole `where` is captured by a
 * key range (or there is no `where`), so no row needs to be deserialized or
 * filtered in memory. Counts index *entries*, so it must not be used with a
 * `multiEntry` index (one record can occupy several entries).
 *
 * Result: exactly one row, `{ count: number }` — the driver's `Row[]` result
 * contract is unchanged; the caller unwraps `rows[0].count`.
 */
export interface IdbCountPlan extends ExecutionPlan {
  readonly kind: "count";
  readonly storeName: string;
  readonly indexName?: string; // count via this index instead of the store's primary keys
  readonly range?: IdbKeyRangeDescriptor; // omit to count every entry
}

/**
 * Key-only read via `getKey(range)` / `getAllKeys(range, count)` — returns
 * PRIMARY keys without deserializing any row value.
 *
 * Meant for existence checks ("does any row match this key range?") where the
 * caller never reads a field. Because no value is fetched, it can only
 * express criteria that are a key range on the store's primary key or on an
 * index — never an in-memory row filter.
 *
 * - `take: 1` with a `range` → `getKey(range)` (one request, no cursor).
 * - otherwise → `getAllKeys(range, take)`; `take` omitted returns every key.
 *
 * Result rows: one `{ key }` per match (the primary key — an array for a
 * compound key) or `[]` when nothing matches. Same synthetic-row convention as
 * {@link IdbCountPlan}.
 */
export interface IdbKeysPlan extends ExecutionPlan {
  readonly kind: "keys";
  readonly storeName: string;
  readonly indexName?: string; // resolve through this index; returned keys are still primary keys
  readonly range?: IdbKeyRangeDescriptor; // omit to cover the whole store/index
  readonly take?: number; // max keys to return (undefined = all)
}

/**
 * All single-store atomic op types — valid both standalone and inside a batch.
 */
export type IdbAtomicPlan =
  | IdbCursorScanPlan
  | IdbKeyGetPlan
  | IdbGetAllPlan
  | IdbCountPlan
  | IdbKeysPlan
  | IdbAddPlan
  | IdbPutPlan
  | IdbUpdatePlan
  | IdbDeletePlan
  | IdbScanWritePlan;

/**
 * Multi-op atomic batch executed inside a single IDB transaction.
 *
 * Used whenever a Prisma operation must touch multiple stores atomically
 * (e.g. `create` with nested relations, `update` + cascade `delete`).
 *
 * The driver opens ONE readwrite transaction scoped to `storeNames`, runs
 * every op in `ops` sequentially, and collects rows from read ops. Write ops
 * (`put`/`delete`) echo their result inline (see `IdbPutPlan`).
 *
 * `storeNames` MUST include every store referenced by any op in `ops`.
 * IDB requires the full store scope to be declared when opening a transaction.
 */
export interface IdbBatchPlan extends ExecutionPlan {
  readonly kind: "batch";
  readonly storeNames: ReadonlyArray<string>;
  readonly ops: ReadonlyArray<IdbAtomicPlan>;
}

/**
 * The full union of plan shapes the adapter produces and the driver executes.
 */
export type IdbPlanBody = IdbAtomicPlan | IdbBatchPlan;
