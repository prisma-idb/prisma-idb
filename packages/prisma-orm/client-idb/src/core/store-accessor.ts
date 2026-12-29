import { type IdbUpdateCallback, resolveFieldUpdates, applyFieldUpdates } from "./field-updates";
import { AsyncIterableResult } from "@prisma/orm-framework/components/runtime";
import { domainModelsAtDefaultNamespace, type PlanMeta } from "@prisma/orm-framework/contract/types";
import type { IdbFilterExpr, IdbQueryPlan } from "@prisma-idb/adapter-idb/runtime";
import { absentAsNull, isValidIdbKey, snapshotJsonFields } from "@prisma-idb/target-idb/runtime";
import type {
  IdbAggregateAst,
  IdbCountAst,
  IdbCreateAst,
  IdbCreateAllAst,
  IdbDeleteAst,
  IdbFindManyAst,
  IdbFindUniqueAst,
  IdbQueryAst,
} from "@prisma-idb/adapter-idb/runtime";
import { assertValidFilter, filterFromObject, snapshotFilterExpr } from "./filter-fields";
import {
  type CreateInput,
  type DefaultModelRow,
  type IdbAggregateBuilder,
  type IdbAggregateResult,
  type IdbAggregateSpec,
  type IdbContract,
  type IncludeSpec,
  type KeyType,
  type MutationCreateInput,
  type MutationUpdateInput,
  type NoIncludes,
  type OrderBySpec,
  type PatchInput,
  type ReferenceRelKeys,
  type RelatedModelOf,
  type SelectedRow,
  type WhereFilter,
  extractKeyFromRow,
  getKeyPath,
  getRelation,
  getStoreName,
} from "./types";
import { createModelAccessor, type IdbModelAccessor } from "./model-accessor";
import {
  type IdbAccessorState,
  type IdbIncludeScalar,
  type IncludeEntry,
  createIncludeScalar,
  emptyAccessorState,
  isIncludeScalar,
  mergeAccessorState,
} from "./store-state";
import { isAllRowsFilter, type IdbAllRowsFilter } from "./filters";
import { combineFilterExprs } from "./query-shaping";
import {
  assertValidAggregateSpec,
  computeAggregateSpec,
  createAggregateBuilder,
  toAggregateRequests,
} from "./aggregate-builder";
import { type IdbGroupedAccessor, createGroupedAccessor } from "./grouped-accessor";
import type { IdbQueryExecutor } from "./executor";
import { assertEnumValues } from "./enum-validation";
import { assertValidRecord } from "./record-validation";
import { deleteRecordNotFound } from "./record-not-found";
import { assertUniqueLookup, snapshotLookup } from "./unique-lookup";
import { applyUpdateDefaults, completeCreateRecord, createMutationDefaultsCache } from "./mutation-defaults";
import { loadRelation, storeNamesForRead } from "./relation-loader";
import { OpenTransaction } from "./open-transaction";
import { HeldTransactionExecutor } from "./returned-rows";
import {
  assertBulkWriteIgnoresNothing,
  assertRelationUpdateIgnoresNothing,
  assertWriteHasCondition,
} from "./bulk-write-guard";
import {
  applyOnUpdateActions,
  collectOnUpdateEnforcementStoreNames,
  collectScalarFkStoreNames,
  executeBulkUpdateWithFkValidation,
  type BeforeDelete,
  executeDeleteAllWithReferentialActions,
  executeDeleteWithReferentialActions,
  executeNestedCreateMutation,
  executeNestedUpdateMutation,
  executeScalarCreateAllWithFkValidation,
  executeScalarCreateWithFkValidation,
  executeScalarUpdateWithFkValidation,
  hasEnforceableChildRelations,
  hasNestedMutationCallbacks,
  hasScalarFkFields,
  makePlanMeta,
  requireTransactionExecutor,
  readMutationRows,
  validateScalarFks,
} from "./mutation-executor";
import { withMutationScope, type IdbQueryExecutorWithTransaction } from "./mutation-scope";
import { resolveDecimalKey } from "./decimal-identity";
import { buildCatalog } from "./planner/catalog";
import { planQuery } from "./planner/plan";
import { lowerCount, lowerRows, type LoweredRows, type RowsRequest } from "./planner/lower";

/** Callback form of `.where(fn)` — receives the typed model accessor proxy. */
export type WhereCallback<TContract, ModelName extends string> = (
  m: IdbModelAccessor<TContract, ModelName>
) => IdbFilterExpr;

/** Tuple of one-or-more field names of a model (for `select()` / `groupBy()`). */
type FieldTuple<TContract, ModelName extends string> = readonly [
  keyof DefaultModelRow<TContract, ModelName> & string,
  ...(keyof DefaultModelRow<TContract, ModelName> & string)[],
];

/**
 * The child accessor handed to an `include()` refinement callback.
 *
 * Exposes the chainable narrowing methods (`where` / `orderBy` / `limit` /
 * `offset`) plus the scalar `count()` reducer. Mirrors the vendor
 * `IncludeRefinementCollection`: chainable methods return the same refinement
 * surface so `count()` stays reachable after a `where()`, and `count()` returns
 * an {@link IdbIncludeScalar} marker rather than the async terminal `count()`
 * found on the top-level accessor.
 */
export interface IdbIncludeRefinementAccessor<TContract, ModelName extends string> {
  where(
    filter: WhereFilter<TContract, ModelName> | WhereCallback<TContract, ModelName> | IdbAllRowsFilter
  ): IdbIncludeRefinementAccessor<TContract, ModelName>;
  orderBy(spec: OrderBySpec<TContract, ModelName>): IdbIncludeRefinementAccessor<TContract, ModelName>;
  limit(n: number): IdbIncludeRefinementAccessor<TContract, ModelName>;
  offset(n: number): IdbIncludeRefinementAccessor<TContract, ModelName>;
  count(): IdbIncludeScalar;
}

/** Refinement callback type for a given relation key `K`. */
type IncludeRefineFn<TContract, ModelName extends string, K extends string, R> = (
  collection: IdbIncludeRefinementAccessor<TContract, RelatedModelOf<TContract, ModelName, K>>
) => R;

/** Type-only key for the `TFiltered` marker on {@link IdbStoreAccessor}. */
declare const filtered: unique symbol;

// ── Interface ─────────────────────────────────────────────────────────────────

/**
 * Immutable query-builder for a single IDB object store.
 *
 * Each method that narrows the query (`.where()`, `.limit()`, etc.) returns a
 * new, independent accessor instance — the original is never mutated. This
 * mirrors the `MongoCollection` pattern from Prisma ORM's Mongo family.
 *
 * @template TContract   - The full IDB contract (with or without type maps).
 * @template ModelName   - The model (store) this accessor targets.
 * @template TIncludes   - Tracks which relations have been included via
 *   `.include()` calls, so the return type widens progressively.
 * @template TSelected   - Field names kept by `.select()`. `never` (the
 *   default) means "all fields"; otherwise the row narrows to these fields
 *   (plus any included relations).
 * @template TFiltered   - `true` once `.where()` has been called. The bulk
 *   writes `updateAll()`, `updateAndCount()`, `deleteAll()` and `deleteAndCount()`
 *   require it, so changing every row of a store takes an explicit filter.
 */
export interface IdbStoreAccessor<
  TContract,
  ModelName extends string,
  TIncludes extends IncludeSpec<TContract, ModelName> = NoIncludes,
  TSelected extends string = never,
  TFiltered extends boolean = false,
