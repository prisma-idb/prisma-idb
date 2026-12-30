/**
 * Sync-intercepting executor.
 *
 * Wraps any `IdbQueryExecutor` to atomically write outbox events and version
 * meta records alongside every tracked mutation. Interception happens at two
 * levels:
 *
 * 1. **Plan-level** (`query()`): for mutation plans with a statically-known
 *    key (a plain `create`/`delete`, where the caller always supplies the key
 *    up front, or a `createAll` whose records each carry their own key) the
 *    `idbPlan` body is extended into an `IdbBatchPlan` spanning the model
 *    store + both sync stores. The IDB adapter is a passthrough (`lower()`
 *    returns `plan.idbPlan` as-is), so this extended batch plan reaches the
 *    driver unmodified and executes atomically in a single IDB transaction.
 *    Nothing else stays on this path: `update`/`updateAll`/`deleteAll` don't
 *    have a statically-known key/row-set (a filter matches whatever it
 *    matches when it actually runs) — `client-idb` routes all three, plus
 *    `upsert` (a find-then-branch, resolved only once it runs), through the
 *    transaction-scope path below unconditionally instead, never through
 *    here. A hand-built plan of one of those kinds is rejected with an error
 *    rather than written locally without a way to sync it.
 * 2. **Transaction-level** (`transaction()`): `client-idb`'s mutation
 *    executor (`mutation-executor.ts`) requires `.transaction()` for any
 *    model with a relation — FK-existence validation on create, referential
 *    actions on delete — and operates on the returned `IdbTransactionScope`
 *    directly via raw `IdbAtomicPlan`s, bypassing `query()` entirely. See
 *    `SyncInterceptingTransactionScope` below.
 */

import { AsyncIterableResult } from "@prisma/orm-framework/components/runtime";
import type { IdbQueryExecutor, IdbQueryExecutorWithTransaction } from "@prisma-idb/client-idb/orm";
import type { IdbContract } from "@prisma-idb/client-idb/orm";
import type { IdbQueryPlan } from "@prisma-idb/adapter-idb/runtime";
import type {
  IdbQueryAst,
  IdbCreateAst,
  IdbDeleteAst,
  IdbUpdateAst,
  IdbCreateAllAst,
  IdbDeleteAllAst,
  IdbUpdateAllAst,
} from "@prisma-idb/adapter-idb/runtime";
import type {
  IdbAtomicPlan,
  IdbAddPlan,
  IdbPutPlan,
  IdbBatchPlan,
  IdbPlanBody,
  IdbTransactionScope,
} from "@prisma-idb/driver-idb/runtime";
import { extractKeyFromRow, getKeyPath, getStoreName } from "@prisma-idb/client-idb/orm";
import type { IdbKeyPath } from "@prisma-idb/client-idb/orm";
import { domainModelsAtDefaultNamespace } from "@prisma/orm-framework/contract/types";
import type { OutboxEvent, OutboxWriteEntry, VersionMetaRecord } from "../types";
import { OUTBOX_STORE } from "./outbox-store";
import { scanStore } from "./raw-store";
import { isKeyRange } from "./key-range";
import { VERSION_META_STORE, versionMetaKey, resolveVersionMeta } from "./version-meta";
import { hasDecimalPrimaryKey, preserveDecimalKeySpelling } from "@prisma-idb/client-idb/internal";

// ── Types ─────────────────────────────────────────────────────────────────────

/** Mutation plans the sync executor must inspect before forwarding them. */
type MutationAst = IdbCreateAst | IdbDeleteAst | IdbUpdateAst | IdbCreateAllAst | IdbDeleteAllAst | IdbUpdateAllAst;

/** Narrows query plans to mutations that may require outbox tracking. */
function isMutationAst(ast: IdbQueryAst): ast is MutationAst {
  return (
    ast.kind === "create" ||
    ast.kind === "delete" ||
    ast.kind === "update" ||
    ast.kind === "createAll" ||
    ast.kind === "deleteAll" ||
    ast.kind === "updateAll"
  );
}

