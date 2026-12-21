/**
 * The bookkeeping for one delete statement's `onDelete` actions: the rows the
 * statement removes, the child patches held back behind those rows' unique
 * index entries, and the order the store writes run in. The actions
 * themselves run in `mutation-executor.ts`.
 */
import type { IdbRowFilter } from "@prisma-idb/driver-idb/runtime";
import {
  compareDecimalValues,
  decimalIdentityToken,
  fieldValuesEqual,
  fieldValueToken,
  isDecimalString,
  isValidIdbKey,
} from "@prisma-idb/target-idb/runtime";
import { buildCatalog, type CatalogSource, type QueryCatalog } from "./planner/catalog";
import { extractKeyFromRow, getKeyPath, getStoreName, keyToken, type IdbContract } from "./types";

const DECIMAL_CODEC = "idb/decimal@1";
const decimalFieldsByCatalog = new WeakMap<QueryCatalog, ReadonlySet<string>>();

/** The Decimal fields of `modelName`, which match by numeric value rather than by spelling. */
export function decimalFields(contract: IdbContract, modelName: string): ReadonlySet<string> {
  const catalog = buildCatalog(contract, getStoreName(contract, modelName), modelName);
  let fields = decimalFieldsByCatalog.get(catalog);
  if (!fields) {
    fields = new Set(
      Object.entries(catalog.fields)
        .filter(([, field]) => field.codecId === DECIMAL_CODEC)
        .map(([name]) => name)
    );
    decimalFieldsByCatalog.set(catalog, fields);
  }
  return fields;
}

/** Which of `fields` are Decimal fields of `modelName`. */
export function decimalPositions(contract: IdbContract, modelName: string, fields: readonly string[]): boolean[] {
  const decimals = decimalFields(contract, modelName);
  return fields.map((field) => decimals.has(field));
}

/** One spelling per Decimal value, so `"1"` and `"1.00"` give the same token. */
function canonical(value: unknown, decimal: boolean): unknown {
  if (!decimal) return value;
  return Array.isArray(value) ? value.map(decimalIdentityToken) : decimalIdentityToken(value);
}

/** Type-tagged token for a non-null IndexedDB key tuple, or `undefined` if any member is null or not a valid key. */
function tupleToken(values: readonly unknown[], decimals: readonly boolean[]): unknown {
  if (values.some((value) => !isValidIdbKey(value))) return undefined;
  const parts = values.map((value, i) => canonical(value, decimals[i] ?? false));
  return fieldValueToken(parts.length === 1 ? parts[0] : parts);
}

/**
 * `true` if `row`'s `fields` equal `values` pairwise. Decimal positions compare
 * by numeric value, as the store's own filters do.
 */
export function rowMatchesValues(
  row: Record<string, unknown>,
  fields: readonly string[],
  values: readonly unknown[],
  decimals: readonly boolean[]
): boolean {
  return fields.every((field, i) => {
    const value = row[field];
    if (decimals[i] && isDecimalString(value) && isDecimalString(values[i])) {
      return compareDecimalValues(value, values[i]) === 0;
    }
    return fieldValuesEqual(value, values[i]);
  });
}

/** Tokens for the valid IndexedDB keys `index` holds for `row`, one per Decimal value. */
function uniqueIndexTokens(
  row: Record<string, unknown>,
  index: CatalogSource,
  decimals: ReadonlySet<string>
): unknown[] {
  const value = extractKeyFromRow(row, index.keyPath);
  const entries = index.multiEntry && Array.isArray(value) ? value : [value];
  const tokens: unknown[] = [];
  for (const entry of entries) {
    if (!isValidIdbKey(entry)) continue;
    const parts =
      Array.isArray(index.keyPath) && Array.isArray(entry)
        ? entry.map((part, i) => canonical(part, decimals.has(index.fields[i]!)))
        : canonical(entry, decimals.has(index.fields[0]!));
    tokens.push(fieldValueToken(parts));
  }
  return tokens;
}

/** Unique secondary indexes on `modelName`'s store that include at least one field in `patch`. */
export function touchedUniqueSecondaryIndexes(
  contract: IdbContract,
  modelName: string,
  patch: Record<string, unknown>
): CatalogSource[] {
  return buildCatalog(contract, getStoreName(contract, modelName), modelName).indexes.filter(
    (index) => index.unique && index.indexName !== undefined && index.fields.some((field) => field in patch)
  );
}