> {
  /**
   * Type-only marker with no runtime value. A filtered accessor's marker is `true`, which is assignable to an
   * unfiltered accessor's `boolean`, so a filtered accessor can be passed wherever an unfiltered one is expected.
   */
  readonly [filtered]?: TFiltered extends true ? true : boolean;

  /**
   * Add a filter (ANDed with any previous `.where()` calls).
   *
   * Two forms:
   *
   * - **Shorthand**: `where({ field: value })` — multi-key shorthand
   *   objects compose as AND. `null` values become null-checks rather
   *   than literal-null equalities so absent fields match.
   * - **Callback**: `where((m) => m.field.op(value))` — receives the
   *   typed model accessor proxy and returns an `IdbFilterExpr` built
   *   via the operator surface. Combinators (`and`, `or`, `not` from
   *   `@prisma-idb/client-idb/orm`) compose nodes.
   * - **Every row**: `where(all())` says that a write changes every row on
   *   purpose.
   *
   * Throws `IdbUndefinedFilterValueError` when a value is `undefined`.
   */
  where(
    filter: WhereFilter<TContract, ModelName> | WhereCallback<TContract, ModelName> | IdbAllRowsFilter
  ): IdbStoreAccessor<TContract, ModelName, TIncludes, TSelected, true>;

  /** Set the sort order. Replaces any previous `.orderBy()` call. */
  orderBy(
    spec: OrderBySpec<TContract, ModelName>
  ): IdbStoreAccessor<TContract, ModelName, TIncludes, TSelected, TFiltered>;

  /** Limit the number of rows returned. Bulk writes reject a collection with a limit. */
  limit(n: number): IdbStoreAccessor<TContract, ModelName, TIncludes, TSelected, TFiltered>;

  /** Skip the first `n` rows (OFFSET). Bulk writes reject a collection with an offset. */
  offset(n: number): IdbStoreAccessor<TContract, ModelName, TIncludes, TSelected, TFiltered>;

  /**
   * Include a reference relation in the returned rows.
   *
   * The relation is loaded via a single batch lookup after the main
   * query — O(1) round trips to IDB per included relation regardless of
   * the number of parent rows. The return type gains the relation field
   * automatically.
   *
   * An optional refinement callback narrows the loaded relation:
   *
   * - return the (chained) collection to apply `where` / `orderBy` /
   *   `limit` / `offset` to the related rows (per-parent for `1:N`);
   * - return `collection.count()` to reduce a to-many relation to the
   *   number of matching children (the field becomes a `number`).
   *
   * @example
   * ```ts
   * db.users.include("posts", (posts) => posts.where({ published: true }).limit(5))
   * db.users.include("posts", (posts) => posts.count())
   * ```
   */
  include<K extends ReferenceRelKeys<TContract, ModelName>>(
    relation: K,
    refineFn?: IncludeRefineFn<
      TContract,
      ModelName,
      K,
      IdbIncludeRefinementAccessor<TContract, RelatedModelOf<TContract, ModelName, K>>
    >
  ): IdbStoreAccessor<TContract, ModelName, TIncludes & Record<K, true>, TSelected, TFiltered>;
  include<K extends ReferenceRelKeys<TContract, ModelName>>(
    relation: K,
    refineFn: IncludeRefineFn<TContract, ModelName, K, IdbIncludeScalar>
  ): IdbStoreAccessor<TContract, ModelName, TIncludes & Record<K, "scalar">, TSelected, TFiltered>;

  /**
   * Project the row down to a subset of scalar fields. Any previously
   * `.include()`d relations are preserved on the result; only the scalar
   * fields are narrowed.
   *
   * @example
   * ```ts
   * const summaries = await db.users.select("id", "email").all();
   * // typeof summaries[number] === { id: string; email: string }
   * ```
   */
  select<Fields extends FieldTuple<TContract, ModelName>>(
    ...fields: Fields
  ): IdbStoreAccessor<TContract, ModelName, TIncludes, Fields[number], TFiltered>;

  /** Return all matching rows as an async iterable (also awaitable as `Row[]`). */
  all(): AsyncIterableResult<SelectedRow<TContract, ModelName, TIncludes, TSelected>>;

  /** Return the first matching row, or `null` if none match. */
  first(): Promise<SelectedRow<TContract, ModelName, TIncludes, TSelected> | null>;

  /**
   * Run an in-memory aggregate (count/sum/avg/min/max) over the rows matching
   * the accumulated `.where()` filter. Returns one result object keyed by the
   * aliases supplied in the spec.
   *
   * @example
   * ```ts
   * const stats = await db.posts.where({ published: true }).aggregate((agg) => ({
   *   total: agg.count(),
   *   avgViews: agg.avg("views"),
   * }));
   * ```
   */
  aggregate<Spec extends IdbAggregateSpec>(
    fn: (agg: IdbAggregateBuilder<TContract, ModelName>) => Spec
  ): Promise<IdbAggregateResult<Spec>>;

  /**
   * Switch to grouped-aggregate mode. The returned {@link IdbGroupedAccessor}'s
   * `.aggregate(...)` terminal produces one row per group with the chosen key
   * fields plus the requested aggregates.
   *
   * @example
   * ```ts
   * const byUser = await db.posts
   *   .where({ published: true })
   *   .groupBy("authorId")
   *   .aggregate((agg) => ({ count: agg.count(), totalViews: agg.sum("views") }));
   * ```
   */
  groupBy<Fields extends FieldTuple<TContract, ModelName>>(
    ...fields: Fields
  ): IdbGroupedAccessor<TContract, ModelName, Fields>;

  /**
   * Insert a record into the store and return the stored row.
   *
   * The primary key field is optional in `data` — pass it to use a
   * client-generated ID (`cuid`, `uuid`) or omit it for auto-increment stores.
   *
   * Relation fields accept a mutation callback:
   * `posts: (rel) => rel.create([...])` or `author: (rel) => rel.connect({ id })`.
   * When any relation callback is present, all writes are wrapped in a single
   * multi-store IDB transaction (requires IdbRuntime, not a plain executor).
   */
  create(
    data: MutationCreateInput<TContract, ModelName>
  ): Promise<SelectedRow<TContract, ModelName, TIncludes, TSelected>>;

  /** Look up a single row by primary key. Returns `null` if not found. */
  findUnique(key: KeyType<TContract, ModelName>): Promise<DefaultModelRow<TContract, ModelName> | null>;

  /** Delete by primary key and return the deleted row. Throws `P2025` if no row matches. */
  delete(key: KeyType<TContract, ModelName>): Promise<SelectedRow<TContract, ModelName, TIncludes, TSelected>>;

  /**
   * Update the first row of the chain: `orderBy()` and `offset()` pick the
   * row, as they do for `first()`, and `limit(0)` matches none. Returns the
   * merged row, or `null` if no row matches.
   *
   * Requires a `.where()` with a condition, or `.where(all())` to choose from
   * every row; throws `IdbMissingFilterError` otherwise.
   *
   * Relation fields accept `connect` or `disconnect` callbacks. When any
   * relation callback is present, all writes run in a single multi-store
   * IDB transaction (requires IdbRuntime). Such an update finds its row by
   * the filter alone, so it throws `IdbRelationUpdateError` on a collection
   * with `orderBy()`, `offset()` or `limit()`.
   */
  updateFirst(
    this: IdbStoreAccessor<TContract, ModelName, TIncludes, TSelected, true>,
    patch: MutationUpdateInput<TContract, ModelName> | IdbUpdateCallback<TContract, ModelName>
  ): Promise<SelectedRow<TContract, ModelName, TIncludes, TSelected> | null>;

  /**
   * Update all rows matching the accumulated `.where()` filter and return
   * them as an `AsyncIterableResult` (also awaitable as `Row[]`).
   *
   * Requires a `.where()` with a condition, or `.where(all())`; throws
   * `IdbMissingFilterError` otherwise. Throws `IdbBulkWriteError` on a collection
   * with `offset()` or `limit()`, which a bulk write can't apply.
   */
  updateAll(
    this: IdbStoreAccessor<TContract, ModelName, TIncludes, TSelected, true>,
    patch: PatchInput<TContract, ModelName> | IdbUpdateCallback<TContract, ModelName>
  ): AsyncIterableResult<SelectedRow<TContract, ModelName, TIncludes, TSelected>>;

  /**
   * Update all rows matching the accumulated `.where()` filter.
   * Returns the count of updated rows.
   *
   * Requires a `.where()` with a condition, or `.where(all())`; throws
   * `IdbMissingFilterError` otherwise. Throws `IdbBulkWriteError` on a collection
   * with `offset()` or `limit()`, which a bulk write can't apply.
   */
  updateAndCount(
    this: IdbStoreAccessor<TContract, ModelName, TIncludes, TSelected, true>,
    patch: PatchInput<TContract, ModelName> | IdbUpdateCallback<TContract, ModelName>
  ): Promise<number>;

  /**
   * Insert or update a single record.
   *
   * `where` must contain a complete primary key or declared unique index,
   * with non-null IndexedDB key values for every member. A multi-entry index
   * cannot serve as the lookup. Additional equality predicates are allowed. Invalid lookups reject before any mutation.
   *
   * - If a row matching `where` exists: shallow-merge `update` onto it and
   *   return the merged row.
   * - If no matching row exists: insert `create` and return it.
   */
  upsert(args: {
    create: CreateInput<TContract, ModelName>;
    update: PatchInput<TContract, ModelName> | IdbUpdateCallback<TContract, ModelName>;
    where: WhereFilter<TContract, ModelName>;
  }): Promise<SelectedRow<TContract, ModelName, TIncludes, TSelected>>;

  /**
   * Insert multiple records in a single atomic transaction.
   * Returns all inserted rows as an `AsyncIterableResult`.
   */
  createAll(
    data: CreateInput<TContract, ModelName>[]
  ): AsyncIterableResult<SelectedRow<TContract, ModelName, TIncludes, TSelected>>;

  /**
   * Insert multiple records in a single atomic transaction.
   * Returns the count of inserted rows.
   */
  createAndCount(data: CreateInput<TContract, ModelName>[]): Promise<number>;

  /**
   * Delete all rows matching the accumulated `.where()` filter.
   * Returns the deleted rows as an `AsyncIterableResult`.
   *
   * Requires a `.where()` with a condition, or `.where(all())`; throws
   * `IdbMissingFilterError` otherwise. Throws `IdbBulkWriteError` on a collection
   * with `offset()` or `limit()`, which a bulk write can't apply.
   */
  deleteAll(
    this: IdbStoreAccessor<TContract, ModelName, TIncludes, TSelected, true>
  ): AsyncIterableResult<SelectedRow<TContract, ModelName, TIncludes, TSelected>>;

  /**
   * Delete all rows matching the accumulated `.where()` filter.
   * Returns the count of deleted rows.
   *
   * Requires a `.where()` with a condition, or `.where(all())`; throws
   * `IdbMissingFilterError` otherwise. Throws `IdbBulkWriteError` on a collection
   * with `offset()` or `limit()`, which a bulk write can't apply.
   */
  deleteAndCount(this: IdbStoreAccessor<TContract, ModelName, TIncludes, TSelected, true>): Promise<number>;

  /**
   * Count all rows matching the accumulated `.where()` filter.
   * With no filter, counts all rows in the store.
   *
   * **Note — `offset`/`limit` are respected**: unlike Prisma's SQL `count()`,
   * which ignores pagination, this implementation reuses the same planned row
   * read as `all()`. That means `where(...).limit(5).count()` returns at most 5,
   * not the total number of matching rows. Use `where(...).count()` without
   * `limit`/`offset` when you need an unbounded total.
   */
  count(): Promise<number>;
}