// ── Outbox record builders ────────────────────────────────────────────────────

/**
 * `getNextBatch` sorts outbox events by `createdAt` ascending for FIFO push
 * order — load-bearing for cascades: a delete with referential actions writes
 * a child row's outbox event (e.g. a cascade-deleted Todo) before its
 * parent's (the Board being deleted), and the server-side ownership check
 * for that child's delete walks Todo→Board→User, which only resolves while
 * the Board row still exists. Pushed out of order, the child's delete would
 * fail authorization once the parent is already gone.
 *
 * Plain `new Date()` has millisecond resolution; every op in one cascade
 * (or one batch plan) runs synchronously and can easily land in the same
 * millisecond, making `createdAt` ties resolve by IndexedDB cursor order
 * (the store's `id` keyPath — a random UUID, unrelated to write order) —
 * not the guarantee the sort claims. Monotonically bumping ensures each
 * successive call this session gets a strictly later timestamp than the
 * last, regardless of wall-clock resolution.
 */
let lastOutboxTimestampMs = 0;
/** Advances the session’s outbox timestamp so dependent writes retain their order. */
function nextOutboxTimestamp(): Date {
  const now = Date.now();
  lastOutboxTimestampMs = now > lastOutboxTimestampMs ? now : lastOutboxTimestampMs + 1;
  return new Date(lastOutboxTimestampMs);
}

/** Builds a new pending event linked to its version metadata when its key is known. */
function buildOutboxRecord(
  modelName: string,
  operation: string,
  payload: unknown,
  versionMetaId: string | null,
  groupId: string | null
): OutboxEvent {
  return {
    id: crypto.randomUUID(),
    entityType: modelName,
    operation,
    payload,
    createdAt: nextOutboxTimestamp(),
    synced: false,
    syncedAt: null,
    lastAttemptedAt: null,
    tries: 0,
    lastError: null,
    migrationError: null,
    retryable: true,
    versionMetaId,
    groupId,
    // Used when the row has no version-meta record. A row that exists without one was written untracked, for
    // example copied from the server, so its version is unknown rather than `null`.
    ...(versionMetaId !== null && operation === "create" ? { baseVersion: null } : {}),
  };
}

/** Builds the atomic driver operation that appends one tracked event. */
function outboxAddOp(
  modelName: string,
  operation: string,
  payload: unknown,
  versionMetaId: string | null,
  groupId: string | null,
  meta: IdbQueryPlan<unknown>["meta"]
): IdbAddPlan {
  return {
    meta,
    kind: "add",
    storeName: OUTBOX_STORE,
    record: buildOutboxRecord(modelName, operation, payload, versionMetaId, groupId) as unknown as Record<
      string,
      unknown
    >,
    // Without a single key there is no version to read, and the event is applied without a check.
    ...(versionMetaId === null
      ? {}
      : {
          copyFrom: {
            storeName: VERSION_META_STORE,
            key: versionMetaId,
            fields: { baseVersion: "rowVersion" },
          },
        }),
  };
}

// ── VersionMeta record builders ──────────────────────────────────────────────

/**
 * Marks a tracked row as locally pending until all its queued events are
 * settled. The row's known server version stays: later edits are based on it too.
 * Without a record there is none to keep. A created row then has no version yet,
 * and the version of any other row is unknown, so the field stays absent.
 */
function versionMetaPutOp(
  id: string,
  modelName: string,
  key: unknown,
  operation: OutboxWriteEntry["operation"],
  meta: IdbQueryPlan<unknown>["meta"]
): IdbPutPlan {
  return {
    meta,
    kind: "put",
    storeName: VERSION_META_STORE,
    record: {
      id,
      model: modelName,
      key,
      localChangePending: true,
      lastAppliedChangeId: null,
      ...(operation === "create" ? { rowVersion: null } : {}),
    },
    copyFrom: {
      storeName: VERSION_META_STORE,
      key: id,
      fields: { lastAppliedChangeId: "lastAppliedChangeId", rowVersion: "rowVersion" },
    },
  };
}

