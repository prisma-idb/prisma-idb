/**
 * The bookkeeping for one delete statement's `onDelete` actions: the rows the
 * statement removes and the order the store deletes run in. The actions
 * themselves run in `mutation-executor.ts`.
 */
import type { IdbRowFilter } from "@prisma-idb/driver-idb/runtime";
import { extractKeyFromRow, getKeyPath, getStoreName, keyToken, type IdbContract } from "./types";

interface DeletedRow {
  readonly storeName: string;
  readonly key: IDBValidKey;
  readonly children: number[];
}

/**
 * The rows one delete statement removes. A row stays in its store until the
 * statement ends, so every read and check during the statement leaves these
 * rows out.
 */
export class DeletedRows {
  readonly #byStore = new Map<string, Map<string, number>>();
  readonly #rows: DeletedRow[] = [];

  /** Marks a row as deleted. Returns its index, and whether it was new. */
  add(storeName: string, key: IDBValidKey): { readonly index: number; readonly added: boolean } {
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
    this.#rows.push({ storeName, key, children: [] });
    return { index, added: true };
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