interface DeletedRow {
  readonly storeName: string;
  readonly key: IDBValidKey;
  /** The row as the store holds it until the statement deletes it. */
  readonly row: Record<string, unknown>;
  readonly children: number[];
}

/**
 * The rows one delete statement removes. A row stays in its store until the
 * statement ends, so every read and check during the statement leaves these
 * rows out.
 */
export class DeletedRows {
  readonly #byStore = new Map<string, Map<string, number>>();
  readonly #indicesByStore = new Map<string, number[]>();
  readonly #uniqueByStore = new Map<string, Map<string, { indexed: number; byValue: Map<unknown, number[]> }>>();
  readonly #rows: DeletedRow[] = [];

  get size(): number {
    return this.#rows.length;
  }

  /**
   * Marks a row as deleted. `row` must be the row as the store holds it, since
   * its unique-index entries stay taken until the delete runs. Returns the
   * row's index, and whether it was new.
   */
  add(
    storeName: string,
    key: IDBValidKey,
    row: Record<string, unknown>
  ): { readonly index: number; readonly added: boolean } {
    let keys = this.#byStore.get(storeName);
    if (!keys) {
      keys = new Map();
      this.#byStore.set(storeName, keys);
    }
    const token = keyToken(key);
    const existing = keys.get(token);
    if (existing !== undefined) return { index: existing, added: false };
    const index = this.#rows.length;
    keys.set(token, index);
    let storeIndices = this.#indicesByStore.get(storeName);
    if (!storeIndices) {
      storeIndices = [];
      this.#indicesByStore.set(storeName, storeIndices);
    }
    storeIndices.push(index);
    this.#rows.push({ storeName, key, row, children: [] });
    return { index, added: true };
  }

  entryAt(index: number): Readonly<Omit<DeletedRow, "children">> & { readonly children: readonly number[] } {
    return this.#rows[index]!;
  }

  /** Records that `childIndex` references `parentIndex`, so it is deleted first. */
  link(parentIndex: number, childIndex: number): void {
    if (parentIndex !== childIndex) this.#rows[parentIndex]!.children.push(childIndex);
  }

  has(storeName: string, key: IDBValidKey): boolean {
    return this.indexOf(storeName, key) !== undefined;
  }

  /** `true` if any row of the store is deleted. */
  hasAny(storeName: string): boolean {
    return this.#byStore.has(storeName);
  }

  /** The index of a deleted row, or `undefined` if the row is not deleted. */
  indexOf(storeName: string, key: IDBValidKey): number | undefined {
    return this.#byStore.get(storeName)?.get(keyToken(key));
  }