// ── Implementation ────────────────────────────────────────────────────────────

/**
 * Rejects a page size or offset that isn't an integer from 0 to
 * `Number.MAX_SAFE_INTEGER`, as Prisma 8 does. IndexedDB access paths would
 * otherwise read a negative or fractional value differently from each other.
 */
function assertPageArgument(argument: "limit" | "offset", value: unknown): void {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return;
  const received = typeof value === "number" ? `, got ${value}` : "";
  throw new RangeError(`${argument} must be an integer from 0 to ${Number.MAX_SAFE_INTEGER}${received}`);
}

/** Capture and validate the sort before it can choose a row for a write. */
function snapshotOrderBy(spec: unknown, contract: IdbContract, modelName: string): Record<string, "asc" | "desc"> {
  if (typeof spec !== "object" || spec === null || Array.isArray(spec)) {
    throw new TypeError(
      `orderBy must be an object that maps fields to "asc" or "desc", got ${spec === null ? "null" : Array.isArray(spec) ? "an array" : typeof spec}`
    );
  }
  const fields = domainModelsAtDefaultNamespace(contract.domain)[modelName]!.fields;
  return Object.fromEntries(
    Object.entries(spec as Record<string, unknown>).map(([field, direction]) => {
      if (!Object.hasOwn(fields, field)) throw new TypeError(`Model "${modelName}" has no field "${field}"`);
      if (direction !== "asc" && direction !== "desc") {
        throw new TypeError(`orderBy direction for field "${field}" must be "asc" or "desc"`);
      }
      return [field, direction] as const;
    })
  );
}

/**
 * Concrete immutable query builder.
 *
 * Internal details:
 * - All state is in `#state` (filters, orderBy, offset, limit, includes, selectedFields).
 * - Builder methods clone via `#clone()` — O(1) copies since state is
 *   structurally shared.
 * - `all()` materialises the main rows first, then batch-loads each included
 *   relation, then applies any `.select()` projection before yielding.
 * - `#includeRefinementMode` flips `count()` from an async terminal to an
 *   {@link IdbIncludeScalar} marker so it can be used inside `include()`.
 */
export class IdbStoreAccessorImpl<
  TContract extends IdbContract,
  ModelName extends string,
  TIncludes extends IncludeSpec<TContract, ModelName> = NoIncludes,
  TSelected extends string = never,
  TFiltered extends boolean = false,