/**
 * The ops that record `entries` in the sync stores: one outbox add per entry,
 * plus a version-meta put when the entry's key is known. Both write paths
 * (the plan-level batch and the transaction scope) append exactly these.
 * `groupId` ties together the events of one transaction, so the server applies
 * or rejects them as one, as IndexedDB did.
 */
function outboxOpsFor(
  entries: readonly OutboxWriteEntry[],
  groupId: string | null,
  meta: IdbQueryPlan<unknown>["meta"]
): IdbAtomicPlan[] {
  return entries.flatMap((entry) => {
    const { key, modelName } = entry;
    const identity = key === undefined ? undefined : { id: versionMetaKey(modelName, key), key };
    return outboxEntryOps(entry, identity, groupId, meta);
  });
}

/** The ops for one entry, whose version-meta record is `identity`. The event's add comes first, so it reads the version before the put. */
function outboxEntryOps(
  { modelName, operation, payload }: OutboxWriteEntry,
  identity: Pick<VersionMetaRecord, "id" | "key"> | undefined,
  groupId: string | null,
  meta: IdbQueryPlan<unknown>["meta"]
): IdbAtomicPlan[] {
  const add = outboxAddOp(modelName, operation, payload, identity?.id ?? null, groupId, meta);
  return identity ? [add, versionMetaPutOp(identity.id, modelName, identity.key, operation, meta)] : [add];
}

// ── Store name → model name (reverse lookup, for the transaction-scope path) ──

const storeToModelCache = new WeakMap<IdbContract, ReadonlyMap<string, string>>();

/**
 * `IdbAtomicPlan`s (used inside a transaction scope) only carry a
 * `storeName`, not a model name — unlike `IdbQueryAst`, which carries
 * `modelName` directly. Cached per contract since it's static for a given
 * contract instance.
 */
function getModelNameForStore(contract: IdbContract, storeName: string): string | undefined {
  let map = storeToModelCache.get(contract);
  if (!map) {
    const built = new Map<string, string>();
    for (const [modelName, model] of Object.entries(domainModelsAtDefaultNamespace(contract.domain))) {
      const modelStoreName = (model as { storage?: { storeName?: string } }).storage?.storeName;
      if (modelStoreName) built.set(modelStoreName, modelName);
    }
    map = built;
    storeToModelCache.set(contract, map);
  }
  return map.get(storeName);
}

/** Synthetic `PlanMeta` for ops issued directly against a transaction scope (no originating `IdbQueryPlan` to borrow one from). */
function syncPlanMeta(contract: IdbContract): IdbQueryPlan<unknown>["meta"] {
  return {
    target: "idb",
    storageHash: contract.storage.storageHash,
    lane: "idb-sync-executor",
  };
}

// ── Plan body helpers ─────────────────────────────────────────────────────────

/** Flatten an IdbPlanBody to a list of atomic ops. */
function flattenToOps(body: IdbPlanBody): IdbAtomicPlan[] {
  if (body.kind === "batch") return [...body.ops];
  return [body];
}

/** Collect all store names referenced by a plan body. */
function storeNamesOf(body: IdbPlanBody): string[] {
  if (body.kind === "batch") return [...body.storeNames];
  return [body.storeName];
}

// ── Key extraction ────────────────────────────────────────────────────────────

/**
 * `IDBKeyRange` is not structured-clonable, so it can never be written as
 * (part of) a stored record's value — only used as a request argument. Any
 * `IDBValidKey | IDBKeyRange` heading into an outbox payload must go through
 * this first: a concrete key round-trips as-is (keys are always valid,
 * clonable values), a range is flattened to its plain, cloneable bounds.
 */
