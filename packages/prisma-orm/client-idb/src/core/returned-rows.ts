/**
 * Loads the relations a write returns, in the write's own transaction.
 *
 * A write with `include()` must read the relations from the state it left behind (or, for a delete, from
 * the state just before it). Another connection could change that state if the read opened a second
 * transaction, and a failed read could no longer undo the write.
 */
import type { PlanMeta } from "@prisma/orm-framework/contract/types";
import type { IdbQueryPlan } from "@prisma-idb/adapter-idb/runtime";
import type { IdbTransactionScope } from "@prisma-idb/driver-idb/runtime";
import { AsyncIterableResult } from "@prisma/orm-framework/components/runtime";
import type { IdbQueryExecutorWithTransaction } from "./mutation-scope";
import { OpenTransaction } from "./open-transaction";

/**
 * An executor that keeps the transaction its first operation opens, and opens it over `extraStores` too.
 * Later operations join that transaction. It commits when the owner calls `commit()`, not when an
 * operation finishes.
 */
export class HeldTransactionExecutor implements IdbQueryExecutorWithTransaction {
  readonly #inner: IdbQueryExecutorWithTransaction;
  readonly #extraStores: readonly string[];
  readonly #meta: PlanMeta;
  #scope: IdbTransactionScope | undefined;
  #open: OpenTransaction | undefined;

  constructor(inner: IdbQueryExecutorWithTransaction, extraStores: readonly string[], meta: PlanMeta) {
    this.#inner = inner;
    this.#extraStores = extraStores;
    this.#meta = meta;
  }

  async transaction(storeNames: readonly string[]): Promise<OpenTransaction> {
    if (this.#open === undefined) {
      const stores = [...new Set([...storeNames, ...this.#extraStores])];
      const scope = await this.#inner.transaction(stores, "readwrite");
      this.#scope = scope;
      // Inside `db.transaction()`, the executor hands back the transaction that is already open.
      this.#open = scope instanceof OpenTransaction ? scope : new OpenTransaction(scope, stores, this.#meta);
    }
    return this.#open;
  }

  query<R>(plan: IdbQueryPlan<R>): AsyncIterableResult<R> {
    const open = this.transaction.bind(this);
    const { idbPlan } = plan;
    const stores = idbPlan.kind === "batch" ? idbPlan.storeNames : [idbPlan.storeName];
    return new AsyncIterableResult(
      (async function* (): AsyncGenerator<R, void, unknown> {
        yield* (await open(stores)).query(plan);
      })()
    );
  }

  /** Waits for the held transaction to commit. Does nothing when no operation opened one. */
  async commit(): Promise<void> {
    await this.#scope?.commit();
  }

  rollback(): void {
    this.#open?.rollback();
  }
}