> implements IdbStoreAccessor<TContract, ModelName, TIncludes, TSelected, TFiltered> {
  readonly #contract: TContract;
  readonly #modelName: ModelName;
  readonly #executor: IdbQueryExecutor;
  readonly #storeName: string;
  readonly #state: IdbAccessorState;
  readonly #newGroupingKey: () => string;
  readonly #includeRefinementMode: boolean;

  constructor(
    contract: TContract,
    modelName: ModelName,
    executor: IdbQueryExecutor,
    state?: IdbAccessorState,
    newGroupingKey?: () => string,
    includeRefinementMode = false
  ) {
    this.#contract = contract;
    this.#modelName = modelName;
    this.#executor = executor;
    this.#storeName = getStoreName(contract, modelName);
    this.#state = state ?? emptyAccessorState();
    // Default: per-instance counter (single client; avoids module-level interleaving).
    let _key = 0;
    this.#newGroupingKey = newGroupingKey ?? (() => `idb-op-${++_key}`);
    this.#includeRefinementMode = includeRefinementMode;
  }

  // ── Builder methods ───────────────────────────────────────────────────────

  /** Add a callback or shorthand predicate to a new accessor without mutating this one. */
  where(
    filter: WhereFilter<TContract, ModelName> | WhereCallback<TContract, ModelName> | IdbAllRowsFilter
  ): IdbStoreAccessor<TContract, ModelName, TIncludes, TSelected, true> {
    if (isAllRowsFilter(filter)) return this.#clone<true>({ allRows: true });
    const expr =
      typeof filter === "function"
        ? snapshotFilterExpr(filter(createModelAccessor<TContract, ModelName>()))
        : filterFromObject(this.#contract, this.#modelName, filter);
    // An empty shorthand object lifts to `undefined` — keep the existing
    // filter list untouched so chained `.where({})` calls don't produce noisy
    // AND nodes.
    if (expr === undefined) return this.#clone<true>({});
    if (typeof filter === "function") assertValidFilter(this.#contract, this.#modelName, expr);
    return this.#clone<true>({ filters: [...this.#state.filters, expr] });
  }

  orderBy(
    spec: OrderBySpec<TContract, ModelName>
  ): IdbStoreAccessor<TContract, ModelName, TIncludes, TSelected, TFiltered> {
    return this.#clone({ orderBy: snapshotOrderBy(spec, this.#contract, this.#modelName) });
  }

  limit(n: number): IdbStoreAccessor<TContract, ModelName, TIncludes, TSelected, TFiltered> {
    assertPageArgument("limit", n);
    return this.#clone({ limit: n });
  }

  offset(n: number): IdbStoreAccessor<TContract, ModelName, TIncludes, TSelected, TFiltered> {
    assertPageArgument("offset", n);
    return this.#clone({ offset: n });
  }

  include<K extends ReferenceRelKeys<TContract, ModelName>>(
    relation: K,
    refineFn?: IncludeRefineFn<
      TContract,
      ModelName,
      K,
      IdbIncludeRefinementAccessor<TContract, RelatedModelOf<TContract, ModelName, K>>
    >
  ): IdbStoreAccessor<TContract, ModelName, TIncludes & Record<K, true>, TSelected, TFiltered>;
  include<K extends ReferenceRelKeys<TContract, ModelName>>(
    relation: K,
    refineFn: IncludeRefineFn<TContract, ModelName, K, IdbIncludeScalar>
  ): IdbStoreAccessor<TContract, ModelName, TIncludes & Record<K, "scalar">, TSelected, TFiltered>;
  /** Add a collection or count refinement while preserving this accessor state. */
  include<K extends ReferenceRelKeys<TContract, ModelName>>(
    relation: K,
    refineFn?: IncludeRefineFn<
      TContract,
      ModelName,
      K,
      IdbIncludeRefinementAccessor<TContract, RelatedModelOf<TContract, ModelName, K>> | IdbIncludeScalar
    >
  ): unknown {
    const entry = this.#resolveIncludeEntry(relation, refineFn);
    const newState = mergeAccessorState(this.#state, {
      includes: { ...this.#state.includes, [relation]: entry },
    });
    // The overloads above give the caller the included relations' types; they change nothing at runtime.
    return new IdbStoreAccessorImpl(
      this.#contract,
      this.#modelName,
      this.#executor,
      newState,
      this.#newGroupingKey,
      this.#includeRefinementMode
    );
  }

  /** Narrow scalar output fields while retaining included relations. */
  select<Fields extends FieldTuple<TContract, ModelName>>(
    ...fields: Fields
  ): IdbStoreAccessor<TContract, ModelName, TIncludes, Fields[number], TFiltered> {
    // Runtime is identical; only TSelected narrows. Cast bridges the type-level
    // projection (the clone preserves TIncludes / contract / executor).
    return this.#clone({ selectedFields: fields as readonly string[] }) as unknown as IdbStoreAccessor<
      TContract,
      ModelName,
      TIncludes,
      Fields[number],
      TFiltered
    >;
  }

  // ── Execution methods ─────────────────────────────────────────────────────

  /** Read matching rows, load includes, and project fields before yielding. */
  all(): AsyncIterableResult<SelectedRow<TContract, ModelName, TIncludes, TSelected>> {
    const groupingKey = this.#newGroupingKey();
    // Capture the private fields needed inside the generator. Private names
    // must be accessed on `this`, so we bind the methods to keep them callable
    // without aliasing `this` (no-this-alias).
    const buildScanPlan = this.#buildScanPlan.bind(this);
    const openRead = this.#openRead.bind(this);
    const applyIncludes = this.#applyIncludes.bind(this);
    const projectRows = this.#projectRows.bind(this);
    return new AsyncIterableResult(
      (async function* (): AsyncGenerator<SelectedRow<TContract, ModelName, TIncludes, TSelected>, void, unknown> {
        const read = await openRead();
        let withIncludes: Record<string, unknown>[];
        try {
          const scan = buildScanPlan(groupingKey);
          const rows: Record<string, unknown>[] = [];
          for await (const row of read.executor.query(scan.plan)) {
            rows.push(row);
          }

          // Batch-load any included relations (uses full rows — FK fields intact).
          withIncludes = await applyIncludes(scan.finish(rows), groupingKey, read.executor);
        } catch (error) {
          read.fail();
          throw error;
        }
        await read.finish();

        // Apply any `.select()` projection, then yield.
        for (const row of projectRows(withIncludes)) {
          yield row as SelectedRow<TContract, ModelName, TIncludes, TSelected>;
        }
      })()
    );
  }

  async first(): Promise<SelectedRow<TContract, ModelName, TIncludes, TSelected> | null> {
    return this.limit(1).all().first();
  }

  /** Reduce all filtered rows; query pagination does not constrain aggregates. */
  async aggregate<Spec extends IdbAggregateSpec>(
    fn: (agg: IdbAggregateBuilder<TContract, ModelName>) => Spec
  ): Promise<IdbAggregateResult<Spec>> {
    const spec = fn(createAggregateBuilder<TContract, ModelName>());
    const { fields } = buildCatalog(this.#contract, this.#storeName, this.#modelName);
    assertValidAggregateSpec(spec, "aggregate()", fields);
    const combined = this.#combinedFilterExpr();
    const ast: IdbAggregateAst = {
      kind: "aggregate",
      modelName: this.#modelName,
      aggregates: toAggregateRequests(spec),
      ...(combined !== undefined ? { where: combined } : {}),
    };
    // Like SQL's aggregate, offset/limit don't apply.
    const rows = await this.#materialize(this.#newGroupingKey(), ast);
    return computeAggregateSpec(spec, rows, fields) as IdbAggregateResult<Spec>;
  }

  /** Carry this filter into a grouped accessor whose materialization is owned here. */
  groupBy<Fields extends FieldTuple<TContract, ModelName>>(
    ...fields: Fields
  ): IdbGroupedAccessor<TContract, ModelName, Fields> {
    const combined = this.#combinedFilterExpr();
    const materialize = (ast: IdbQueryAst): Promise<Record<string, unknown>[]> =>
      this.#materialize(this.#newGroupingKey(), ast);
    return createGroupedAccessor<TContract, ModelName, Fields>({
      modelName: this.#modelName,
      by: fields as readonly string[],
      fields: buildCatalog(this.#contract, this.#storeName, this.#modelName).fields,
      where: combined,
      materialize,
    });
  }

  /** Insert one record and return it in the shape this accessor selects. */
  async create(
    data: MutationCreateInput<TContract, ModelName>
  ): Promise<SelectedRow<TContract, ModelName, TIncludes, TSelected>> {
    const [row] = await this.#returnRows(async (executor) => [await this.#createRow(executor, data)]);
    return row!;
  }

  /** Complete and validate one record, using a transaction when relations need checks. */
  async #createRow(
    executor: IdbQueryExecutor,
    data: MutationCreateInput<TContract, ModelName>
  ): Promise<Record<string, unknown>> {
    const record = snapshotJsonFields(this.#contract, this.#modelName, data as Record<string, unknown>);

    if (hasNestedMutationCallbacks(this.#contract, this.#modelName, record)) {
      const row = await executeNestedCreateMutation({
        executor: requireTransactionExecutor(executor),
        contract: this.#contract,
        modelName: this.#modelName,
        data: record,
      });
      return row;
    }

    // Apply defaults before deciding whether foreign keys need checking: a
    // default can fill in a foreign key the caller left out.
    const withDefaults = completeCreateRecord(this.#contract, this.#modelName, record, createMutationDefaultsCache());
    assertEnumValues(this.#contract, this.#modelName, withDefaults);
    assertValidRecord(this.#contract, this.#modelName, "create", withDefaults);
    if (hasScalarFkFields(this.#contract, this.#modelName, withDefaults)) {
      const row = await executeScalarCreateWithFkValidation({
        executor: requireTransactionExecutor(executor),
        contract: this.#contract,
        modelName: this.#modelName,
        data: withDefaults,
      });
      return row;
    }

    const groupingKey = this.#newGroupingKey();
    const meta = this.#planMeta(groupingKey);
    const ast: IdbCreateAst = { kind: "create", modelName: this.#modelName, data: withDefaults };
    const plan: IdbQueryPlan<Record<string, unknown>> = {
      meta,
      ast,
      idbPlan: { meta, kind: "add", storeName: this.#storeName, record: withDefaults },
    };
    // The IDB driver echoes the stored record back as the single result row.
    // Read the result to its end so `activityEnded` reports `succeeded`.
    // Returning early would still call the hook, but with outcome `stopped`.
    const [row] = await executor.query(plan).toArray();
    return row ?? withDefaults;
  }

  /** Resolve a primary key numerically for Decimal fields while retaining its stored spelling. */
  async findUnique(key: KeyType<TContract, ModelName>): Promise<DefaultModelRow<TContract, ModelName> | null> {
    if (!isValidIdbKey(key)) return null;
    const meta = this.#planMeta(this.#newGroupingKey());
    const ast: IdbFindUniqueAst = { kind: "findUnique", modelName: this.#modelName, key };
    const row = await resolveDecimalKey(
      {
        execute: (body) =>
          this.#executor.query<Record<string, unknown>>({ meta, ast, idbPlan: { ...body, meta } }).toArray(),
      },
      this.#contract,
      this.#modelName,
      key
    );
    return row === undefined
      ? null
      : (absentAsNull(this.#contract, this.#modelName)(row) as DefaultModelRow<TContract, ModelName>);
  }

  /** Return a deleted row after applying child actions, or throw `P2025` if it is missing. */
  async delete(key: KeyType<TContract, ModelName>): Promise<SelectedRow<TContract, ModelName, TIncludes, TSelected>> {
    const [row] = await this.#returnRows(async (executor, beforeDelete) => [
      await this.#deleteRow(executor, key, beforeDelete),
    ]);
    return row!;
  }

  async #deleteRow(
    executor: IdbQueryExecutor,
    key: KeyType<TContract, ModelName>,
    beforeDelete: BeforeDelete | undefined
  ): Promise<Record<string, unknown>> {
    if (beforeDelete !== undefined || hasEnforceableChildRelations(this.#contract, this.#modelName)) {
      const row = await executeDeleteWithReferentialActions({
        executor: requireTransactionExecutor(executor),
        contract: this.#contract,
        modelName: this.#modelName,
        key: key as IDBValidKey,
        ...(beforeDelete === undefined ? {} : { beforeDelete }),
      });
      return row;
    }
    const groupingKey = this.#newGroupingKey();
    const meta = this.#planMeta(groupingKey);
    const ast: IdbDeleteAst = { kind: "delete", modelName: this.#modelName, key };
    const plan: IdbQueryPlan<Record<string, unknown>> = {
      meta,
      ast,
      idbPlan: { meta, kind: "delete", storeName: this.#storeName, key: key as IDBValidKey },
    };
    const rows = await executor.query(plan).toArray();
    const row = rows[0];
    if (row === undefined) throw deleteRecordNotFound(this.#modelName);
    return absentAsNull(this.#contract, this.#modelName)(row);
  }

  /** Update the first matching row with scalar or nested relation validation. */
  async updateFirst(
    patch: MutationUpdateInput<TContract, ModelName> | IdbUpdateCallback<TContract, ModelName>
  ): Promise<SelectedRow<TContract, ModelName, TIncludes, TSelected> | null> {
    assertWriteHasCondition(this.#state, this.#modelName, "updateFirst");
    const resolvedUpdates = resolveFieldUpdates(this.#contract, this.#modelName, patch);
    const patchRecord = resolvedUpdates.patch;

    if (hasNestedMutationCallbacks(this.#contract, this.#modelName, patchRecord)) {
      assertRelationUpdateIgnoresNothing(this.#state, this.#modelName);
      const [updated] = await this.#returnRows(async (executor) => {
        const row = await executeNestedUpdateMutation({
          executor: requireTransactionExecutor(executor),
          contract: this.#contract,
          modelName: this.#modelName,
          filters: this.#state.filters,
          data: patchRecord,
        });
        return row ? [row] : [];
      });
      return updated ?? null;
    }

    // A zero-limit update returns before asking the executor for a transaction scope.
    if (this.#state.limit === 0 && this.#executor instanceof OpenTransaction) this.#executor.assertNotEnded();

    // Writes route through the transaction scope, whether or not the patch
    // touches a scalar FK field — same reasoning as `updateAll()` below: the
    // matched row isn't known until the scan-write actually runs (`.where()`
    // filters on ANY field, not just the primary key), and only the
    // transaction-scope path lets the sync interceptor observe that REAL row
    // and key it correctly (`SyncInterceptingTransactionScope#maybeTrack`'s
    // `update`/`scan-write` cases), atomically with the write itself.
    //
    // The previous plan-level fallback here (for patches with no FK field)
    // tried to recover the key by statically inspecting the filter AST
    // instead — which only worked for the narrow case of an equality filter
    // directly on the primary key (`.where({ id })`). Any other filter
    // (`.where({ name: "..." })`, a range, an OR) left the key unresolved,
    // and the outbox event synced with a raw filter tree the server
    // couldn't apply — or, after an earlier fix, was rejected outright with
    // `Unsupported update: filter does not pin "id" by equality`. Routing
    // through the transaction scope unconditionally removes the whole
    // category: the row (and therefore its key) comes from what actually
    // matched, not from re-deriving it from the filter that found it.
    const [updated] = await this.#returnRows(async (executor) => {
      const row = await executeScalarUpdateWithFkValidation({
        executor: requireTransactionExecutor(executor),
        contract: this.#contract,
        modelName: this.#modelName,
        filters: this.#state.filters,
        data: patchRecord,
        operations: resolvedUpdates.operations,
        window: {
          ...(this.#state.orderBy === undefined ? {} : { orderBy: this.#state.orderBy }),
          ...(this.#state.offset === undefined ? {} : { skip: this.#state.offset }),
          ...(this.#state.limit === undefined ? {} : { take: this.#state.limit }),
        },
      });
      return row ? [row] : [];
    });
    return updated ?? null;
  }

  /**
   * Always routes through the transaction scope (`executeBulkUpdateWithFkValidation`),
   * unlike single-row `updateFirst()`'s plan-level fallback for the no-FK-field
   * case. A bulk scan-write's affected row set isn't knowable until it
   * actually runs — going through the transaction scope is what lets the
   * sync interceptor observe the real affected rows and write one outbox
   * event per row (see `SyncInterceptingTransactionScope#maybeTrack`'s
   * `scan-write` case), atomically with the write itself, instead of one
   * event for the whole batch with no way to recover which rows it covered.
   */
  updateAll(
    patch: PatchInput<TContract, ModelName> | IdbUpdateCallback<TContract, ModelName>
  ): AsyncIterableResult<SelectedRow<TContract, ModelName, TIncludes, TSelected>> {
    assertBulkWriteIgnoresNothing(this.#state, this.#modelName, "updateAll");
    assertWriteHasCondition(this.#state, this.#modelName, "updateAll");
    const contract = this.#contract;
    const modelName = this.#modelName;
    const filters = this.#state.filters;
    const resolvedUpdates = resolveFieldUpdates(this.#contract, this.#modelName, patch);
    const patchRecord = resolvedUpdates.patch;
    requireTransactionExecutor(this.#executor);
    const returnRows = this.#returnRows.bind(this);
    return new AsyncIterableResult(
      (async function* (): AsyncGenerator<SelectedRow<TContract, ModelName, TIncludes, TSelected>, void, unknown> {
        yield* await returnRows((executor) =>
          executeBulkUpdateWithFkValidation({
            executor: requireTransactionExecutor(executor),
            contract,
            modelName,
            filters,
            data: patchRecord,
            operations: resolvedUpdates.operations,
          })
        );
      })()
    );
  }

  async updateAndCount(
    patch: PatchInput<TContract, ModelName> | IdbUpdateCallback<TContract, ModelName>
  ): Promise<number> {
    assertBulkWriteIgnoresNothing(this.#state, this.#modelName, "updateAndCount");
    assertWriteHasCondition(this.#state, this.#modelName, "updateAndCount");
    return (await this.#withoutRowShape().updateAll(patch).toArray()).length;
  }

  /** Select and apply the create or update arm inside one transaction. */
  async upsert(args: {
    create: CreateInput<TContract, ModelName>;
    update: PatchInput<TContract, ModelName> | IdbUpdateCallback<TContract, ModelName>;
    where: WhereFilter<TContract, ModelName>;
  }): Promise<SelectedRow<TContract, ModelName, TIncludes, TSelected>> {
    const where = snapshotLookup(args.where as Record<string, unknown>);
    const whereExpr = filterFromObject(this.#contract, this.#modelName, where);
    assertUniqueLookup(buildCatalog(this.#contract, this.#storeName, this.#modelName), where);
    const keyPath = getKeyPath(this.#contract, this.#modelName);
    const meta = this.#planMeta(this.#newGroupingKey());
    const createRecord = snapshotJsonFields(this.#contract, this.#modelName, args.create as Record<string, unknown>);
    const resolvedUpdates = resolveFieldUpdates(this.#contract, this.#modelName, args.update);
    const patchRecord = resolvedUpdates.patch;
    const storeName = this.#storeName;
    requireTransactionExecutor(this.#executor);
    const executionDefaults = this.#contract.execution?.mutations.defaults;

    // Runs the find-then-write in a single readwrite transaction so there is
    // no check-then-act race window — atomicity is needed both for that and
    // for `onUpdate` referential-action enforcement (a multi-store read +
    // write) on the update branch. Mirrors the vendor's single-statement
    // upsert.
    // Defaults are applied here, before store-name collection, rather than
    // inside the transaction: a default can add a field that isn't in the
    // caller's raw data, and if that field is a foreign key or a field that
    // children reference, collecting stores from the raw data would
    // under-declare the transaction's store list. Applying defaults first (a
    // pure function of the data + static contract config, no row read needed)
    // and reusing the result throughout keeps FK checks, enforcement, store
    // collection and the actual write looking at the same values.
    const effectivePatch = applyUpdateDefaults(
      executionDefaults,
      storeName,
      patchRecord,
      createMutationDefaultsCache()
    );
    const createWithDefaults = completeCreateRecord(
      this.#contract,
      this.#modelName,
      createRecord,
      createMutationDefaultsCache()
    );
    assertEnumValues(this.#contract, this.#modelName, effectivePatch);
    assertEnumValues(this.#contract, this.#modelName, createWithDefaults);
    assertValidRecord(this.#contract, this.#modelName, "update", effectivePatch);
    assertValidRecord(this.#contract, this.#modelName, "create", createWithDefaults);
    const { storeNames: onUpdateStoreNames } = collectOnUpdateEnforcementStoreNames(
      this.#contract,
      this.#modelName,
      effectivePatch
    );
    // Either branch may set foreign keys, and which one runs isn't known until
    // the row is looked up, so declare the parent stores both would read.
    const storeNames = [
      ...new Set([
        storeName,
        ...onUpdateStoreNames,
        ...collectScalarFkStoreNames(this.#contract, this.#modelName, createWithDefaults),
        ...collectScalarFkStoreNames(this.#contract, this.#modelName, effectivePatch),
      ]),
    ];
    const [row] = await this.#returnRows((executor) =>
      withMutationScope(requireTransactionExecutor(executor), storeNames, async (scope) => {
        const found = await readMutationRows(scope, this.#contract, this.#modelName, whereExpr, 1);
        const existing = found[0];
        if (existing === undefined) {
          await validateScalarFks(scope, this.#contract, this.#modelName, createWithDefaults);
          const rows = await scope.execute({ meta, kind: "add", storeName, record: createWithDefaults });
          return [rows[0] ?? createWithDefaults];
        }
        const rowPatch = applyFieldUpdates(
          this.#contract,
          this.#modelName,
          { patch: effectivePatch, operations: resolvedUpdates.operations },
          existing
        );
        assertEnumValues(this.#contract, this.#modelName, rowPatch);
        assertValidRecord(this.#contract, this.#modelName, "update", rowPatch);
        const key = extractKeyFromRow(existing, keyPath);
        const rows = await scope.execute({ meta, kind: "update", storeName, key, patch: rowPatch });
        await applyOnUpdateActions(scope, this.#contract, this.#modelName, [{ oldRow: existing, patch: rowPatch }]);
        return [absentAsNull(this.#contract, this.#modelName)(rows[0] ?? existing)];
      })
    );
    return row!;
  }

  /** Complete a batch with shared query defaults and insert it atomically. */
  createAll(
    data: CreateInput<TContract, ModelName>[]
  ): AsyncIterableResult<SelectedRow<TContract, ModelName, TIncludes, TSelected>> {
    // One shared cache for the whole batch — every row in a single createAll()
    // call gets the same generated `now()` timestamp, matching
    // SQL's 'query'-stability semantics for the same generator. Defaults are
    // applied before deciding whether foreign keys need checking, because a
    // default can fill in a foreign key.
    const defaultsCache = createMutationDefaultsCache();
    const records = data.map((d) =>
      completeCreateRecord(
        this.#contract,
        this.#modelName,
        snapshotJsonFields(this.#contract, this.#modelName, d as Record<string, unknown>),
        defaultsCache
      )
    );
    const returnRows = this.#returnRows.bind(this);
    if (records.some((row) => hasScalarFkFields(this.#contract, this.#modelName, row))) {
      requireTransactionExecutor(this.#executor);
      const contract = this.#contract;
      const modelName = this.#modelName;
      return new AsyncIterableResult(
        (async function* (): AsyncGenerator<SelectedRow<TContract, ModelName, TIncludes, TSelected>, void, unknown> {
          yield* await returnRows((executor) =>
            executeScalarCreateAllWithFkValidation({
              executor: requireTransactionExecutor(executor),
              contract,
              modelName,
              data: records,
            })
          );
        })()
      );
    }
    const groupingKey = this.#newGroupingKey();
    const meta = this.#planMeta(groupingKey);
    const ast: IdbCreateAllAst = { kind: "createAll", modelName: this.#modelName, data: records };
    const plan: IdbQueryPlan<Record<string, unknown>> = {
      meta,
      ast,
      idbPlan: {
        meta,
        kind: "batch",
        storeNames: [this.#storeName],
        ops: records.map((record) => ({ meta, kind: "add" as const, storeName: this.#storeName, record })),
      },
    };
    const contract = this.#contract;
    const modelName = this.#modelName;
    type Returned = SelectedRow<TContract, ModelName, TIncludes, TSelected>;
    const hasIncludes = Object.keys(this.#state.includes).length > 0;
    const executorQuery = this.#executor.query.bind(this.#executor);
    const projectRows = this.#projectRows.bind(this);
    return new AsyncIterableResult(
      (async function* (): AsyncGenerator<Returned, void, unknown> {
        // The foreign-key path above checks enums per row in `insertSingleRow`.
        for (const record of records) {
          assertEnumValues(contract, modelName, record);
          assertValidRecord(contract, modelName, "create", record);
        }
        if (hasIncludes) {
          yield* await returnRows((executor) => executor.query(plan).toArray());
          return;
        }
        for await (const row of executorQuery(plan)) yield* projectRows([row]) as Returned[];
      })()
    );
  }

  async createAndCount(data: CreateInput<TContract, ModelName>[]): Promise<number> {
    return (await this.#withoutRowShape().createAll(data).toArray()).length;
  }

  /**
   * Always routes through the transaction scope (`executeDeleteAllWithReferentialActions`),
   * not just when there are enforceable child relations to cascade — that
   * function already handles the no-relations case correctly (an empty
   * relation list is a no-op loop), and going through it unconditionally is
   * what lets the sync interceptor's transaction-scope tracking write one
   * outbox event per actually-deleted row instead of one lump event for
   * the whole batch with no way to know which rows it covered. See
   * `updateAll()`'s doc comment for the same reasoning.
   */
  deleteAll(): AsyncIterableResult<SelectedRow<TContract, ModelName, TIncludes, TSelected>> {
    assertBulkWriteIgnoresNothing(this.#state, this.#modelName, "deleteAll");
    assertWriteHasCondition(this.#state, this.#modelName, "deleteAll");
    const combined = this.#combinedFilterExpr();
    const contract = this.#contract;
    const modelName = this.#modelName;
    requireTransactionExecutor(this.#executor);
    const returnRows = this.#returnRows.bind(this);
    return new AsyncIterableResult(
      (async function* (): AsyncGenerator<SelectedRow<TContract, ModelName, TIncludes, TSelected>, void, unknown> {
        yield* await returnRows((executor, beforeDelete) =>
          executeDeleteAllWithReferentialActions({
            executor: requireTransactionExecutor(executor),
            contract,
            modelName,
            ...(combined === undefined ? {} : { where: combined }),
            ...(beforeDelete === undefined ? {} : { beforeDelete }),
          })
        );
      })()
    );
  }

  async deleteAndCount(): Promise<number> {
    assertBulkWriteIgnoresNothing(this.#state, this.#modelName, "deleteAndCount");
    assertWriteHasCondition(this.#state, this.#modelName, "deleteAndCount");
    return (await this.#withoutRowShape().deleteAll().toArray()).length;
  }

  /** Return an include-count descriptor during refinement, or execute a top-level count. */
  count(): Promise<number> {
    if (this.#includeRefinementMode) {
      // Inside an include() refinement, count() is a scalar-include marker that
      // include() consumes synchronously — not the async terminal below. The
      // IdbIncludeRefinementAccessor type surfaces the IdbIncludeScalar return;
      // this cast bridges count()'s dual runtime role.
      return createIncludeScalar(this.#state) as unknown as Promise<number>;
    }
    return this.#countTerminal();
  }

  // ── Private helpers ───────────────────────────────────────────────────────

  /** Count this filtered page through the planner, without applying select or include. */
  async #countTerminal(): Promise<number> {
    const combined = this.#combinedFilterExpr();
    const { offset: skip, limit: take } = this.#state;
    // Ordering never changes how many rows match, so the request omits it.
    const request: RowsRequest = {
      ...(combined === undefined ? {} : { where: combined }),
      ...(skip === undefined ? {} : { skip }),
      ...(take === undefined ? {} : { take }),
    };
    const meta = this.#planMeta(this.#newGroupingKey());
    const catalog = buildCatalog(this.#contract, this.#storeName, this.#modelName);
    const lowered = lowerCount(catalog, planQuery(catalog, request), meta, request);
    // Middleware sees a `count` AST, not the plan that answers it.
    const ast: IdbCountAst = {
      kind: "count",
      modelName: this.#modelName,
      ...(combined !== undefined ? { where: combined } : {}),
    };
    const rows = await this.#executor.query<Record<string, unknown>>({ meta, ast, idbPlan: lowered.idbPlan }).toArray();
    return lowered.finish(rows);
  }

  /**
   * Resolve an `include()` argument pair into an {@link IncludeEntry}: run the
   * optional refinement against a fresh refinement-mode child accessor, then
   * classify the result as a scalar count or a refined collection.
   */
  #resolveIncludeEntry(relation: string, refineFn: ((collection: never) => unknown) | undefined): IncludeEntry {
    if (refineFn === undefined) {
      return { kind: "collection", state: emptyAccessorState() };
    }

    const rel = getRelation(this.#contract, this.#modelName, relation);
    const relatedModelName = rel?.to.model ?? relation;
    const child = new IdbStoreAccessorImpl(
      this.#contract,
      relatedModelName,
      this.#executor,
      emptyAccessorState(),
      this.#newGroupingKey,
      /* includeRefinementMode */ true
    );

    const refined = (refineFn as (c: unknown) => unknown)(child);

    if (isIncludeScalar(refined)) {
      if (rel !== undefined && rel.cardinality !== "1:N") {
        throw new Error(`include('${relation}'): count() is only supported for to-many (1:N) relations`);
      }
      return { kind: "scalar", fn: refined.fn, state: refined.state };
    }

    // Cross-instance private access is allowed within the class body.
    if (refined instanceof IdbStoreAccessorImpl) {
      return { kind: "collection", state: refined.#state };
    }

    throw new Error(
      `include('${relation}') refinement must return the collection (for where/orderBy/limit/offset) or a count() selector`
    );
  }

  /**
   * Materialise all rows matching the accumulated filters with no pagination —
   * used by `aggregate()` / `groupBy()`. The supplied `ast` is attached to the
   * row plan so middleware can observe the aggregate intent.
   */
  async #materialize(groupingKey: string, ast: IdbQueryAst): Promise<Record<string, unknown>[]> {
    const combined = this.#combinedFilterExpr();
    const meta = this.#planMeta(groupingKey);
    const lowered = this.#lowerRows(meta, { ...(combined === undefined ? {} : { where: combined }) });
    const rows = await this.#executor.query<Record<string, unknown>>({ meta, ast, idbPlan: lowered.idbPlan }).toArray();
    return lowered.finish(rows);
  }

  #lowerRows(meta: PlanMeta, request: RowsRequest): LoweredRows {
    const catalog = buildCatalog(this.#contract, this.#storeName, this.#modelName);
    return lowerRows(catalog, planQuery(catalog, request), meta, request);
  }

  /** Pair the query intent with its planned driver operation and result shaping. */
  #buildScanPlan(groupingKey: string): { plan: IdbQueryPlan<Record<string, unknown>>; finish: LoweredRows["finish"] } {
    const combined = this.#combinedFilterExpr();
    const meta = this.#planMeta(groupingKey);
    const ast: IdbFindManyAst = {
      kind: "findMany",
      modelName: this.#modelName,
      ...(combined !== undefined ? { where: combined } : {}),
      ...(this.#state.orderBy !== undefined ? { orderBy: this.#state.orderBy } : {}),
      ...(this.#state.offset !== undefined ? { skip: this.#state.offset } : {}),
      ...(this.#state.limit !== undefined ? { take: this.#state.limit } : {}),
    };
    const lowered = this.#lowerRows(meta, ast);
    return { plan: { meta, ast, idbPlan: lowered.idbPlan }, finish: lowered.finish };
  }

  /**
   * Combine all accumulated filter expressions with AND.
   *
   * Returns `undefined` when no filter has been installed so the planner sees
   * an unfiltered request. Delegates to the shared {@link combineFilterExprs}.
   */
  #combinedFilterExpr(): IdbFilterExpr | undefined {
    return combineFilterExprs(this.#state.filters);
  }

  /**
   * Runs a write and returns its rows in the shape `select()` and `include()` ask for, as a read does.
   *
   * With `include()`, the relations are loaded in the write's transaction. The rows of a create or update are
   * read again first, because a referential action of the same write can change them. A delete passes the
   * rows it is about to remove to `beforeDelete`, which loads their relations while they still exist.
   */
  async #returnRows(
    write: (executor: IdbQueryExecutor, beforeDelete?: BeforeDelete) => Promise<Record<string, unknown>[]>
  ): Promise<SelectedRow<TContract, ModelName, TIncludes, TSelected>[]> {
    type Returned = SelectedRow<TContract, ModelName, TIncludes, TSelected>[];
    const relNames = Object.keys(this.#state.includes);
    if (relNames.length === 0) return this.#projectRows(await write(this.#executor)) as Returned;

    if (this.#executor instanceof OpenTransaction) this.#executor.assertNotEnded();
    const contract = this.#contract;
    const modelName = this.#modelName;
    const meta = makePlanMeta(contract);
    const held = new HeldTransactionExecutor(
      requireTransactionExecutor(this.#executor),
      storeNamesForRead(contract, modelName, relNames),
      meta
    );
    const load = async (scope: OpenTransaction, rows: Record<string, unknown>[]) =>
      this.#applyIncludes(rows.map(absentAsNull(contract, modelName)), this.#newGroupingKey(), scope);
    try {
      let deleted: Record<string, unknown>[] | undefined;
      let rows = await write(held, async (found) => {
        deleted = await load(await held.transaction([this.#storeName]), found);
      });
      if (deleted !== undefined) {
        rows = deleted;
      } else if (rows.length > 0) {
        const scope = await held.transaction([this.#storeName]);
        const keyPath = getKeyPath(contract, modelName);
        const current: Record<string, unknown>[] = [];
        for (const row of rows) {
          const key = extractKeyFromRow(row, keyPath);
          const [stored] = await scope.execute({ meta, kind: "key-get", storeName: this.#storeName, key });
          current.push(stored ?? row);
        }
        rows = await load(scope, current);
      }
      await held.commit();
      return this.#projectRows(rows) as Returned;
    } catch (error) {
      held.rollback();
      throw error;
    }
  }

  /** This accessor without `select()` and `include()`, for writes that only return a count. */
  #withoutRowShape(): IdbStoreAccessorImpl<TContract, ModelName> {
    const { selectedFields: _selected, ...state } = this.#state;
    return new IdbStoreAccessorImpl(
      this.#contract,
      this.#modelName,
      this.#executor,
      { ...state, includes: {} },
      this.#newGroupingKey
    );
  }

  /**
   * Choose the executor for one read. A read with includes runs in one read-only transaction over the model's store
   * and every included store, so a write can't commit between reading the parent rows and reading their relations.
   * Inside `db.transaction()`, the executor hands back the open transaction, so the read joins it. A read without
   * includes, or an executor that can't open transactions, uses the executor directly.
   */
  async #openRead(): Promise<{ executor: IdbQueryExecutor; finish(): Promise<void>; fail(): void }> {
    const executor = this.#executor;
    const relNames = Object.keys(this.#state.includes);
    if (
      relNames.length === 0 ||
      typeof (executor as Partial<IdbQueryExecutorWithTransaction>).transaction !== "function"
    ) {
      return { executor, finish: async () => {}, fail: () => {} };
    }
    const storeNames = storeNamesForRead(this.#contract, this.#modelName, relNames);
    const scope = await requireTransactionExecutor(executor).transaction(storeNames, "readonly");
    const reader =
      scope instanceof OpenTransaction ? scope : new OpenTransaction(scope, storeNames, makePlanMeta(this.#contract));
    return { executor: reader, finish: () => scope.commit(), fail: () => scope.rollback() };
  }

  /** Batch-load each requested relation using the unprojected parent rows. */
  async #applyIncludes(
    rows: Record<string, unknown>[],
    groupingKey: string,
    executor: IdbQueryExecutor
  ): Promise<Record<string, unknown>[]> {
    const relNames = Object.keys(this.#state.includes);
    if (relNames.length === 0) return rows;
    let result = rows;
    for (const relName of relNames) {
      const entry = this.#state.includes[relName]!;
      result = await loadRelation(relName, entry, result, this.#contract, this.#modelName, executor, groupingKey);
    }
    return result;
  }

  /**
   * Apply a `.select()` projection (if any) to materialised rows. Keeps the
   * selected scalar fields plus every included relation key (which `include()`
   * attached during {@link #applyIncludes}); a no-op when nothing is selected.
   */
  #projectRows(rows: Record<string, unknown>[]): Record<string, unknown>[] {
    const selected = this.#state.selectedFields;
    if (selected === undefined) return rows;
    const keep = [...selected, ...Object.keys(this.#state.includes)];
    return rows.map((row) => {
      const out: Record<string, unknown> = {};
      for (const field of keep) {
        if (field in row) out[field] = row[field];
      }
      return out;
    });
  }

  /** Attach the contract hash and grouping key shared by this operation. */
  #planMeta(groupingKey: string): PlanMeta {
    return {
      target: "idb",
      storageHash: this.#contract.storage.storageHash,
      lane: "idb-orm",
      annotations: { groupingKey },
    };
  }

  /** Preserve shared runtime wiring while replacing only the accessor state. */
  #clone<TNextFiltered extends boolean = TFiltered>(
    overrides: Partial<IdbAccessorState>
  ): IdbStoreAccessorImpl<TContract, ModelName, TIncludes, TSelected, TNextFiltered> {
    return new IdbStoreAccessorImpl(
      this.#contract,
      this.#modelName,
      this.#executor,
      mergeAccessorState(this.#state, overrides),
      this.#newGroupingKey,
      this.#includeRefinementMode
    );
  }
}