function serializableKey(key: IDBValidKey | IDBKeyRange): unknown {
  if (!isKeyRange(key)) return key;
  return { lower: key.lower, upper: key.upper, lowerOpen: key.lowerOpen, upperOpen: key.upperOpen };
}

/**
 * The outbox entry for a `create` or `delete` plan. Both always have a
 * statically-known key: the caller supplies it up front. A synced model can't
 * use an autoIncrement key (see `assertNoAutoIncrementTrackedModels`), so a
 * `create` always carries its key in `ast.data`.
 */
function singleRowEntry(ast: IdbCreateAst | IdbDeleteAst, keyPath: IdbKeyPath): OutboxWriteEntry {
  if (ast.kind === "create") {
    return {
      modelName: ast.modelName,
      operation: "create",
      payload: ast.data,
      key: extractKeyFromRow(ast.data, keyPath),
    };
  }
  return { modelName: ast.modelName, operation: "delete", payload: { key: ast.key }, key: ast.key };
}

/**
 * Pulls rows through `result` (consuming it exactly once), firing `onWrite`
 * once the caller is done with it — including if the caller only pulls the
 * first row and stops early (a `for await` break/return calls the
 * generator's own `return()`, which resumes at the current `yield` and runs
 * `finally` without reaching code placed after the loop). Not fired if the
 * underlying iteration throws.
 */
async function* trackOutboxWrite<Row>(
  result: AsyncIterableResult<Row>,
  onWrite: () => void
): AsyncGenerator<Row, void, unknown> {
  let ok = true;
  try {
    for await (const row of result) yield row;
  } catch (err) {
    ok = false;
    throw err;
  } finally {
    if (ok) onWrite();
  }
}

// ── SyncInterceptorExecutor ───────────────────────────────────────────────────

/** Selects tracked models and the notification issued after their outbox writes commit. */
export interface SyncInterceptorConfig {
  /** IDB contract — used to resolve store names and key paths. */
  readonly contract: IdbContract;
  /** Models to intercept. `'*'` intercepts all models. */
  readonly trackedModels: ReadonlyArray<string> | "*";
  /**
   * Fired once per tracked IDB write call, after its outbox event(s) have
   * committed, with every entry that call wrote (one entry for an ordinary
   * single-row mutation, several for a batched write — see
   * `OutboxWriteEntry`'s doc comment for exactly what "batched" covers).
   * Exposed publicly as `SyncIdbClient.on("outboxwrite", ...)` — a single
   * low-level callback here, fanned out to multiple subscribers there.
   */
  readonly onOutboxWrite?: (entries: readonly OutboxWriteEntry[]) => void;
}

/** Matches the configured model names or store names against a mutation’s model. */
function isTrackedModel(config: SyncInterceptorConfig, modelName: string): boolean {
  const { trackedModels } = config;
  if (trackedModels === "*") return true;
  const storeName = getStoreName(config.contract, modelName);
  return trackedModels.includes(modelName) || trackedModels.includes(storeName);
}

/**
 * Throws if a synced model's store uses `autoIncrement`. Each device's key
 * generator counts from 1 on its own, so two devices would create different
 * records with the same key and collide on the server. Synced models need
 * keys that are unique across devices, such as `uuid()` or `cuid()`.
 */
function assertNoAutoIncrementTrackedModels(config: SyncInterceptorConfig): void {
  const { contract } = config;
  const offending = Object.keys(domainModelsAtDefaultNamespace(contract.domain)).filter(
    (modelName) =>
      isTrackedModel(config, modelName) && contract.storage.stores[getStoreName(contract, modelName)]?.autoIncrement
  );
  if (offending.length === 0) return;
  throw new Error(
    `Synced models can't use @default(autoincrement()) keys: ${offending.join(", ")}. ` +
      "Each device generates its own sequence, so keys created offline on different devices collide. " +
      "Use @onCreate(uuid()) or @onCreate(cuid(2)) instead, or leave the model out of trackedModels."
  );
}

