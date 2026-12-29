/**
 * The bookkeeping for one delete statement's `onDelete` actions: the rows the
 * statement removes and the order the store deletes run in. The actions
 * themselves run in `mutation-executor.ts`.
 */
import type { IdbRowFilter } from "@prisma-idb/driver-idb/runtime";
import { decimalIdentityToken } from "@prisma-idb/target-idb/runtime";
import type { CatalogSource, QueryCatalog } from "./planner/catalog";
import { extractKeyFromRow, getKeyPath, getStoreName, isValidIdbKey, keyToken, type IdbContract } from "./types";

interface DeletedRow {
  readonly modelName: string;
  readonly storeName: string;
  readonly key: IDBValidKey;
  /** The row as its store holds it until the statement deletes it. */
  readonly row: Record<string, unknown>;
  readonly children: number[];
  /** Whether the row's own actions have run, so every child of it that the statement deletes is linked. */
  processed: boolean;
  /** Whether the row already left its store before the statement's end. */
  removed: boolean;
}

/**
 * The entries a row holds in `index`: none when a key member is null or
 * absent, several for a `multiEntry` list. Decimal fields use one spelling
 * per number, since their uniqueness is numeric: `"1"` and `"1.00"` collide.
 */
export function indexEntryTokens(row: Record<string, unknown>, index: CatalogSource, catalog: QueryCatalog): string[] {
  const decimals = index.fields.filter((field) => catalog.fields[field]?.codecId === "idb/decimal@1");
  if (decimals.length > 0) {
    row = { ...row };
    for (const field of decimals) {
      const value = row[field];
      row[field] = Array.isArray(value) ? value.map(decimalIdentityToken) : decimalIdentityToken(value);
    }
  }
  const value = extractKeyFromRow(row, index.keyPath);
  const entries = index.multiEntry && Array.isArray(value) ? value : [value];
  return entries.filter((entry) => isValidIdbKey(entry)).map((entry) => keyToken(entry as IDBValidKey));
}

/**
 * The rows one delete statement removes. A row stays in its store until the
 * statement ends, so every read and check during the statement leaves these
 * rows out.
 */
export class DeletedRows {
  readonly #byStore = new Map<string, Map<string, number>>();
  readonly #rows: DeletedRow[] = [];
  /** Per store and unique index, the rows indexed so far by entry. */
  readonly #byEntry = new Map<string, { indexed: number; readonly holders: Map<string, number[]> }>();
  readonly #indicesByStore = new Map<string, number[]>();

  /**
   * Marks a row as deleted. `row` is the row as its store holds it. Returns
   * its index, and whether it was new.
   */
  add(
    modelName: string,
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
    this.#rows.push({ modelName, storeName, key, row, children: [], processed: false, removed: false });
    let indices = this.#indicesByStore.get(storeName);
    if (!indices) {
      indices = [];
      this.#indicesByStore.set(storeName, indices);
    }
    indices.push(index);
    return { index, added: true };
  }

  /** Records that the row's own actions have run. */
  markProcessed(index: number): void {
    this.#rows[index]!.processed = true;
  }

  /** The row at `index`, as {@link add} recorded it. */
  rowAt(index: number): {
    readonly modelName: string;
    readonly storeName: string;
    readonly key: IDBValidKey;
    readonly row: Record<string, unknown>;
  } {
    return this.#rows[index]!;
  }

  /**
   * The deleted rows still in `storeName` that hold the entry `token` in the
   * unique `index`. Each store's rows are indexed once, as they are added.
   */
  holdersOf(storeName: string, index: CatalogSource, catalog: QueryCatalog, token: string): number[] {
    const indices = this.#indicesByStore.get(storeName);
    if (!indices) return [];
    const stateKey = `${storeName}\u0000${index.indexName}`;
    let state = this.#byEntry.get(stateKey);
    if (!state) {
      state = { indexed: 0, holders: new Map() };
      this.#byEntry.set(stateKey, state);
    }
    for (; state.indexed < indices.length; state.indexed++) {
      const rowIndex = indices[state.indexed]!;
      for (const entry of indexEntryTokens(this.#rows[rowIndex]!.row, index, catalog)) {
        const holders = state.holders.get(entry);
        if (holders) holders.push(rowIndex);
        else state.holders.set(entry, [rowIndex]);
      }
    }
    return (state.holders.get(token) ?? []).filter((rowIndex) => !this.#rows[rowIndex]!.removed);
  }

  /**
   * The rows to remove so the row at `index` can leave its store now: the row
   * and every row the statement deletes that references it, directly or
   * through others, children first. `unfinished` lists the rows among them
   * whose own actions haven't run, so more rows that reference them may
   * still be found.
   */
  subtree(index: number): { readonly order: number[]; readonly unfinished: number[] } {
    const order: number[] = [];
    const unfinished: number[] = [];
    const visited = new Set<number>([index]);
    const stack: Array<{ index: number; next: number }> = [{ index, next: 0 }];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      const entry = this.#rows[frame.index]!;
      if (frame.next === 0 && !entry.processed) unfinished.push(frame.index);
      if (frame.next < entry.children.length) {
        const child = entry.children[frame.next++]!;
        if (!visited.has(child) && !this.#rows[child]!.removed) {
          visited.add(child);
          stack.push({ index: child, next: 0 });
        }
        continue;
      }
      stack.pop();
      order.push(frame.index);
    }
    return { order, unfinished };
  }

  /** Records that the row at `index` left its store before the statement's end. */
  markRemoved(index: number): void {
    this.#rows[index]!.removed = true;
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
   * them. Rows that already left their stores are left out.
   */
  childrenFirst(): Array<{ readonly storeName: string; readonly key: IDBValidKey }> {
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
    return order.filter((index) => !this.#rows[index]!.removed).map((index) => this.#rows[index]!);
  }
}