  /**
   * Returns the deleted rows in `storeName` that hold an entry `row` would
   * take in one of `indexes`. Indexes each store's deleted rows lazily, once.
   */
  uniqueConflicts(
    storeName: string,
    indexes: readonly CatalogSource[],
    row: Record<string, unknown>,
    decimals: ReadonlySet<string>
  ): number[] {
    const storeIndices = this.#indicesByStore.get(storeName);
    if (!storeIndices || indexes.length === 0) return [];
    let perIndex = this.#uniqueByStore.get(storeName);
    if (!perIndex) {
      perIndex = new Map();
      this.#uniqueByStore.set(storeName, perIndex);
    }
    const conflicts = new Set<number>();
    for (const index of indexes) {
      const indexName = index.indexName;
      if (indexName === undefined) continue;
      let state = perIndex.get(indexName);
      if (!state) {
        state = { indexed: 0, byValue: new Map() };
        perIndex.set(indexName, state);
      }
      for (; state.indexed < storeIndices.length; state.indexed++) {
        const rowIndex = storeIndices[state.indexed]!;
        for (const token of uniqueIndexTokens(this.#rows[rowIndex]!.row, index, decimals)) {
          const holders = state.byValue.get(token);
          if (holders) holders.push(rowIndex);
          else state.byValue.set(token, [rowIndex]);
        }
      }
      for (const token of uniqueIndexTokens(row, index, decimals)) {
        for (const rowIndex of state.byValue.get(token) ?? []) conflicts.add(rowIndex);
      }
    }
    return [...conflicts];
  }

  /**
   * A row filter that leaves out `modelName`'s deleted rows, or `undefined`
   * when none of them is deleted, so a check can keep reading keys only.
   */
  filterFor(contract: IdbContract, modelName: string): IdbRowFilter | undefined {
    const storeName = getStoreName(contract, modelName);
    if (!this.#byStore.has(storeName)) return undefined;
    const keyPath = getKeyPath(contract, modelName);
    return (row) => !this.has(storeName, extractKeyFromRow(row, keyPath));
  }

  /**
   * The rows with each row after the rows that reference it, so children come
   * before their parents. Rows in a cycle come in the order the walk meets
   * them. `skip` leaves out the rows added first.
   */
  childrenFirst(skip = 0): Array<{ readonly storeName: string; readonly key: IDBValidKey }> {
    const order: number[] = [];
    const visited = new Set<number>();
    for (let start = 0; start < this.#rows.length; start++) {
      if (visited.has(start)) continue;
      visited.add(start);
      // An explicit stack, so a deep cascade chain can't overflow the call stack.
      const stack: Array<{ index: number; next: number }> = [{ index: start, next: 0 }];
      while (stack.length > 0) {
        const frame = stack[stack.length - 1]!;
        const children = this.#rows[frame.index]!.children;
        if (frame.next < children.length) {
          const child = children[frame.next++]!;
          if (!visited.has(child)) {
            visited.add(child);
            stack.push({ index: child, next: 0 });
          }
          continue;
        }
        stack.pop();
        order.push(frame.index);
      }
    }
    return order.filter((index) => index >= skip).map((index) => this.#rows[index]!);
  }
}

/**
 * A child patch held back until the deleted rows holding its unique-index
 * entries are removed from IndexedDB.
 */
export interface PendingPatch {
  readonly storeName: string;
  readonly key: IDBValidKey;
  readonly patch: Record<string, unknown>;
  /** Deleted rows holding a unique-index entry this patch takes. */
  readonly afterDeleted: readonly number[];
  /** Earlier deferred patches that release a unique-index entry this patch takes. */
  readonly afterPatches: readonly number[];
  /** Deleted row whose action queued this patch. The patch runs first unless that creates a cycle. */
  readonly beforeDeleted: number;
  /** The earlier deferred patch for the same row, if any. */
  readonly afterPatch: number | undefined;
}

interface PendingRowState {
  readonly order: number;
  /** The row as the store holds it, before any deferred patch. */
  readonly stored: Record<string, unknown>;
  patchIndex: number;
  /** The row with every deferred patch applied. */
  row: Record<string, unknown>;
}

interface PendingTargetIndex {
  readonly fields: readonly string[];
  readonly decimals: readonly boolean[];
  indexed: number;
  readonly byValue: Map<unknown, Set<unknown>>;
}

function addTargetEntry(byValue: Map<unknown, Set<unknown>>, bucketKey: unknown, rowToken: unknown): void {
  if (bucketKey === undefined) return;
  let bucket = byValue.get(bucketKey);
  if (!bucket) {
    bucket = new Set();
    byValue.set(bucketKey, bucket);
  }
  bucket.add(rowToken);
}

function removeTargetEntry(byValue: Map<unknown, Set<unknown>>, bucketKey: unknown, rowToken: unknown): void {
  if (bucketKey === undefined) return;
  const bucket = byValue.get(bucketKey);
  if (!bucket) return;
  bucket.delete(rowToken);
  if (bucket.size === 0) byValue.delete(bucketKey);
}

/**
 * Tracks deferred child patches and exposes the patched rows to the reads and
 * checks that run later in the same delete statement.
 */
export class PendingPatches {
  readonly items: PendingPatch[] = [];
  readonly #byStore = new Map<string, Map<unknown, PendingRowState>>();
  readonly #rowTokensByStore = new Map<string, unknown[]>();
  readonly #byTarget = new Map<string, Map<string, PendingTargetIndex>>();
  readonly #storedUnique = new Map<string, Map<string, { indexed: number; byValue: Map<unknown, unknown[]> }>>();

  hasAny(storeName: string): boolean {
    return this.#byStore.has(storeName);
  }

  latest(storeName: string, rowToken: unknown): Readonly<PendingRowState> | undefined {
    return this.#byStore.get(storeName)?.get(rowToken);
  }

  /** The row with its deferred patches applied, or `undefined` if it has none. */
  effectiveRow(storeName: string, key: IDBValidKey): Record<string, unknown> | undefined {
    return this.#byStore.get(storeName)?.get(fieldValueToken(key))?.row;
  }

  /** The row as the store holds it, or `undefined` if it has no deferred patch. */
  storedRow(storeName: string, key: IDBValidKey): Record<string, unknown> | undefined {
    return this.#byStore.get(storeName)?.get(fieldValueToken(key))?.stored;
  }

  record(
    storeName: string,
    key: IDBValidKey,
    rowToken: unknown,
    stored: Record<string, unknown>,
    merged: Record<string, unknown>,
    patch: Record<string, unknown>,
    afterDeleted: readonly number[],
    afterPatches: readonly number[],
    beforeDeleted: number
  ): void {
    let storePending = this.#byStore.get(storeName);
    let rowTokens = this.#rowTokensByStore.get(storeName);
    if (!storePending || !rowTokens) {
      storePending = new Map();
      rowTokens = [];
      this.#byStore.set(storeName, storePending);
      this.#rowTokensByStore.set(storeName, rowTokens);
    }
    const previous = storePending.get(rowToken);
    const patchIndex = this.items.length;
    this.items.push({
      storeName,
      key,
      patch,
      afterDeleted,
      afterPatches,
      beforeDeleted,
      afterPatch: previous?.patchIndex,
    });
    if (previous === undefined) {
      storePending.set(rowToken, { order: rowTokens.length, stored, patchIndex, row: merged });
      rowTokens.push(rowToken);
      return;
    }
    const oldRow = previous.row;
    previous.patchIndex = patchIndex;
    previous.row = merged;
    const perTarget = this.#byTarget.get(storeName);
    if (!perTarget) return;
    for (const state of perTarget.values()) {
      // Rows not yet indexed read the latest `merged` row when `indexed` catches up.
      if (previous.order >= state.indexed) continue;
      const oldToken = tupleToken(
        state.fields.map((field) => oldRow[field]),
        state.decimals
      );
      const newToken = tupleToken(
        state.fields.map((field) => merged[field]),
        state.decimals
      );
      removeTargetEntry(state.byValue, oldToken, rowToken);
      addTargetEntry(state.byValue, newToken, rowToken);
    }
  }

  /**
   * Returns the latest deferred patch of each other row in `storeName` that
   * still holds, in the store, an entry `row` would take in one of `indexes`,
   * but no longer holds it once its patches run. A row whose patches keep the
   * entry is left out, so the write still fails as a real conflict.
   */
  releases(
    storeName: string,
    indexes: readonly CatalogSource[],
    row: Record<string, unknown>,
    rowToken: unknown,
    decimals: ReadonlySet<string>
  ): number[] {
    const rowTokens = this.#rowTokensByStore.get(storeName);
    if (!rowTokens || indexes.length === 0) return [];
    const storePending = this.#byStore.get(storeName)!;
    let perIndex = this.#storedUnique.get(storeName);
    if (!perIndex) {
      perIndex = new Map();
      this.#storedUnique.set(storeName, perIndex);
    }
    const releases = new Set<number>();
    for (const index of indexes) {
      const indexName = index.indexName;
      if (indexName === undefined) continue;
      let state = perIndex.get(indexName);
      if (!state) {
        state = { indexed: 0, byValue: new Map() };
        perIndex.set(indexName, state);
      }
      // A row's stored values never change, so each row is indexed once.
      for (; state.indexed < rowTokens.length; state.indexed++) {
        const holder = rowTokens[state.indexed]!;
        for (const token of uniqueIndexTokens(storePending.get(holder)!.stored, index, decimals)) {
          const holders = state.byValue.get(token);
          if (holders) holders.push(holder);
          else state.byValue.set(token, [holder]);
        }
      }
      for (const token of uniqueIndexTokens(row, index, decimals)) {
        for (const holder of state.byValue.get(token) ?? []) {
          if (holder === rowToken) continue;
          const pending = storePending.get(holder)!;
          if (uniqueIndexTokens(pending.row, index, decimals).includes(token)) continue;
          releases.add(pending.patchIndex);
        }
      }
    }
    return [...releases];
  }

  /** Patched rows in `storeName` whose `fields` now match `values`. */
  matching(
    storeName: string,
    fields: readonly string[],
    values: readonly unknown[],
    decimals: readonly boolean[]
  ): Record<string, unknown>[] {
    const targetKey = tupleToken(values, decimals);
    if (targetKey === undefined) return [];
    const rowTokens = this.#rowTokensByStore.get(storeName);
    if (!rowTokens) return [];
    const storePending = this.#byStore.get(storeName)!;
    let perTarget = this.#byTarget.get(storeName);
    if (!perTarget) {
      perTarget = new Map();
      this.#byTarget.set(storeName, perTarget);
    }
    const fieldsKey = JSON.stringify(fields);
    let state = perTarget.get(fieldsKey);
    if (!state) {
      state = { fields, decimals, indexed: 0, byValue: new Map() };
      perTarget.set(fieldsKey, state);
    }
    for (; state.indexed < rowTokens.length; state.indexed++) {
      const token = rowTokens[state.indexed]!;
      const entry = storePending.get(token)!;
      addTargetEntry(
        state.byValue,
        tupleToken(
          fields.map((field) => entry.row[field]),
          decimals
        ),
        token
      );
    }
    const bucket = state.byValue.get(targetKey);
    if (!bucket) return [];
    return [...bucket].map((token) => storePending.get(token)!.row);
  }
}

/**
 * A store's rows, looked up by their entries in unique indexes. It serves
 * indexes that IndexedDB can't search by value, such as ones with a Decimal
 * field, which match by number rather than by spelling. Each store is read at
 * most once per statement, and patches written during the statement keep it
 * current.
 */
export class StoredUniqueEntries {
  readonly #rows = new Map<string, Map<unknown, Record<string, unknown>>>();
  readonly #byIndex = new Map<string, Map<string, Map<unknown, Set<unknown>>>>();
  readonly #indexes = new Map<string, Map<string, { index: CatalogSource; decimals: ReadonlySet<string> }>>();
  readonly #keyPaths = new Map<string, Parameters<typeof extractKeyFromRow>[1]>();

  loaded(storeName: string): boolean {
    return this.#rows.has(storeName);
  }

  /** Records every row of `storeName`, as read once from the store. */
  load(
    storeName: string,
    keyPath: Parameters<typeof extractKeyFromRow>[1],
    rows: readonly Record<string, unknown>[]
  ): void {
    const byToken = new Map<unknown, Record<string, unknown>>();
    for (const row of rows) byToken.set(fieldValueToken(extractKeyFromRow(row, keyPath)), row);
    this.#rows.set(storeName, byToken);
    this.#keyPaths.set(storeName, keyPath);
  }

  /** Stored rows of a loaded store that hold one of `row`'s entries in `index`. */
  holders(
    storeName: string,
    index: CatalogSource,
    decimals: ReadonlySet<string>,
    row: Record<string, unknown>
  ): Record<string, unknown>[] {
    const rows = this.#rows.get(storeName)!;
    const byToken = this.#indexFor(storeName, index, decimals);
    const found = new Set<unknown>();
    for (const token of uniqueIndexTokens(row, index, decimals)) {
      for (const rowToken of byToken.get(token) ?? []) found.add(rowToken);
    }
    return [...found].map((rowToken) => rows.get(rowToken)!);
  }

  /** Applies a patch written to the store during the statement. */
  noteWrite(storeName: string, key: IDBValidKey, patch: Record<string, unknown>): void {
    const rows = this.#rows.get(storeName);
    if (!rows) return;
    const rowToken = fieldValueToken(key);
    const before = rows.get(rowToken);
    if (!before) return;
    const after = { ...before, ...patch };
    rows.set(rowToken, after);
    for (const [indexName, byToken] of this.#byIndex.get(storeName) ?? []) {
      const { index, decimals } = this.#indexes.get(storeName)!.get(indexName)!;
      for (const token of uniqueIndexTokens(before, index, decimals)) byToken.get(token)?.delete(rowToken);
      for (const token of uniqueIndexTokens(after, index, decimals)) addToken(byToken, token, rowToken);
    }
  }

  #indexFor(storeName: string, index: CatalogSource, decimals: ReadonlySet<string>): Map<unknown, Set<unknown>> {
    const indexName = index.indexName!;
    let perStore = this.#byIndex.get(storeName);
    if (!perStore) {
      perStore = new Map();
      this.#byIndex.set(storeName, perStore);
      this.#indexes.set(storeName, new Map());
    }
    let byToken = perStore.get(indexName);
    if (!byToken) {
      byToken = new Map();
      for (const [rowToken, row] of this.#rows.get(storeName)!) {
        for (const token of uniqueIndexTokens(row, index, decimals)) addToken(byToken, token, rowToken);
      }
      perStore.set(indexName, byToken);
      this.#indexes.get(storeName)!.set(indexName, { index, decimals });
    }
    return byToken;
  }
}

function addToken(byToken: Map<unknown, Set<unknown>>, token: unknown, rowToken: unknown): void {
  let holders = byToken.get(token);
  if (!holders) {
    holders = new Set();
    byToken.set(token, holders);
  }
  holders.add(rowToken);
}

export interface DeletePlan {
  readonly deleted: DeletedRows;
  readonly pendingPatches: readonly PendingPatch[];
}

/** A store write that ends a delete statement. */
export type DeleteStep =
  | { readonly kind: "delete"; readonly storeName: string; readonly key: IDBValidKey }
  | {
      readonly kind: "update";
      readonly storeName: string;
      readonly key: IDBValidKey;
      readonly patch: Record<string, unknown>;
    };

/** A binary min-heap of node numbers, so lower-numbered ready nodes run first. */
class MinHeap {
  readonly #items: number[] = [];

  get size(): number {
    return this.#items.length;
  }

  push(value: number): void {
    const items = this.#items;
    items.push(value);
    let i = items.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (items[parent]! <= value) break;
      items[i] = items[parent]!;
      i = parent;
    }
    items[i] = value;
  }

  pop(): number | undefined {
    const items = this.#items;
    if (items.length === 0) return undefined;
    const top = items[0]!;
    const last = items.pop()!;
    if (items.length > 0) {
      let i = 0;
      for (;;) {
        const left = 2 * i + 1;
        if (left >= items.length) break;
        const right = left + 1;
        const child = right < items.length && items[right]! < items[left]! ? right : left;
        if (items[child]! >= last) break;
        items[i] = items[child]!;
        i = child;
      }
      items[i] = last;
    }
    return top;
  }
}

/**
 * Orders the store writes that end a delete statement: the deletes of the
 * rows it removed, children first, and the deferred child patches, once the
 * deleted rows holding their unique-index entries are gone.
 *
 * `skip` leaves out the deletes of the rows the statement started with, for
 * callers that delete those rows themselves. A skipped row is still deleted
 * here when a deferred patch needs a unique-index entry it holds.
 *
 * The ordering rules:
 *
 * - **Required.** A child is deleted before the row it references. A deleted
 *   row holding a unique-index entry is deleted before the patch that takes
 *   it. Patches to one row keep their queue order.
 * - **Preferred.** A child patch runs before the delete of the row whose
 *   action queued it, so the sync server can still walk the child's
 *   ownership through that row.
 * - **Ties.** Deletes run in the order the statement marked them, then
 *   patches in queue order, as Postgres would write them.
 * - **Cycles.** Rows that reference each other in a cycle are deleted in the
 *   order the cycle is found.
 */
export function orderDeleteSteps(plan: DeletePlan, skip = 0): DeleteStep[] {
  const { deleted, pendingPatches } = plan;
  if (pendingPatches.length === 0) {
    return deleted.childrenFirst(skip).map(({ storeName, key }) => ({ kind: "delete", storeName, key }));
  }

  const deletedCount = deleted.size;
  const nodeCount = deletedCount + pendingPatches.length;
  const active = pendingPatches.map((patch) => {
    const deletedIndex = deleted.indexOf(patch.storeName, patch.key);
    if (deletedIndex !== undefined) {
      // The patched row is deleted too, so its patch is dropped. The row still
      // goes before the row whose action queued the patch.
      deleted.link(patch.beforeDeleted, deletedIndex);
      return false;
    }
    return true;
  });
  // The node that frees an entry a later patch takes: the holder's patch, or
  // the holder's delete when the statement deletes the holder too.
  const releaseNode = (patchIndex: number): number => {
    if (active[patchIndex]) return deletedCount + patchIndex;
    const { storeName, key } = pendingPatches[patchIndex]!;
    return deleted.indexOf(storeName, key)!;
  };

  const hardOut: number[][] = Array.from({ length: nodeCount }, () => []);
  const hardPreds: number[][] = Array.from({ length: nodeCount }, () => []);
  const softOut: number[][] = Array.from({ length: nodeCount }, () => []);
  const hardIn = new Array<number>(nodeCount).fill(0);
  const softIn = new Array<number>(nodeCount).fill(0);
  const addHard = (from: number, to: number) => {
    hardOut[from]!.push(to);
    hardPreds[to]!.push(from);
    hardIn[to]!++;
  };

  for (let parent = 0; parent < deletedCount; parent++) {
    for (const child of deleted.entryAt(parent).children) addHard(child, parent);
  }
  for (let pi = 0; pi < pendingPatches.length; pi++) {
    if (!active[pi]) continue;
    const patch = pendingPatches[pi]!;
    const pNode = deletedCount + pi;
    for (const holder of patch.afterDeleted) addHard(holder, pNode);
    for (const release of patch.afterPatches) addHard(releaseNode(release), pNode);
    if (patch.afterPatch !== undefined) addHard(deletedCount + patch.afterPatch, pNode);
    softOut[pNode]!.push(patch.beforeDeleted);
    softIn[patch.beforeDeleted]!++;
  }

  // A skipped row, and the rows that reference it, are deleted here only when
  // an active patch needs a unique-index entry the row holds.
  const mustDelete = new Array<boolean>(deletedCount).fill(false);
  for (let i = skip; i < deletedCount; i++) mustDelete[i] = true;
  if (skip > 0) {
    const stack: number[] = [];
    for (let pi = 0; pi < pendingPatches.length; pi++) {
      if (!active[pi]) continue;
      const patch = pendingPatches[pi]!;
      const holders = [
        ...patch.afterDeleted,
        ...patch.afterPatches.map(releaseNode).filter((node) => node < deletedCount),
      ];
      for (const holder of holders) {
        if (!mustDelete[holder]) {
          mustDelete[holder] = true;
          stack.push(holder);
        }
      }
    }
    while (stack.length > 0) {
      const current = stack.pop()!;
      for (const child of deleted.entryAt(current).children) {
        if (!mustDelete[child]) {
          mustDelete[child] = true;
          stack.push(child);
        }
      }
    }
  }

  const emitted = new Array<boolean>(nodeCount).fill(false);
  // `ready` holds nodes with every edge met; `hardReady` those whose preferred edges are still open.
  const ready = new MinHeap();
  const hardReady = new MinHeap();
  let remaining = deletedCount;
  for (let pi = 0; pi < pendingPatches.length; pi++) {
    if (active[pi]) remaining++;
    else emitted[deletedCount + pi] = true;
  }
  for (let node = 0; node < nodeCount; node++) {
    if (emitted[node] || hardIn[node] !== 0) continue;
    if (softIn[node] === 0) ready.push(node);
    else hardReady.push(node);
  }

  // Built on the first cycle, since most statements have none.
  let components: CycleComponents | undefined;
  /** Picks a node to run although it still waits, to break a cycle. */
  const breakCycle = (): number => {
    components ??= new CycleComponents(hardOut, hardPreds);
    return components.nextToBreak(emitted);
  };

  const steps: DeleteStep[] = [];
  while (remaining > 0) {
    // With nothing ready, every node left waits on another, so the deleted rows contain a cycle.
    const next = popUnemitted(ready, emitted) ?? popUnemitted(hardReady, emitted) ?? breakCycle();

    emitted[next] = true;
    remaining--;
    if (next < deletedCount) {
      if (mustDelete[next]) {
        const { storeName, key } = deleted.entryAt(next);
        steps.push({ kind: "delete", storeName, key });
      }
    } else {
      const { storeName, key, patch } = pendingPatches[next - deletedCount]!;
      steps.push({ kind: "update", storeName, key, patch });
    }

    for (const target of hardOut[next]!) {
      if (emitted[target]) continue;
      hardIn[target]!--;
      if (hardIn[target] === 0) {
        if (softIn[target] === 0) ready.push(target);
        else hardReady.push(target);
      }
    }
    for (const target of softOut[next]!) {
      if (emitted[target]) continue;
      softIn[target]!--;
      if (hardIn[target] === 0 && softIn[target] === 0) ready.push(target);
    }
  }
  return steps;
}

/**
 * The strongly connected components of the required-order graph: groups of
 * nodes that wait on each other through a cycle. The components are kept with
 * each one after the components it waits on.
 */
class CycleComponents {
  readonly #preds: readonly (readonly number[])[];
  readonly #componentOf: number[];
  /** Components with each one after the components it waits on, members in ascending order. */
  readonly #ordered: number[][];
  /** Per component, the first member that may not have run yet. */
  readonly #memberCursor: number[];
  /** Per component, the order its nodes are forced in once it is stuck, and the next position. */
  readonly #breakOrder = new Map<number, { readonly order: number[]; next: number }>();
  #cursor = 0;