/**
 * Executor wrapper that atomically extends tracked mutation plans with outbox
 * and version-meta writes.
 *
 * The IDB adapter's `lower()` is a structural passthrough, so replacing
 * `plan.idbPlan` with an extended `IdbBatchPlan` causes the driver to open
 * ONE IDB transaction spanning all stores — guaranteeing atomicity.
 */
export class SyncInterceptorExecutor implements IdbQueryExecutorWithTransaction {
  readonly #inner: IdbQueryExecutor;
  readonly #config: SyncInterceptorConfig;

  constructor(inner: IdbQueryExecutor, config: SyncInterceptorConfig) {
    assertNoAutoIncrementTrackedModels(config);
    this.#inner = inner;
    this.#config = config;
  }

  /** Extends tracked mutations atomically and notifies after successful result consumption. */
  query<Row>(plan: IdbQueryPlan<Row>): AsyncIterableResult<Row> {
    const ast = plan.ast;
    if (!ast || !isMutationAst(ast) || !isTrackedModel(this.#config, ast.modelName)) {
      return this.#inner.query(plan);
    }
    const { plan: extendedPlan, entries } = this.#extendPlan(plan, ast);
    const result = this.#inner.query(extendedPlan);
    const { onOutboxWrite } = this.#config;
    if (!onOutboxWrite) return result;
    // Can't `.then()`/iterate `result` here to observe completion — every
    // `AsyncIterableResult` is single-consumption (throws on a second
    // consumer), and the caller (client-idb's store accessor) still needs to
    // consume it. Instead, hand back a NEW `AsyncIterableResult` that itself
    // consumes `result` exactly once (pulling every row through, unchanged)
    // and fires `onOutboxWrite` only after that succeeds — a write that
    // throws mid-iteration never notifies.
    return new AsyncIterableResult<Row>(trackOutboxWrite(result, () => onOutboxWrite(entries)));
  }

  /**
   * `client-idb`'s mutation executor requires this for any model with a
   * relation (FK-existence validation on create, referential actions on
   * delete — `requireTransactionExecutor` in `mutation-executor.ts`) and
   * operates on the returned scope via raw `IdbAtomicPlan`s, not `query()`.
   * Delegates to the inner executor (the real `IdbRuntime`, which implements
   * this), wrapping the returned scope so ops issued against it are ALSO
   * tracked — see `SyncInterceptingTransactionScope`.
   */
  async transaction(storeNames: string[], mode?: IDBTransactionMode): Promise<IdbTransactionScope> {
    const inner = this.#inner as Partial<IdbQueryExecutorWithTransaction>;
    if (typeof inner.transaction !== "function") {
      throw new Error(
        "SyncInterceptorExecutor.transaction(): the wrapped executor does not support transactions. " +
          "Pass an IdbRuntime (createIdbRuntime), not a plain IdbQueryExecutor."
      );
    }
    const allStores = [...new Set([...storeNames, OUTBOX_STORE, VERSION_META_STORE])];
    const scope = await inner.transaction(allStores, mode);
    return new SyncInterceptingTransactionScope(scope, this.#config);
  }

  /** Builds per-row events for supported plans and rejects plans that cannot identify their rows. */
  #extendPlan<Row>(
    plan: IdbQueryPlan<Row>,
    ast: MutationAst
  ): { plan: IdbQueryPlan<Row>; entries: readonly OutboxWriteEntry[] } {
    const { contract } = this.#config;
    const modelName = ast.modelName;
    const keyPath = getKeyPath(contract, modelName);

    if (ast.kind === "createAll") {
      // Unlike a scan-write bulk op, every record's key is already known
      // statically (the caller supplies it) — no need to fall back to a
      // single lumped event the way `updateAll`/`deleteAll` used to before
      // they moved to the transaction-scope path. One outbox event per
      // record here instead, each a normal "create" the server already
      // knows how to apply — not the unusable `{ data: [record, ...] }`
      // whole-array payload this used to produce via the generic
      // single-entry path below.
      const entries: OutboxWriteEntry[] = ast.data.map((record) => ({
        modelName,
        operation: "create",
        payload: record,
        key: extractKeyFromRow(record, keyPath),
      }));
      return { plan: this.#buildBatchPlan(plan, entries), entries };
    }

    // `update`/`updateAll`/`deleteAll` have no statically-known key, so their
    // outbox event could never be applied on the server. `client-idb` never
    // builds these plans for a tracked model (it routes them through the
    // transaction scope instead, which records the rows the write actually
    // matched), so only a hand-built plan gets here. Fail before any local
    // write instead of saving a row that never syncs.
    if (ast.kind !== "create" && ast.kind !== "delete") {
      throw new Error(
        `SyncInterceptorExecutor: a "${ast.kind}" plan on the synced model ${modelName} can't be synced, ` +
          "so it was not written. Use the ORM's own updateFirst(), updateAll() or deleteAll() methods, " +
          "or leave the model out of trackedModels."
      );
    }
    const entries = [singleRowEntry(ast, keyPath)];
    return { plan: this.#buildBatchPlan(plan, entries), entries };
  }

  /**
   * Appends one outbox-add (+ VersionMeta-put, when its key is known) per
   * entry to the plan's batch, atomically alongside the original write(s).
   * A single-entry array covers every ordinary mutation; `createAll` is the
   * one caller passing more than one, since it's the one case where several
   * independently-keyed rows are known upfront in a single plan.
   */
  #buildBatchPlan<Row>(plan: IdbQueryPlan<Row>, entries: readonly OutboxWriteEntry[]): IdbQueryPlan<Row> {
    const { meta } = plan;
    const originalOps = flattenToOps(plan.idbPlan);
    const originalStores = storeNamesOf(plan.idbPlan);

    const extraOps = outboxOpsFor(entries, entries.length > 1 ? crypto.randomUUID() : null, meta);
    const touchesVersionMeta = entries.some(({ key }) => key !== undefined);

    const allStores = [...originalStores, OUTBOX_STORE, ...(touchesVersionMeta ? [VERSION_META_STORE] : [])];

    const batchPlan: IdbBatchPlan = {
      meta,
      kind: "batch",
      storeNames: [...new Set(allStores)],
      ops: [...originalOps, ...extraOps],
    };

    return { ...plan, idbPlan: batchPlan };
  }
}

// ── SyncInterceptingTransactionScope ──────────────────────────────────────────

/**
 * Wraps the real `IdbTransactionScope` `SyncInterceptorExecutor.transaction()`
 * opens, tracking every write `client-idb`'s mutation executor issues
 * directly against it (`add`, `update`, `delete`, `scan-write`) — this is
 * how `executeScalarCreateWithFkValidation`/`executeDeleteWithReferentialActions`/
 * `executeScalarUpdateWithFkValidation` (single-model writes gated by FK
 * validation or referential actions), the `onDelete` actions of a delete
 * (cascade/setNull on children when a parent is deleted), and the nested
 * relation-mutation-callback writes (`rel.create(...)`, `rel.connect(...)`,
 * `rel.disconnect(...)` via `executeNestedCreateMutation`/
 * `executeNestedUpdateMutation`) all get covered — they all funnel through
 * this same wrapped scope, so there is nothing extra to wire up per call
 * site.
 *
 * `scan-write` (`put-merged` or `delete`) can touch 0..N rows in one
 * physical op (e.g. cascade-deleting every comment on a post). Its `filter`
 * is an opaque JS closure, not a serializable expression like the AST-level
 * `where` bulk ops (`deleteAll`/`updateAll`) get — so there is no way to
 * record "the operation" as a replayable intent. Instead, `execScanWrite`
 * (`driver-idb/src/core/execute/ops.ts`) already collects and returns every
 * row it actually touched (the merged row for `put-merged`, the pre-delete
 * snapshot for `delete`) as this op's resolved value; one outbox event +
 * one VersionMeta row is written per affected row, keyed by that row's own
 * primary key — the same shape as a normal single-row update/delete. All N
 * of those rows are still ONE `execute()` call on this scope, so they batch
 * into ONE `onOutboxWrite` firing (see `OutboxWriteEntry`'s doc comment) —
 * not N separate ones the way a naive per-row callback would.
 */
class SyncInterceptingTransactionScope implements IdbTransactionScope {
  readonly #inner: IdbTransactionScope;
  readonly #config: SyncInterceptorConfig;
  readonly #groupId = crypto.randomUUID();
  // Buffered, not fired immediately from #writeOutboxAndMeta: this scope can
  // see several execute() calls before the caller commits (e.g. a cascade
  // delete's per-row referential actions), and any of them can still fail
  // and roll back the whole transaction. Firing onOutboxWrite per-call let
  // subscribers (e.g. a pending-sync-count badge) react to writes that were
  // later rolled back and never actually persisted. One entry per
  // `#writeOutboxAndMeta` call (i.e. per `execute()`, preserving the
  // existing one-firing-per-call granularity — see that method's doc
  // comment), only actually emitted once `commit()`'s `tx.oncomplete`
  // confirms every write in the transaction is durable.
  #pendingBatches: OutboxWriteEntry[][] = [];
  // Reuse metadata across bulk writes and cascades in this transaction only.
  #versionMetaSnapshot: Map<string, VersionMetaRecord> | undefined;

  constructor(inner: IdbTransactionScope, config: SyncInterceptorConfig) {
    this.#inner = inner;
    this.#config = config;
  }

  /** Executes a raw plan and records any tracked writes in the same transaction. */
  async execute(plan: IdbAtomicPlan): Promise<Record<string, unknown>[]> {
    const { contract } = this.#config;
    if (plan.storeName === VERSION_META_STORE && ["add", "put", "update", "delete", "scan-write"].includes(plan.kind))
      this.#versionMetaSnapshot = undefined;
    const model = getModelNameForStore(contract, plan.storeName);
    if (plan.kind === "add" && model && isTrackedModel(this.#config, model) && hasDecimalPrimaryKey(contract, model)) {
      const key = extractKeyFromRow(plan.record, getKeyPath(contract, model));
      const previous = await this.#resolveVersionMeta(model, key);
      if (previous) plan = { ...plan, record: preserveDecimalKeySpelling(contract, model, plan.record, previous.key) };
    }
    const rows = await this.#inner.execute(plan);
    await this.#maybeTrack(plan, rows);
    return rows;
  }

  /**
   * Commits model and outbox writes before notifying subscribers. If the
   * transaction did not commit (it aborted), the buffered notifications are
   * dropped because none of those writes persisted.
   */
  async commit(): Promise<void> {
    try {
      await this.#inner.commit();
    } catch (error) {
      this.#pendingBatches = [];
      throw error;
    }
    const batches = this.#pendingBatches;
    this.#pendingBatches = [];
    for (const entries of batches) this.#config.onOutboxWrite?.(entries);
  }

  /**
   * Aborts the transaction. The buffered notifications stay until `commit()`
   * reports the outcome: IndexedDB may already have committed the transaction,
   * in which case the abort does nothing, the writes persisted and subscribers
   * must hear about them.
   */
  rollback(): void {
    this.#inner.rollback();
  }

  /** Translates written rows into per-record outbox events for tracked stores. */
  async #maybeTrack(plan: IdbAtomicPlan, rows: Record<string, unknown>[]): Promise<void> {
    const { contract } = this.#config;
    const modelName = getModelNameForStore(contract, plan.storeName);
    if (!modelName || !isTrackedModel(this.#config, modelName)) return;
    const keyPath = getKeyPath(contract, modelName);

    switch (plan.kind) {
      case "add": {
        const record = plan.record;
        await this.#writeOutboxAndMeta([
          { modelName, operation: "create", payload: record, key: extractKeyFromRow(record, keyPath) },
        ]);
        return;
      }
      case "delete": {
        // `key` can be a range for bulk deletes; only a concrete IDBValidKey
        // is usable for VersionMeta (the outbox event is still written
        // either way). IDBKeyRange itself is not structured-clonable, so it
        // can't be stored raw inside the outbox record's payload either —
        // normalize it to plain, cloneable bounds first.
        const key = isKeyRange(plan.key) ? undefined : plan.key;
        await this.#writeOutboxAndMeta([
          { modelName, operation: "delete", payload: { key: serializableKey(plan.key) }, key },
        ]);
        return;
      }
      case "update": {
        const merged = rows[0];
        if (!merged) return;
        await this.#writeOutboxAndMeta([
          {
            modelName,
            operation: "update",
            payload: { patch: plan.patch, key: plan.key },
            key: extractKeyFromRow(merged, keyPath),
          },
        ]);
        return;
      }
      case "scan-write": {
        const operation = plan.write === "delete" ? "delete" : "update";
        const entries: OutboxWriteEntry[] = rows.map((row) => {
          const key = extractKeyFromRow(row, keyPath);
          const payload = plan.write === "delete" ? { key } : { patch: plan.patch, key };
          return { modelName, operation, payload, key };
        });
        await this.#writeOutboxAndMeta(entries);
        return;
      }
      // `put` is untracked: `client-idb`'s mutation executor never issues it
      // against a live transaction scope for tracked-model writes today
      // (only this file's own outbox/version-meta bookkeeping does, which
      // bypasses `execute()` via `#writeOutboxAndMeta` and never reaches
      // here). Reads are never tracked.
      case "put":
      case "key-get":
      case "get-all":
      case "cursor-scan":
      case "count":
      case "keys":
        return;
      default: {
        const _exhaustive: never = plan;
        return _exhaustive;
      }
    }
  }

  /** Resolve aliases from a lazy snapshot shared by all tracked writes in this transaction. */
  async #resolveVersionMeta(model: string, key: IDBValidKey): Promise<VersionMetaRecord | undefined> {
    if (!this.#versionMetaSnapshot) {
      const rows = await scanStore<VersionMetaRecord>(this.#inner, VERSION_META_STORE);
      this.#versionMetaSnapshot = new Map(rows.map((meta) => [meta.id, meta]));
    }
    return resolveVersionMeta(this.#inner, this.#config.contract, model, key, key, this.#versionMetaSnapshot);
  }

  /** Writes every entry's outbox-add + VersionMeta-put, buffering it as ONE `commit()`-time `onOutboxWrite` batch — a no-op for an empty array (e.g. a scan-write that matched zero rows). */
  async #writeOutboxAndMeta(entries: readonly OutboxWriteEntry[]): Promise<void> {
    if (entries.length === 0) return;
    const { contract } = this.#config;
    for (const entry of entries) {
      const previous =
        entry.key !== undefined && hasDecimalPrimaryKey(contract, entry.modelName)
          ? await this.#resolveVersionMeta(entry.modelName, entry.key as IDBValidKey)
          : undefined;
      const plan = syncPlanMeta(contract);
      const ops = previous
        ? outboxEntryOps(entry, previous, this.#groupId, plan)
        : outboxOpsFor([entry], this.#groupId, plan);
      for (const op of ops) {
        const [written] = await this.#inner.execute(op);
        if (op.kind !== "put" || !written) continue;
        const meta = written as unknown as VersionMetaRecord;
        this.#versionMetaSnapshot?.set(meta.id, meta);
      }
    }
    this.#pendingBatches.push([...entries]);
  }
}
