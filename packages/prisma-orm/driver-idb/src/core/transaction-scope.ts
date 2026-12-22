/**
 * Multi-store IDB transaction scope.
 *
 * A single `IDBTransaction` spanning one or more object stores, exposed as a
 * typed execution surface for the ORM's `withMutationScope()` helper.
 *
 * Design notes:
 * - `execute(plan)` runs `executeOpInTx` directly in the pre-opened transaction —
 *   NO new transaction is opened per call, and this scope runs no middleware.
 *   The runtime wraps it so middleware observes each statement. This keeps the shared IDB transaction alive across multiple awaited
 *   execute() calls (IDB auto-commits in a macro-task, not a microtask; each
 *   execute() issues new requests before the auto-commit check fires).
 * - `commit()` resolves when `tx.oncomplete` fires — the caller awaits this after
 *   all scope operations are complete to get write-durability confirmation.
 * - `rollback()` is idempotent: calling it on an already-aborted transaction is
 *   a no-op (the DOMException from IDB is swallowed).
 *
 * The runtime's wrapper reports statements to middleware but never consults
 * intercepts, so a cache middleware never answers a read inside a scope and
 * reads are always fresh.
 */
import type { IdbAtomicPlan } from "./plan-body";
import { IdbExecuteError, isTransactionInactiveError, transactionInactiveError } from "./execute/error";
import { executeOpInTx } from "./execute/ops";

/** A record returned by an IDB operation. */
type Row = Record<string, unknown>;

// ── Public interface ──────────────────────────────────────────────────────────

/** Atomic operations and commit or rollback controls over one multi-store transaction. */
export interface IdbTransactionScope {
  /**
   * Execute a single atomic plan inside the shared IDB transaction.
   *
   * The plan runs synchronously inside IDB event callbacks; the returned
   * Promise resolves once the operation's `onsuccess` fires. The transaction
   * stays open — the next `execute()` call can be issued right after `await`.
   */
  execute(plan: IdbAtomicPlan): Promise<Row[]>;

  /**
   * Wait for the IDB transaction to fully commit.
   *
   * Resolves when `tx.oncomplete` fires (all writes are durable). Call this
   * after all `execute()` calls; `withMutationScope` does this automatically.
   */
  commit(): Promise<void>;

  /**
   * Abort the transaction, rolling back all uncommitted writes.
   *
   * Idempotent — safe to call when the transaction has already been aborted
   * (e.g. due to a request error). `withMutationScope` calls this on catch.
   */
  rollback(): void;
}

// ── Implementation ────────────────────────────────────────────────────────────

/** Keep pending operations attached to the same transaction and settle them on abort. */
class IdbTransactionScopeImpl implements IdbTransactionScope {
  readonly #tx: IDBTransaction;
  readonly #onComplete: Promise<void>;
  readonly #pending = new Set<(err: unknown) => void>();

  constructor(tx: IDBTransaction) {
    this.#tx = tx;
    this.#onComplete = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () =>
        reject(
          new IdbExecuteError(
            { code: "TRANSACTION_ABORTED", planKind: "batch", cause: tx.error },
            `IDB transaction scope failed: ${String(tx.error)}`
          )
        );
      tx.onabort = () => {
        const error = new IdbExecuteError(
          { code: "TRANSACTION_ABORTED", planKind: "batch", cause: tx.error },
          "IDB transaction scope aborted"
        );
        for (const fail of this.#pending) fail(error);
        reject(error);
      };
    });
    // Suppress "unhandled rejection" when the scope is rolled back without
    // commit() being awaited (e.g. withMutationScope catches an error and
    // calls rollback() without ever calling commit()).
    this.#onComplete.catch(() => {});
  }

  /** Issue the operation in the existing scope and abort that scope on failure. */
  execute(plan: IdbAtomicPlan): Promise<Row[]> {
    return new Promise<Row[]>((resolve, reject) => {
      let store: IDBObjectStore;
      try {
        store = this.#tx.objectStore(plan.storeName);
      } catch (err) {
        this.rollback();
        if (isTransactionInactiveError(err)) {
          reject(transactionInactiveError(plan.kind, plan.storeName, err));
          return;
        }
        reject(
          new IdbExecuteError(
            { code: "STORE_NOT_FOUND", planKind: plan.kind, storeName: plan.storeName, cause: err },
            `IDB transaction scope: store "${plan.storeName}" not found`
          )
        );
        return;
      }

      const fail = (error: unknown) => {
        this.#pending.delete(fail);
        // Abort in a microtask, not inside the request's error handler.
        // fake-indexeddb aborts the transaction itself as soon as the handler
        // returns, and an abort from inside the handler makes it undo the
        // writes twice. A browser runs the microtask before its own abort.
        // Queue it before rejecting, so the abort runs before any handler of
        // the rejection can issue another request.
        queueMicrotask(() => this.rollback());
        reject(error);
      };
      this.#pending.add(fail);
      executeOpInTx(
        store,
        plan,
        (opRows) => {
          this.#pending.delete(fail);
          resolve(opRows);
        },
        fail
      );
    });
  }

  commit(): Promise<void> {
    return this.#onComplete;
  }

  /** Abort uncommitted writes; a finished transaction has nothing left to roll back. */
  rollback(): void {
    try {
      this.#tx.abort();
    } catch {
      // Transaction already committed or aborted — no-op.
    }
  }
}

// ── Factory ───────────────────────────────────────────────────────────────────

/**
 * Open an IDB transaction spanning `storeNames` and wrap it in a scope.
 *
 * Throws synchronously if any store in `storeNames` is not found in the
 * database (IDB throws when opening a transaction with unknown store names).
 */
export function createTransactionScope(
  db: IDBDatabase,
  storeNames: string[],
  mode: IDBTransactionMode = "readwrite"
): IdbTransactionScope {
  const tx = db.transaction(storeNames, mode);
  return new IdbTransactionScopeImpl(tx);
}
