/**
 * The bookkeeping for one delete statement's `onDelete` actions: the rows the
 * statement removes, the child patches held back behind those rows' unique
 * index entries, and the order the store writes run in. The actions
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

  get size(): number {
    return this.#rows.length;
  }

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