  constructor(out: readonly (readonly number[])[], preds: readonly (readonly number[])[]) {
    this.#preds = preds;
    const n = out.length;
    const index = new Array<number>(n).fill(-1);
    const low = new Array<number>(n).fill(0);
    const onStack = new Array<boolean>(n).fill(false);
    const stack: number[] = [];
    const found: number[][] = [];
    let counter = 0;
    for (let root = 0; root < n; root++) {
      if (index[root] !== -1) continue;
      index[root] = low[root] = counter++;
      stack.push(root);
      onStack[root] = true;
      // An explicit stack, so a long chain can't overflow the call stack.
      const work: Array<{ node: number; next: number }> = [{ node: root, next: 0 }];
      while (work.length > 0) {
        const frame = work[work.length - 1]!;
        const edges = out[frame.node]!;
        if (frame.next < edges.length) {
          const to = edges[frame.next++]!;
          if (index[to] === -1) {
            index[to] = low[to] = counter++;
            stack.push(to);
            onStack[to] = true;
            work.push({ node: to, next: 0 });
          } else if (onStack[to]) {
            low[frame.node] = Math.min(low[frame.node]!, index[to]!);
          }
          continue;
        }
        work.pop();
        if (work.length > 0) {
          const parent = work[work.length - 1]!.node;
          low[parent] = Math.min(low[parent]!, low[frame.node]!);
        }
        if (low[frame.node] === index[frame.node]) {
          const members: number[] = [];
          let member: number;
          do {
            member = stack.pop()!;
            onStack[member] = false;
            members.push(member);
          } while (member !== frame.node);
          found.push(members.sort((a, b) => a - b));
        }
      }
    }
    // Tarjan finds a component only after every component reachable from it, so reverse the list.
    this.#ordered = found.reverse();
    this.#memberCursor = new Array<number>(this.#ordered.length).fill(0);
    this.#componentOf = new Array<number>(n).fill(-1);
    this.#ordered.forEach((members, component) => {
      for (const member of members) this.#componentOf[member] = component;
    });
  }

  /**
   * The next node to force when every node left waits. It comes from the
   * earliest component with a node left; every component before it has run,
   * so its nodes wait only on each other. Within the component, nodes are
   * forced in one depth-first order that puts each node after the nodes it
   * waits on, except where a cycle closes. Cursors only move forward, so all
   * calls together take time linear in the graph.
   */
  nextToBreak(emitted: readonly boolean[]): number {
    for (;;) {
      const members = this.#ordered[this.#cursor]!;
      let i = this.#memberCursor[this.#cursor]!;
      while (i < members.length && emitted[members[i]!]) i++;
      this.#memberCursor[this.#cursor] = i;
      if (i < members.length) break;
      this.#cursor++;
    }
    const component = this.#cursor;
    let state = this.#breakOrder.get(component);
    if (!state) {
      state = { order: this.#waitOrder(component, emitted), next: 0 };
      this.#breakOrder.set(component, state);
    }
    while (emitted[state.order[state.next]!]) state.next++;
    return state.order[state.next]!;
  }

  /** The component's nodes left to run, each after the nodes it waits on unless a cycle closes. */
  #waitOrder(component: number, emitted: readonly boolean[]): number[] {
    const order: number[] = [];
    const visited = new Set<number>();
    for (const start of this.#ordered[component]!) {
      if (emitted[start] || visited.has(start)) continue;
      visited.add(start);
      const stack: Array<{ node: number; next: number }> = [{ node: start, next: 0 }];
      while (stack.length > 0) {
        const frame = stack[stack.length - 1]!;
        const preds = this.#preds[frame.node]!;
        if (frame.next < preds.length) {
          const pred = preds[frame.next++]!;
          if (!emitted[pred] && !visited.has(pred) && this.#componentOf[pred] === component) {
            visited.add(pred);
            stack.push({ node: pred, next: 0 });
          }
          continue;
        }
        stack.pop();
        order.push(frame.node);
      }
    }
    return order;
  }
}

function popUnemitted(heap: MinHeap, emitted: readonly boolean[]): number | undefined {
  while (heap.size > 0) {
    const node = heap.pop()!;
    if (!emitted[node]) return node;
  }
  return undefined;
}
