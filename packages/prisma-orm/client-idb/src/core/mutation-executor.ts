/**
 * IDB nested-write executor.
 *
 * IDB adaptation of `sql-orm-client/mutation-executor.ts`. Key differences
 * from the SQL vendor:
 *
 * - No column/field mapping — IDB field names ARE the storage keys.
 * - `applyCreateDefaults`/`applyUpdateDefaults` (`mutation-defaults.ts`) fill
 *   in every generator id `contract.execution.mutations.defaults` declares
 *   (see `IdbMutationDefaultGeneratorId`) — IDB has no server-rendered
 *   defaults, so this always runs client-side, unlike SQL's storage-plane
 *   `ColumnDefault`.
 * - `insertSingleRow` → `scope.execute({ kind: "add", ... })`.
 * - Mutation lookups use the query planner and reapply the full filter.
 *   IDB allows reads inside a readwrite transaction; the transaction scope accepts
 *   all `IdbAtomicPlan` types including `cursor-scan`.
 * - Child-owned `connect` → `scope.execute({ kind: "scan-write", write: "put-merged", ... })`.
 *   IDB has no UPDATE SET WHERE, so we use the scan-write plan with a filter closure.
 * - `connect()` for parent-owned (N:1) relations throws if the referenced row is not
 *   found — this checks that the connected parent exists.
 * - Recursive nesting (nested writes inside nested writes) is not supported and throws.
 *
 * All multi-store writes are wrapped in a single `withMutationScope` call that opens
 * one IDB transaction spanning all required stores, per ADR 007.
 */

import { applyFieldUpdates, type IdbFieldOperation } from "./field-updates";
import type { PlanMeta } from "@prisma/orm-framework/contract/types";
import type { ContractReferenceRelation } from "@prisma/orm-framework/contract/types";
import { domainModelsAtDefaultNamespace } from "@prisma/orm-framework/contract/types";
import type { IdbAtomicPlan, IdbPlanBody, IdbRowFilter } from "@prisma-idb/driver-idb/runtime";
import { IdbExecuteError } from "@prisma-idb/driver-idb/runtime";
import { andExpr, fieldFilter, shorthandToFilterExpr } from "@prisma-idb/adapter-idb/runtime";
import { assertKnownFilterFields } from "./filter-fields";
import { hasOrderBy } from "./store-state";
import type { IdbFilterExpr } from "@prisma-idb/adapter-idb/runtime";
import type { IdbForeignKeyStorage, IdbReferentialAction } from "@prisma-idb/target-idb/pack";
import type { IdbQueryExecutor } from "./executor";
import { assertEnumValues } from "./enum-validation";
import { assertValidRecord } from "./record-validation";
import { deleteRecordNotFound } from "./record-not-found";
import {
  applyUpdateDefaults,
  updateDefaultsVaryByRow,
  completeCreateRecord,
  createMutationDefaultsCache,
  type MutationDefaultsCache,
} from "./mutation-defaults";
import { absentAsNull, fieldValueToken, snapshotJsonFields } from "@prisma-idb/target-idb/runtime";
import { buildCatalog, type CatalogSource } from "./planner/catalog";
import {
  decimalFields,
  decimalPositions,
  DeletedRows,
  orderDeleteSteps,
  PendingPatches,
  rowMatchesValues,
  StoredUniqueEntries,
  touchedUniqueSecondaryIndexes,
  type DeletePlan,
} from "./delete-plan";
import { fieldValueChanged, preserveDecimalKeySpelling } from "./decimal-identity";
import { lowerExists, lowerRows, lowerWrite, type RowsRequest, type WriteRequest } from "./planner/lower";
import { planQuery } from "./planner/plan";
import { withMutationScope, type IdbQueryExecutorWithTransaction } from "./mutation-scope";
import { createRelationMutator, isRelationMutationCallback, isRelationMutationDescriptor } from "./relation-mutator";
import {
  type IdbContract,
  type IdbRelationMutation,
  type IdbRelationMutator,
  type MutationCreateInput,
  type MutationUpdateInput,
  extractKeyFromRow,
  getKeyPath,
  getStoreName,
  keyEquals,
  keyToken,
} from "./types";
import { keyPathFields } from "@prisma-idb/target-idb/pack";
import type { IdbTransactionScope } from "@prisma-idb/driver-idb/runtime";

// ── Internal types ─────────────────────────────────────────────────────────────

/** The store and join fields needed to execute a reference relation. */
interface RelationDefinition {
  readonly relationName: string;
  readonly relatedModelName: string;
  readonly relatedStoreName: string;
  readonly cardinality: string | undefined;
  readonly localFields: readonly string[];
  readonly targetFields: readonly string[];
}

type ParsedRelationOperation =
  | Extract<IdbRelationMutation<IdbContract, string>, { kind: "create" }>
  | { readonly kind: "connect" | "disconnect"; readonly criteria: readonly IdbFilterExpr[] };

/** A relation paired with the operation and filters prepared from its callback. */
interface ParsedRelationMutation {
  readonly relation: RelationDefinition;
  readonly mutation: ParsedRelationOperation;
}

/** Scalar write data separated from relation mutation descriptors. */
interface ParsedMutationInput {
  readonly scalarData: Record<string, unknown>;
  readonly relationMutations: readonly ParsedRelationMutation[];
}

// ── Plan meta helpers ─────────────────────────────────────────────────────────

/** Plan metadata for the raw plans the mutation executor issues itself, outside any accessor's grouping key. */
export function makePlanMeta(contract: IdbContract): PlanMeta {
  return {
    target: "idb",
    storageHash: contract.storage.storageHash,
    lane: "idb-mutation-executor",
    annotations: { groupingKey: "nested" },
  };
}

// ── Relation definition resolution (cached) ──────────────────────────────────

const relationDefsCache = new WeakMap<object, Map<string, RelationDefinition[]>>();

/** Cache reference-relation metadata by contract identity and model. */
function getRelationDefinitions(contract: IdbContract, modelName: string): RelationDefinition[] {
  let perContract = relationDefsCache.get(contract);
  if (!perContract) {
    perContract = new Map();
    relationDefsCache.set(contract, perContract);
  }

  const cached = perContract.get(modelName);
  if (cached) return cached;

  const model = domainModelsAtDefaultNamespace(contract.domain)[modelName];
  if (!model) {
    perContract.set(modelName, []);
    return [];
  }

  const defs: RelationDefinition[] = [];
  for (const [relationName, rawRelation] of Object.entries(model.relations)) {
    if (!rawRelation || typeof rawRelation !== "object" || !("on" in rawRelation)) continue;

    const relation = rawRelation as ContractReferenceRelation;
    // `relation.to` is a CrossReference `{ namespace, model }`.
    const relatedModelName = relation.to.model;
    const relatedStoreName = getStoreName(contract, relatedModelName);
    defs.push({
      relationName,
      relatedModelName,
      relatedStoreName,
      cardinality: relation.cardinality,
      localFields: relation.on.localFields,
      targetFields: relation.on.targetFields,
    });
  }

  perContract.set(modelName, defs);
  return defs;
}

// ── Public helpers ────────────────────────────────────────────────────────────

/**
 * Returns true if `data` contains at least one field that is both a known
 * relation name for `modelName` and a function (a mutation callback).
 */
export function hasNestedMutationCallbacks(
  contract: IdbContract,
  modelName: string,
  data: Record<string, unknown>
): boolean {
  const relationNames = new Set(getRelationDefinitions(contract, modelName).map((r) => r.relationName));
  for (const [fieldName, value] of Object.entries(data)) {
    if (relationNames.has(fieldName) && isRelationMutationCallback(value)) return true;
  }
  return false;
}

/**
 * Guards that the executor supports multi-store transactions.
 * Throws a clear error if `transaction()` is not available — the user must
 * use IdbRuntime (createIdbRuntime / createAutoMigratingIdbClient) rather than
 * a plain IdbQueryExecutor stub.
 */
export function requireTransactionExecutor(executor: IdbQueryExecutor): IdbQueryExecutorWithTransaction {
  if (typeof (executor as IdbQueryExecutorWithTransaction).transaction !== "function") {
    throw new Error(
      "This operation requires an executor with transaction support (nested relation writes, " +
        "FK-validated create/update, and referential-action delete all need it). " +
        "Use IdbRuntime (createIdbRuntime or createAutoMigratingIdbClient) instead of a plain IdbQueryExecutor."
    );
  }
  return executor as IdbQueryExecutorWithTransaction;
}

// ── Entry points ──────────────────────────────────────────────────────────────

/** Create a parent and its nested related rows in one transaction. */
export async function executeNestedCreateMutation(options: {
  executor: IdbQueryExecutorWithTransaction;
  contract: IdbContract;
  modelName: string;
  data: MutationCreateInput<IdbContract, string>;
}): Promise<Record<string, unknown>> {
  const { executor, contract, modelName, data } = options;
  const parsed = parseMutationInput(contract, modelName, data as Record<string, unknown>, "create");
  const storeNames = collectStoreNames(contract, modelName, parsed, "create");
  const defaultsCache = createMutationDefaultsCache();
  return withMutationScope(executor, storeNames, (scope) =>
    createGraph(scope, contract, modelName, parsed, defaultsCache)
  );
}

/** Update the first filtered parent and its nested relations in one transaction. */
export async function executeNestedUpdateMutation(options: {
  executor: IdbQueryExecutorWithTransaction;
  contract: IdbContract;
  modelName: string;
  filters: readonly IdbFilterExpr[];
  data: MutationUpdateInput<IdbContract, string>;
}): Promise<Record<string, unknown> | null> {
  const { executor, contract, modelName, filters, data } = options;
  const parsed = parseMutationInput(contract, modelName, data as Record<string, unknown>, "update");
  const storeNames = collectStoreNames(contract, modelName, parsed, "update");
  const defaultsCache = createMutationDefaultsCache();
  return withMutationScope(executor, storeNames, (scope) =>
    updateFirstGraph(scope, contract, modelName, filters, parsed, defaultsCache)
  );
}

// ── Store name collection ─────────────────────────────────────────────────────

/**
 * Every store a nested write may touch: the model's own store, each related
 * store a relation callback writes to, and the parent stores that foreign-key
 * checks read, for the model and for each related model. An update also
 * declares the stores its `onUpdate` referential actions may touch.
 *
 * Parent stores are declared for every foreign key, not only the ones `data`
 * sets, because a nested write can set foreign keys through `connect()` or
 * through a default.
 */
function collectStoreNames(
  contract: IdbContract,
  modelName: string,
  parsed: ParsedMutationInput,
  kind: "create" | "update"
): string[] {
  const stores = new Set([getStoreName(contract, modelName), ...fkParentStoreNames(contract, modelName)]);
  for (const { relation } of parsed.relationMutations) {
    stores.add(relation.relatedStoreName);
    for (const store of fkParentStoreNames(contract, relation.relatedModelName)) stores.add(store);
    // Connect and disconnect can also write onUpdate defaults on the children.
    if (!isChildEnforcementRelation(contract, modelName, relation)) continue;
    const childPatch = applyUpdateDefaults(
      contract.execution?.mutations.defaults,
      relation.relatedStoreName,
      Object.fromEntries(relation.targetFields.map((field) => [field, null])),
      createMutationDefaultsCache()
    );
    for (const store of collectOnUpdateEnforcementStoreNames(contract, relation.relatedModelName, childPatch)
      .storeNames) {
      stores.add(store);
    }
  }
  if (kind === "update") {
    const patch = applyUpdateDefaults(
      contract.execution?.mutations.defaults,
      getStoreName(contract, modelName),
      parsed.scalarData,
      createMutationDefaultsCache()
    );
    for (const store of collectOnUpdateEnforcementStoreNames(contract, modelName, patch).storeNames) stores.add(store);
  }
  return [...stores];
}

/** The stores of every parent `modelName` has a foreign key to. */
function fkParentStoreNames(contract: IdbContract, modelName: string): string[] {
  return getRelationDefinitions(contract, modelName)
    .filter((def) => def.cardinality === "N:1")
    .map((def) => def.relatedStoreName);
}

// ── Graph operations ──────────────────────────────────────────────────────────

/** Resolve parent-owned references before inserting the parent, then write its children. */
async function createGraph(
  scope: IdbTransactionScope,
  contract: IdbContract,
  modelName: string,
  parsed: ParsedMutationInput,
  defaultsCache: MutationDefaultsCache
): Promise<Record<string, unknown>> {
  const { parentOwned, childOwned } = partitionByOwnership(parsed.relationMutations);

  const scalarData = { ...parsed.scalarData };

  for (const item of parentOwned) {
    await applyParentOwnedMutation(scope, contract, scalarData, item.relation, item.mutation, defaultsCache);
  }

  const parentRow = await insertSingleRow(scope, contract, modelName, scalarData, defaultsCache);

  for (const item of childOwned) {
    await applyChildOwnedMutation(scope, contract, modelName, parentRow, item.relation, item.mutation, defaultsCache);
  }

  return parentRow;
}

/** Read the parent before resolving relation mutations and validating its scalar patch. */
async function updateFirstGraph(
  scope: IdbTransactionScope,
  contract: IdbContract,
  modelName: string,
  filters: readonly IdbFilterExpr[],
  parsed: ParsedMutationInput,
  defaultsCache: MutationDefaultsCache
): Promise<Record<string, unknown> | null> {
  const existingRow = await findFirstByFilters(scope, contract, modelName, filters);
  if (!existingRow) return null;

  const { parentOwned, childOwned } = partitionByOwnership(parsed.relationMutations);

  const scalarData = { ...parsed.scalarData };

  for (const item of parentOwned) {
    await applyParentOwnedMutation(scope, contract, scalarData, item.relation, item.mutation, defaultsCache);
  }

  let parentRow = existingRow;

  if (Object.keys(scalarData).length > 0) {
    const storeName = getStoreName(contract, modelName);
    const keyPath = getKeyPath(contract, modelName);
    const key = extractKeyFromRow(existingRow, keyPath);
    const meta = makePlanMeta(contract);
    const patch = applyUpdateDefaults(contract.execution?.mutations.defaults, storeName, scalarData, defaultsCache);
    assertEnumValues(contract, modelName, patch);
    assertValidRecord(contract, modelName, "update", patch);
    await validateScalarFks(scope, contract, modelName, patch, existingRow);
    await applyReferentialActionsForRowOnUpdate(scope, contract, modelName, existingRow, patch);
    const rows = await scope.execute({ meta, kind: "update", storeName, key, patch });
    const updated = rows[0];
    if (updated) parentRow = absentAsNull(contract, modelName)(updated);
  }

  for (const item of childOwned) {
    await applyChildOwnedMutation(scope, contract, modelName, parentRow, item.relation, item.mutation, defaultsCache);
  }

  return parentRow;
}

// ── Input parsing ─────────────────────────────────────────────────────────────

/** Separate scalar values from validated relation callback results. */
function parseMutationInput(
  contract: IdbContract,
  modelName: string,
  input: Record<string, unknown>,
  kind: "create" | "update"
): ParsedMutationInput {
  const scalarData: Record<string, unknown> = {};
  const relationDefs = new Map(getRelationDefinitions(contract, modelName).map((r) => [r.relationName, r]));
  const relationMutations: ParsedRelationMutation[] = [];

  for (const [fieldName, value] of Object.entries(input)) {
    const relation = relationDefs.get(fieldName);
    if (!relation) {
      scalarData[fieldName] = value;
      continue;
    }

    if (!isRelationMutationCallback(value)) {
      throw new Error(`Relation field "${fieldName}" on model "${modelName}" expects a mutator callback`);
    }

    const mutator = createRelationMutator<IdbContract, string>();
    const mutation = value(mutator as IdbRelationMutator<IdbContract, string>);
    if (!isRelationMutationDescriptor(mutation)) {
      throw new Error(`Relation field "${fieldName}" on model "${modelName}" returned an invalid mutation descriptor`);
    }

    if (kind === "create" && mutation.kind === "disconnect") {
      throw new Error("disconnect() is only supported in update() nested mutations");
    }
    if (relation.cardinality === "M:N") throw new Error("M:N nested mutations are not supported");
    relationMutations.push({ relation, mutation: prepareRelationOperation(contract, relation, mutation) });
  }

  return { scalarData, relationMutations };
}

/** Prepare and validate the filters used by the relation write. */
function prepareRelationOperation(
  contract: IdbContract,
  relation: RelationDefinition,
  mutation: IdbRelationMutation<IdbContract, string>
): ParsedRelationOperation {
  if (mutation.kind === "create") {
    return {
      kind: "create",
      data: mutation.data.map((data) => snapshotJsonFields(contract, relation.relatedModelName, data)),
    };
  }
  const { kind } = mutation;
  const parentOwned = relation.cardinality === "N:1";
  if (parentOwned && kind === "disconnect") return { kind, criteria: [] };

  let criteria = kind === "disconnect" ? (mutation.criteria ?? []) : mutation.criteria;
  const operation = `${kind}() nested mutation for relation "${relation.relationName}"`;
  if (parentOwned) {
    const first = criteria[0];
    if (first === undefined) throw new Error(`${operation} requires a criterion`);
    criteria = [first];
  }

  const filters: IdbFilterExpr[] = [];
  for (const criterion of criteria) {
    const filter = shorthandToFilterExpr(criterion);
    if (filter === undefined) throw new Error(`${operation} requires a non-empty criterion`);
    assertKnownFilterFields(contract, relation.relatedModelName, filter);
    filters.push(filter);
  }
  return { kind, criteria: filters };
}

// ── Ownership partitioning ────────────────────────────────────────────────────

/** Separate relations whose foreign keys belong to the parent from those owned by children. */
function partitionByOwnership(mutations: readonly ParsedRelationMutation[]): {
  parentOwned: ParsedRelationMutation[];
  childOwned: ParsedRelationMutation[];
} {
  const parentOwned: ParsedRelationMutation[] = [];
  const childOwned: ParsedRelationMutation[] = [];

  for (const item of mutations) {
    if (item.relation.cardinality === "N:1") {
      parentOwned.push(item);
      continue;
    }
    childOwned.push(item);
  }

  return { parentOwned, childOwned };
}

// ── Parent-owned (N:1) mutations ──────────────────────────────────────────────

/** Resolve a to-one mutation into scalar foreign-key values on the parent. */
async function applyParentOwnedMutation(
  scope: IdbTransactionScope,
  contract: IdbContract,
  scalarData: Record<string, unknown>,
  relation: RelationDefinition,
  mutation: ParsedRelationOperation,
  defaultsCache: MutationDefaultsCache
): Promise<void> {
  if (mutation.kind === "disconnect") {
    for (const localField of relation.localFields) {
      scalarData[localField] = null;
    }
    return;
  }

  if (mutation.kind === "create") {
    const row = mutation.data[0] as Record<string, unknown> | undefined;
    if (!row) {
      throw new Error(`create() nested mutation for relation "${relation.relationName}" requires data`);
    }
    // Recursive nesting is not supported — the nested record must
    // be a plain scalar create, not itself a nested mutation.
    const relatedRow = await insertSingleRow(scope, contract, relation.relatedModelName, row, defaultsCache);
    copyRelatedValuesToParent(relation, scalarData, relatedRow);
    return;
  }

  // Preparation keeps the first criterion for a parent-owned connect.
  const [relatedRow] = await readMutationRows(scope, contract, relation.relatedModelName, mutation.criteria[0]!, 1);
  if (!relatedRow) {
    throw new Error(`connect() nested mutation for relation "${relation.relationName}" did not find a matching row`);
  }
  copyRelatedValuesToParent(relation, scalarData, relatedRow);
}

/** Copy each referenced value into the matching local foreign-key field. */
function copyRelatedValuesToParent(
  relation: RelationDefinition,
  scalarData: Record<string, unknown>,
  relatedRow: Record<string, unknown>
): void {
  // localFields = parent's FK fields; targetFields = related model's PK/unique fields
  for (let i = 0; i < relation.localFields.length; i++) {
    const localField = relation.localFields[i];
    const targetField = relation.targetFields[i];
    if (!localField || !targetField) continue;
    scalarData[localField] = relatedRow[targetField];
  }
}

// ── Child-owned (1:N / 1:1) mutations ────────────────────────────────────────

/** Create, connect, or disconnect children using the persisted parent join values. */
async function applyChildOwnedMutation(
  scope: IdbTransactionScope,
  contract: IdbContract,
  parentModelName: string,
  parentRow: Record<string, unknown>,
  relation: RelationDefinition,
  mutation: ParsedRelationOperation,
  defaultsCache: MutationDefaultsCache
): Promise<void> {
  // parentValues: childFkField → parentPkValue (e.g. "authorId" → "u1")
  const parentValues = readParentColumnValues(parentModelName, relation, parentRow);

  if (mutation.kind === "create") {
    for (const childInput of mutation.data) {
      const payload: Record<string, unknown> = { ...(childInput as Record<string, unknown>) };
      for (const [childField, parentValue] of parentValues.entries()) {
        payload[childField] = parentValue;
      }
      await insertSingleRow(scope, contract, relation.relatedModelName, payload, defaultsCache);
    }
    return;
  }

  if (mutation.kind === "connect") {
    const setValues = Object.fromEntries(parentValues);
    for (const where of mutation.criteria) {
      await writeChildRows(scope, contract, relation, setValues, where, defaultsCache);
    }
    return;
  }

  const setValues = Object.fromEntries(Array.from(parentValues.keys(), (field) => [field, null] as const));
  const parentJoinWhere = buildParentJoinWhere(parentValues);
  if (mutation.criteria.length === 0) {
    await writeChildRows(scope, contract, relation, setValues, parentJoinWhere, defaultsCache);
    return;
  }

  for (const criterion of mutation.criteria) {
    await writeChildRows(scope, contract, relation, setValues, andExpr([parentJoinWhere, criterion]), defaultsCache);
  }
}

/** Resolve parent join values before writing children; missing values cannot form a relation. */
function readParentColumnValues(
  parentModelName: string,
  relation: RelationDefinition,
  parentRow: Record<string, unknown>
): Map<string, unknown> {
  const values = new Map<string, unknown>();
  // For 1:N: localFields = parent PK fields; targetFields = child FK fields
  for (let i = 0; i < relation.localFields.length; i++) {
    const localField = relation.localFields[i];
    const targetField = relation.targetFields[i];
    if (!localField || !targetField) continue;
    const parentValue = parentRow[localField];
    if (parentValue === undefined) {
      throw new Error(
        `Nested mutation requires parent field "${localField}" to be present in "${parentModelName}" row`
      );
    }
    // targetField is the child's FK column name; map it to the parent's value.
    values.set(targetField, parentValue);
  }
  return values;
}

// ── Row operations ────────────────────────────────────────────────────────────

/** Complete and validate a nested record, then insert it with foreign-key checks. */
async function insertSingleRow(
  scope: IdbTransactionScope,
  contract: IdbContract,
  modelName: string,
  data: Record<string, unknown>,
  defaultsCache: MutationDefaultsCache
): Promise<Record<string, unknown>> {
  assertNoNestedCallbacks(modelName, data);
  const storeName = getStoreName(contract, modelName);
  const meta = makePlanMeta(contract);
  const record = completeCreateRecord(contract, modelName, data, defaultsCache);
  assertEnumValues(contract, modelName, record);
  assertValidRecord(contract, modelName, "create", record);
  await validateScalarFks(scope, contract, modelName, record);
  const rows = await scope.execute({ meta, kind: "add", storeName, record });
  return rows[0] ?? record;
}

/**
 * Recursive nesting (a relation callback inside an already-nested create) is
 * not supported. Without this guard the callback function would be
 * handed to `store.put(...)`, where IDB's structured-clone throws an opaque
 * `DataCloneError` ("could not be cloned") that gives the developer no hint
 * about the real cause. Surface a precise error instead.
 */
function assertNoNestedCallbacks(modelName: string, data: Record<string, unknown>): void {
  for (const [field, value] of Object.entries(data)) {
    if (typeof value === "function") {
      throw new Error(
        `Recursive nested writes are not supported: field "${field}" on a nested "${modelName}" ` +
          "record is a relation callback. Only one level of relation nesting is supported — " +
          "flatten the inner relation into a separate create/connect call."
      );
    }
  }
}

/** Find the first parent selected by the nested-update filters. No filter selects the first row, as a scalar update does. */
async function findFirstByFilters(
  scope: IdbTransactionScope,
  contract: IdbContract,
  modelName: string,
  filters: readonly IdbFilterExpr[]
): Promise<Record<string, unknown> | null> {
  const where = filters.length === 0 ? undefined : andExpr(filters);
  return (await readMutationRows(scope, contract, modelName, where, 1))[0] ?? null;
}

/** Execute lowered atomic operations without leaving the transaction's microtask chain. */
export async function executeMutationPlan(
  scope: IdbTransactionScope,
  plan: IdbPlanBody
): Promise<Record<string, unknown>[]> {
  const plans = plan.kind === "batch" ? plan.ops : [plan];
  const rows: Record<string, unknown>[] = [];
  // Append one row at a time: spreading a large scan into push() overflows the call stack.
  for (const op of plans) for (const row of await scope.execute(op)) rows.push(row);
  return rows;
}

/** Read mutation preimages through the planner, then reapply the original filter. */
export async function readMutationRows(
  scope: IdbTransactionScope,
  contract: IdbContract,
  modelName: string,
  where: IdbFilterExpr | undefined,
  take?: number,
  window: RowWindow = {}
): Promise<Record<string, unknown>[]> {
  const catalog = buildCatalog(contract, getStoreName(contract, modelName), modelName);
  const request: RowsRequest = {
    ...(where === undefined ? {} : { where }),
    ...(window.orderBy === undefined ? {} : { orderBy: window.orderBy }),
    ...(window.skip === undefined ? {} : { skip: window.skip }),
    ...(take === undefined ? {} : { take }),
  };
  const lowered = lowerRows(catalog, planQuery(catalog, request), makePlanMeta(contract), request);
  return lowered.finish(await executeMutationPlan(scope, lowered.idbPlan));
}

/** Write planned matches, collecting preimages first when changing the walked index key. */
async function writeMutationRows(
  scope: IdbTransactionScope,
  contract: IdbContract,
  modelName: string,
  request: WriteRequest
): Promise<Record<string, unknown>[]> {
  if (request.write !== "delete") assertValidRecord(contract, modelName, "update", request.patch ?? {});
  const catalog = buildCatalog(contract, getStoreName(contract, modelName), modelName);
  const meta = makePlanMeta(contract);
  const lowered = lowerWrite(catalog, planQuery(catalog, request), meta, request);
  if (lowered.kind === "scan") return executeMutationPlan(scope, lowered.idbPlan);

  // Materialize all ranges before writing: moving a key could otherwise make
  // an already-written row enter a range we have not visited yet.
  const oldRows = lowered.rows.finish(await executeMutationPlan(scope, lowered.rows.idbPlan));
  const results: Record<string, unknown>[] = [];
  for (const row of oldRows) {
    const key = extractKeyFromRow(row, catalog.primaryKey.keyPath);
    const rows = await scope.execute({
      meta,
      storeName: catalog.storeName,
      ...(request.write === "delete" ? { kind: "delete", key } : { kind: "update", key, patch: request.patch ?? {} }),
    });
    results.push(...rows);
  }
  return results;
}

/**
 * Writes `setValues` and the child store's `onUpdate` defaults to every child
 * row `where` matches, with the foreign-key checks and `onUpdate` referential
 * actions of any update. Rows are written one by one when a default gives each
 * row its own value, such as `uuid()`, when the patch changes a field other
 * rows reference, or when it sets only part of a compound foreign key, whose
 * other fields come from each row; otherwise one patch serves every row.
 */
async function writeChildRows(
  scope: IdbTransactionScope,
  contract: IdbContract,
  relation: RelationDefinition,
  setValues: Record<string, unknown>,
  where: IdbFilterExpr,
  defaultsCache: MutationDefaultsCache
): Promise<void> {
  const defaults = contract.execution?.mutations.defaults;
  const { relatedModelName: modelName, relatedStoreName: storeName } = relation;
  const sharedPatch = applyUpdateDefaults(defaults, storeName, setValues, defaultsCache);
  const enforces = collectOnUpdateEnforcementStoreNames(contract, modelName, sharedPatch).enforces;
  const sharedPatchFits =
    !updateDefaultsVaryByRow(defaults, storeName, setValues) &&
    !enforces &&
    !fkCheckNeedsExistingRow(contract, modelName, sharedPatch);
  if (sharedPatchFits) {
    // One patch serves every row, and it sets whole foreign keys, so one
    // check covers them.
    await validateScalarFks(scope, contract, modelName, sharedPatch);
    await writeMutationRows(scope, contract, modelName, {
      write: "put-merged",
      patch: sharedPatch,
      where,
    });
    return;
  }
  // Every match is read before the first write, so a write cannot move a row
  // into or out of the match set.
  const meta = makePlanMeta(contract);
  const keyPath = getKeyPath(contract, modelName);
  for (const row of await readMutationRows(scope, contract, modelName, where)) {
    const patch = applyUpdateDefaults(defaults, storeName, setValues, defaultsCache);
    assertValidRecord(contract, modelName, "update", patch);
    // A generated value can be a foreign key, or a field other rows reference,
    // so each row's patch gets the checks and actions of any other update.
    await validateScalarFks(scope, contract, modelName, patch, row);
    await applyReferentialActionsForRowOnUpdate(scope, contract, modelName, row, patch);
    const key = extractKeyFromRow(row, keyPath);
    await scope.execute({ meta, kind: "update", storeName, key, patch } as IdbAtomicPlan);
  }
}

function buildParentJoinWhere(parentValues: Map<string, unknown>): IdbFilterExpr {
  return andExpr([...parentValues].map(([field, value]) => fieldFilter(field, "eq", value)));
}

// ── Referential action helpers ────────────────────────────────────────────────

function sameFields(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((field, index) => field === b[index]);
}

/**
 * Returns a model's `"N:1"` relations in the order their foreign keys are
 * declared, which `storage.foreignKeys` records, each with its declared
 * actions. A relation the list leaves out, as in a hand-built contract,
 * follows the listed ones and has no declared actions.
 */
function getForeignKeysInOrder(
  contract: IdbContract,
  modelName: string
): Array<{ readonly def: RelationDefinition; readonly storage: Partial<IdbForeignKeyStorage> }> {
  const model = domainModelsAtDefaultNamespace(contract.domain)[modelName];
  const listed = (model?.storage as { foreignKeys?: readonly IdbForeignKeyStorage[] } | undefined)?.foreignKeys ?? [];
  const position = new Map(listed.map((entry, index) => [entry.relation, index]));
  return getRelationDefinitions(contract, modelName)
    .filter((def) => def.cardinality === "N:1")
    .map((def) => {
      const index = position.get(def.relationName);
      return { def, storage: index === undefined ? {} : listed[index]!, order: index ?? listed.length };
    })
    .sort((a, b) => a.order - b.order);
}

/**
 * The name Prisma 8 gives a model's Postgres table: the `@@map` name, or the
 * model name. A store is named `@@map`, or the model name with a lowercase
 * first letter, so a store with that derived name maps back to the model name.
 */
function sqlTableName(contract: IdbContract, modelName: string): string {
  const storeName = getStoreName(contract, modelName);
  const derived = modelName.charAt(0).toLowerCase() + modelName.slice(1);
  return storeName === derived ? modelName : storeName;
}

/**
 * A child reference and the actions to enforce when the parent changes.
 * `localFields` are the parent's referenced fields. `targetFields` are the
 * child's foreign key. An undeclared action is `noAction`, the Postgres
 * default, since Prisma 8 emits no `ON DELETE`/`ON UPDATE` clause for it.
 */
interface ChildEnforcementEdge extends RelationDefinition {
  readonly onDelete: IdbReferentialAction;
  readonly onUpdate: IdbReferentialAction;
}

const childEdgesCache = new WeakMap<object, Map<string, ChildEnforcementEdge[]>>();

/**
 * Returns the child references to enforce when a row of `modelName` is
 * deleted or a referenced value changes, in the order Postgres runs their
 * actions.
 *
 * Postgres runs the foreign-key actions on a row in the order the constraints
 * were created. The order decides, for example, whether a cascade through one
 * foreign key removes the children another one would reject. Prisma 8
 * creates tables in name order and a table's foreign keys in the order its
 * relations are declared. The edges follow the same order: child tables by
 * name, then each child's foreign keys in declaration order.
 *
 * Actions live only on the `"N:1"` relation that holds the foreign key, as in
 * Prisma, so each edge takes its actions from the matching `"N:1"` relation
 * on the child. A parent-side relation without one has no constraint in
 * Postgres, so it runs last, with the default actions.
 */
function getChildEnforcementEdges(contract: IdbContract, modelName: string): ChildEnforcementEdge[] {
  let perContract = childEdgesCache.get(contract);
  if (!perContract) {
    perContract = new Map();
    childEdgesCache.set(contract, perContract);
  }
  const cached = perContract.get(modelName);
  if (cached) return cached;

  const ranked: Array<{ edge: ChildEnforcementEdge; table: string; index: number }> = [];
  const unranked: ChildEnforcementEdge[] = [];
  for (const def of getRelationDefinitions(contract, modelName)) {
    if (!isChildEnforcementRelation(contract, modelName, def)) continue;
    const foreignKeys = getForeignKeysInOrder(contract, def.relatedModelName);
    const index = foreignKeys.findIndex(
      ({ def: fk }) =>
        fk.relatedModelName === modelName &&
        sameFields(fk.localFields, def.targetFields) &&
        sameFields(fk.targetFields, def.localFields)
    );
    if (index === -1) {
      unranked.push({ ...def, onDelete: "noAction", onUpdate: "noAction" });
      continue;
    }
    const { storage } = foreignKeys[index]!;
    ranked.push({
      edge: { ...def, onDelete: storage.onDelete ?? "noAction", onUpdate: storage.onUpdate ?? "noAction" },
      table: sqlTableName(contract, def.relatedModelName),
      index,
    });
  }
  ranked.sort((a, b) => (a.table < b.table ? -1 : a.table > b.table ? 1 : a.index - b.index));
  const edges = [...ranked.map(({ edge }) => edge), ...unranked];

  perContract.set(modelName, edges);
  return edges;
}

/** Identify parent-side relations that need child checks when this model changes. */
function isChildEnforcementRelation(contract: IdbContract, modelName: string, def: RelationDefinition): boolean {
  if (def.cardinality === "1:N") return true;
  if (def.cardinality === "1:1") {
    // Shared-PK 1:1: the non-owning side is the one whose *own* primary key
    // IS the FK (localFields === the model's own keyPath, field-for-field,
    // in order — a compound key must match the whole ordered field list, not
    // just its first member).
    const keyPath = getKeyPath(contract, modelName);
    return sameFields(def.localFields, keyPathFields(keyPath));
  }
  return false;
}

// ── Existence lookups ─────────────────────────────────────────────────────────

/**
 * The parent's referenced values, or `undefined` when any is null. A key with
 * a null field references no row, like SQL's default `MATCH SIMPLE`.
 */
function referencedValues(def: RelationDefinition, parentRow: Record<string, unknown>): unknown[] | undefined {
  const values = def.localFields.map((field) => parentRow[field]);
  return values.some((value) => value === null || value === undefined) ? undefined : values;
}

/**
 * `true` if any child row matches the relation against `parentRow`'s values.
 * This is the existence check behind `restrict` and `noAction`.
 */
async function childExists(
  scope: IdbTransactionScope,
  contract: IdbContract,
  meta: PlanMeta,
  def: RelationDefinition,
  parentRow: Record<string, unknown>
): Promise<boolean> {
  const values = referencedValues(def, parentRow);
  if (!values) return false;
  return rowExists(scope, contract, meta, def.relatedModelName, def.targetFields, values);
}

/**
 * Does `modelName` have a row whose `fields` equal `values`, pairwise?
 * Compares values the way IndexedDB compares keys. `additionalFilter` narrows
 * the match in memory; it makes the check read rows instead of keys.
 */
async function rowExists(
  scope: IdbTransactionScope,
  contract: IdbContract,
  meta: PlanMeta,
  modelName: string,
  fields: readonly string[],
  values: readonly unknown[],
  additionalFilter?: IdbRowFilter
): Promise<boolean> {
  const where = andExpr(fields.map((field, i) => fieldFilter(field, "eq", values[i])));
  const catalog = buildCatalog(contract, getStoreName(contract, modelName), modelName);
  const lowered = lowerExists(catalog, planQuery(catalog, { where }), meta, { where }, additionalFilter);
  // The scope runs atomic plans only. Each `await` here resolves in a
  // microtask, so the transaction stays open between the requests.
  return lowered.finish(await executeMutationPlan(scope, lowered.idbPlan));
}

/**
 * Reads the children that reference `parentRow` through `def`. A parent
 * value that is null references no child.
 */
async function readChildren(
  scope: IdbTransactionScope,
  contract: IdbContract,
  def: RelationDefinition,
  parentRow: Record<string, unknown>
): Promise<Record<string, unknown>[]> {
  const values = referencedValues(def, parentRow);
  if (!values) return [];
  const where = andExpr(def.targetFields.map((field, i) => fieldFilter(field, "eq", values[i])));
  return readMutationRows(scope, contract, def.relatedModelName, where);
}

/**
 * Builds a filter matching a relation's children against one specific parent
 * row's values. Used by `onUpdate` cascade (`applyReferentialActionsForRowOnUpdate`).
 */
function buildChildWhereFromRow(def: RelationDefinition, row: Record<string, unknown>): IdbFilterExpr {
  return andExpr(def.targetFields.map((field, i) => fieldFilter(field, "eq", row[def.localFields[i]!])));
}

/** Reads a field's literal `@default(...)` value from `IdbModelStorage.fieldDefaults`, if declared. */
function getFieldDefault(contract: IdbContract, modelName: string, fieldName: string): unknown {
  const model = domainModelsAtDefaultNamespace(contract.domain)[modelName];
  const storage = model?.storage as { fieldDefaults?: Record<string, unknown> } | undefined;
  return storage?.fieldDefaults?.[fieldName];
}

/**
 * Builds the patch for a `setDefault` referential action: each of the
 * relation's `targetFields` (the child's FK fields) reset to its own
 * declared literal default — not the parent's. Throws when any target field
 * has no declared default; `setDefault` is only meaningful when every FK
 * field it resets has somewhere to reset to.
 */
function buildSetDefaultPatch(contract: IdbContract, def: RelationDefinition): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const targetField of def.targetFields) {
    const value = getFieldDefault(contract, def.relatedModelName, targetField);
    if (value === undefined) {
      throw new Error(
        `setDefault referential action on relation '${def.relationName}' requires field ` +
          `'${def.relatedModelName}.${targetField}' to declare a literal @default(...) value — ` +
          "no default is registered for that field."
      );
    }
    patch[targetField] = value;
  }
  return patch;
}

/**
 * A check that the default a `setDefault` action wrote references a real
 * parent row. Postgres checks the child's new foreign key when its own check
 * trigger runs, after the events queued before it, so the check is queued
 * the same way.
 */
interface SetDefaultCheck {
  readonly kind: "setDefaultCheck";
  /** The parent model the default must reference. */
  readonly modelName: string;
  readonly def: RelationDefinition;
  readonly patch: Record<string, unknown>;
  /** The child rows the default was written to, by key. */
  readonly childKeys: readonly IDBValidKey[];
}

/** Queue a check for each `setDefault` write whose default is not null. */
function setDefaultCheck(
  contract: IdbContract,
  modelName: string,
  def: RelationDefinition,
  patch: Record<string, unknown>,
  children: readonly Record<string, unknown>[]
): SetDefaultCheck[] {
  if (children.length === 0) return [];
  if (def.targetFields.some((field) => patch[field] === null || patch[field] === undefined)) return [];
  const keyPath = getKeyPath(contract, def.relatedModelName);
  const childKeys = children.map((child) => extractKeyFromRow(child, keyPath));
  return [{ kind: "setDefaultCheck", modelName, def, patch, childKeys }];
}

/**
 * Throws unless the default a `setDefault` action wrote references a parent
 * row that still exists, leaving out the rows in `deleted`. Without this
 * check, `setDefault` would leave a dangling foreign key. A child the same
 * statement deleted afterwards needs no check, as in Postgres.
 */
async function runSetDefaultCheck(
  scope: IdbTransactionScope,
  contract: IdbContract,
  check: SetDefaultCheck,
  deleted?: DeletedRows,
  pendingPatches?: PendingPatches
): Promise<void> {
  const { modelName, def, patch, childKeys } = check;
  if (deleted && childKeys.every((key) => deleted.has(def.relatedStoreName, key))) return;
  const values = def.targetFields.map((field) => patch[field]);
  const parentStoreName = getStoreName(contract, modelName);
  const parentKeyPath = getKeyPath(contract, modelName);
  const hasPending = pendingPatches?.hasAny(parentStoreName) ?? false;
  const decimals = hasPending ? decimalPositions(contract, modelName, def.localFields) : [];
  let exists =
    hasPending &&
    pendingPatches!
      .matching(parentStoreName, def.localFields, values, decimals)
      .some((row) => !deleted?.has(parentStoreName, extractKeyFromRow(row, parentKeyPath)));
  if (!exists) {
    const deletedFilter = deleted?.filterFor(contract, modelName);
    const filter: IdbRowFilter | undefined = hasPending
      ? (row) => {
          if (deletedFilter && !deletedFilter(row)) return false;
          const effective = pendingPatches!.effectiveRow(parentStoreName, extractKeyFromRow(row, parentKeyPath));
          return effective === undefined || rowMatchesValues(effective, def.localFields, values, decimals);
        }
      : deletedFilter;
    const meta = makePlanMeta(contract);
    exists = await rowExists(scope, contract, meta, modelName, def.localFields, values, filter);
  }
  if (!exists) {
    throw new Error(
      `setDefault referential action on relation '${def.relationName}' would set ` +
        `${def.relatedModelName} to ${describeTuple(def.targetFields, values)}, but no ${modelName} with ` +
        `${describeTuple(def.localFields, values)} exists — the declared default does not reference a real row.`
    );
  }
}

/**
 * Validates that a `setDefault` patch actually references a real row before
 * it's written — without this, `setDefault` would silently reintroduce the
 * exact dangling-FK problem the rest of this file exists to prevent. A real
 * SQL database only makes `SET DEFAULT` safe because its FK constraint
 * re-checks the new value transactionally at write time; IDB has no such
 * engine to delegate to, so this check is IDB's equivalent.
 *
 * Checks against `modelName`'s own store (the parent being deleted/updated)
 * using `def.localFields` — the relation's own semantics ("child.targetField
 * references parent.localField") mean that's exactly what a default value
 * written to the child's FK field must match. That store is always already
 * part of the transaction (it's the model literally being written), so no
 * store-list changes are needed to call this.
 *
 * A compound relation is checked as one tuple: a single parent row must
 * match every field's default.
 *
 * `excludeKey`, when given, excludes the parent row currently being
 * deleted/updated from the existence scan. That row is still physically
 * present in the store at this point (its own write/delete hasn't happened
 * yet — this check runs first, before the enforcement loop's caller applies
 * it), so without the exclusion, a default value equal to that row's *old*
 * `localField` value would false-positive: the scan would find the row about
 * to disappear (or change away from that value) and wrongly conclude the
 * default references a real row, when after the transaction nothing will.
 */
async function validateSetDefaultPatch(
  scope: IdbTransactionScope,
  contract: IdbContract,
  modelName: string,
  def: RelationDefinition,
  patch: Record<string, unknown>,
  excludeKey?: IDBValidKey
): Promise<void> {
  const values = def.targetFields.map((f) => patch[f]);
  // A default of null leaves no reference to check.
  if (values.some((v) => v === null || v === undefined)) return;

  const meta = makePlanMeta(contract);
  const exists = await parentExists(scope, contract, meta, modelName, def.localFields, values, excludeKey);
  if (!exists) {
    throw new Error(
      `setDefault referential action on relation '${def.relationName}' would set ` +
        `${def.relatedModelName} to ${describeTuple(def.targetFields, values)}, but no ${modelName} with ` +
        `${describeTuple(def.localFields, values)} exists — the declared default does not reference a real row.`
    );
  }
}

// ── Update referential action enforcement ─────────────────────────────────────

/**
 * Collects every store an `onUpdate`-enforced write to `modelName` might
 * touch: the model's own store, plus the related store of any 1:N/1:1-
 * parent-side relation whose `localFields` appear in the raw patch —
 * pessimistic (checks field *presence*, not whether the resolved value will
 * actually change, since the current row isn't read yet when this runs).
 * Once a `cascade` edge is entered, the walk continues transitively (mirrors
 * `collectDeleteStoreNames`'s cascade-only recursion), since a propagated
 * value change may itself need to cascade further.
 *
 * Returns `enforces: false` when no `onUpdate` enforcement can apply to this
 * write — callers use that to keep the existing fast blind-write path
 * instead of paying for a read-before-write. This is tracked as an explicit
 * flag rather than inferred from `storeNames.length > 1`: for a
 * self-referential relation, `def.relatedStoreName` equals `modelName`'s own
 * store (already the seed of the `Set`), so the store count alone can't tell
 * "no enforcement" apart from "enforces, but only against this same store".
 */
export function collectOnUpdateEnforcementStoreNames(
  contract: IdbContract,
  modelName: string,
  data: Record<string, unknown>
): { storeNames: string[]; enforces: boolean } {
  const stores = new Set([getStoreName(contract, modelName)]);
  const visitedModels = new Set<string>([modelName]);
  let enforces = false;

  for (const edge of getChildEnforcementEdges(contract, modelName)) {
    if (!edge.localFields.some((f) => f in data)) continue;
    enforces = true;
    stores.add(edge.relatedStoreName);
    if (edge.onUpdate === "cascade") addOnUpdateCascadeStores(contract, edge.relatedModelName, stores, visitedModels);
  }

  return { storeNames: [...stores], enforces };
}

/**
 * Enforces every `onUpdate` action declared on `modelName`'s child relations
 * against one specific `oldRow` about to be patched with `patch`. Only
 * relations whose `localFields` are both present in `patch` and differ from
 * `oldRow`'s current value are enforced — a patch that sets a field to its
 * existing value, or never touches a locally-referenced field, is a no-op
 * here. Children are matched against `oldRow`'s pre-change values.
 *
 * `cascade` propagates the new value(s) onto the matched children's FK
 * fields and recurses into each child's own `onUpdate` relations before
 * writing, since the propagated change may need to cascade further.
 * `visited`, keyed by `storeName::key`, stops a cycle of rows that reference
 * each other. Callers leave it at its default, a fresh set per top-level row,
 * so independent rows in one bulk update don't suppress each other's
 * cascades; only the recursive calls pass it on.
 * `setNull`/`setDefault` are leaf actions: the child's FK field changes but
 * its own key doesn't, so nothing below it needs re-enforcement.
 *
 * Compound relations use values from the same `oldRow`/`patch`, so every
 * child is matched against the full pre-change tuple.
 */
export async function applyReferentialActionsForRowOnUpdate(
  scope: IdbTransactionScope,
  contract: IdbContract,
  modelName: string,
  oldRow: Record<string, unknown>,
  patch: Record<string, unknown>,
  visited: Set<string> = new Set()
): Promise<void> {
  const keyPath = getKeyPath(contract, modelName);
  patch = preserveDecimalKeySpelling(contract, modelName, patch, extractKeyFromRow(oldRow, keyPath));
  const rowKey = `${getStoreName(contract, modelName)}::${keyToken(extractKeyFromRow(oldRow, keyPath))}`;
  if (visited.has(rowKey)) return;
  visited.add(rowKey);

  const meta = makePlanMeta(contract);
  for (const def of getChildEnforcementEdges(contract, modelName)) {
    const changedFields = def.localFields.filter(
      (f) => f in patch && fieldValueChanged(contract, modelName, f, patch[f], oldRow[f])
    );
    if (changedFields.length === 0) continue;
    // A null referenced tuple matches no child row in Postgres (MATCH SIMPLE).
    if (!referencedValues(def, oldRow)) continue;

    const action = def.onUpdate === "noAction" ? "restrict" : def.onUpdate;

    const childWhere = buildChildWhereFromRow(def, oldRow);

    if (action === "restrict") {
      if (await childExists(scope, contract, meta, def, oldRow)) {
        throw new Error(
          `Cannot update ${modelName} '${keyToken(extractKeyFromRow(oldRow, keyPath))}': changing field(s) ${changedFields.join(", ")} ` +
            `would orphan child records on relation '${def.relationName}'. ` +
            `Update or remove those children first, or declare onUpdate: Cascade, SetNull or SetDefault on the foreign-key relation in ${def.relatedModelName}.`
        );
      }
      continue;
    }

    if (action === "cascade") {
      const childPatch: Record<string, unknown> = {};
      for (let i = 0; i < def.localFields.length; i++) {
        const lf = def.localFields[i]!;
        const tf = def.targetFields[i]!;
        if (changedFields.includes(lf)) childPatch[tf] = patch[lf];
      }
      const children = await readMutationRows(scope, contract, def.relatedModelName, childWhere);
      for (const child of children) {
        await applyReferentialActionsForRowOnUpdate(scope, contract, def.relatedModelName, child, childPatch, visited);
      }
      await writeMutationRows(scope, contract, def.relatedModelName, {
        write: "put-merged",
        patch: childPatch,
        where: childWhere,
      });
      continue;
    }

    if (action === "setNull") {
      const childPatch: Record<string, unknown> = {};
      for (const targetField of def.targetFields) childPatch[targetField] = null;
      await writeMutationRows(scope, contract, def.relatedModelName, {
        write: "put-merged",
        patch: childPatch,
        where: childWhere,
      });
      continue;
    }

    if (action === "setDefault") {
      const childPatch = buildSetDefaultPatch(contract, def);
      await validateSetDefaultPatch(scope, contract, modelName, def, childPatch, extractKeyFromRow(oldRow, keyPath));
      await writeMutationRows(scope, contract, def.relatedModelName, {
        write: "put-merged",
        patch: childPatch,
        where: childWhere,
      });
      continue;
    }
  }
}

// ── Scalar FK validation ──────────────────────────────────────────────────────

/**
 * Returns true if `data` contains at least one non-null value for a localField
 * of a N:1 relation — indicating scalar FK fields that need existence validation.
 */
export function hasScalarFkFields(contract: IdbContract, modelName: string, data: Record<string, unknown>): boolean {
  for (const def of getRelationDefinitions(contract, modelName)) {
    if (def.cardinality !== "N:1") continue;
    for (const localField of def.localFields) {
      if (localField in data && data[localField] !== null && data[localField] !== undefined) return true;
    }
  }
  return false;
}

/** Include parent stores for the non-null foreign keys supplied by this write. */
export function collectScalarFkStoreNames(
  contract: IdbContract,
  modelName: string,
  data: Record<string, unknown>
): string[] {
  const stores = new Set([getStoreName(contract, modelName)]);
  for (const def of getRelationDefinitions(contract, modelName)) {
    if (def.cardinality !== "N:1") continue;
    const hasFkField = def.localFields.some((f) => f in data && data[f] !== null && data[f] !== undefined);
    if (hasFkField) stores.add(def.relatedStoreName);
  }
  return [...stores];
}

/**
 * Checks that every foreign key `data` sets points at an existing parent row,
 * inside the write's transaction.
 *
 * A compound foreign key is checked as one tuple: a single parent row must
 * match every field. Checking the fields one at a time could pass with each
 * value taken from a different parent. When `data` sets only some fields of a
 * compound key, the rest come from `existingRow`, the row being updated.
 * Callers must pass it in that case; see {@link fkCheckNeedsExistingRow}.
 *
 * A key with any `null` field isn't checked, like SQL's default `MATCH SIMPLE`.
 */
export async function validateScalarFks(
  scope: IdbTransactionScope,
  contract: IdbContract,
  modelName: string,
  data: Record<string, unknown>,
  existingRow?: Record<string, unknown>
): Promise<void> {
  const meta = makePlanMeta(contract);
  for (const def of getRelationDefinitions(contract, modelName)) {
    if (def.cardinality !== "N:1") continue;
    if (!def.localFields.some((f) => f in data)) continue;
    const values = def.localFields.map((f) => (f in data ? data[f] : existingRow?.[f]));
    if (values.some((v) => v === null || v === undefined)) continue;

    const exists = await parentExists(scope, contract, meta, def.relatedModelName, def.targetFields, values);
    if (!exists) {
      throw new Error(
        `FK violation on relation '${def.relationName}': no ${def.relatedModelName} with ${describeTuple(def.targetFields, values)}`
      );
    }
  }
}

/**
 * `true` when `data` sets some, but not all, fields of a compound foreign
 * key. Checking it then needs the rest of the key from the row being
 * updated, so the update has to read each row before writing it.
 */
function fkCheckNeedsExistingRow(contract: IdbContract, modelName: string, data: Record<string, unknown>): boolean {
  return getRelationDefinitions(contract, modelName).some((def) => {
    if (def.cardinality !== "N:1") return false;
    const set = def.localFields.filter((f) => f in data).length;
    return set > 0 && set < def.localFields.length;
  });
}

/**
 * Does `parentModel` have a row whose `fields` equal `values`, pairwise?
 *
 * `excludeKey` leaves out one parent row, for checks that run while that row
 * is being deleted or changed.
 */
async function parentExists(
  scope: IdbTransactionScope,
  contract: IdbContract,
  meta: PlanMeta,
  parentModel: string,
  fields: readonly string[],
  values: readonly unknown[],
  excludeKey?: IDBValidKey
): Promise<boolean> {
  const keyPath = getKeyPath(contract, parentModel);
  const notExcluded =
    excludeKey === undefined
      ? undefined
      : (row: Record<string, unknown>): boolean => !keyEquals(extractKeyFromRow(row, keyPath), excludeKey);
  return rowExists(scope, contract, meta, parentModel, fields, values, notExcluded);
}

/** `id='u1'`, or `orgId='a', id='u1'` for a compound key. */
function describeTuple(fields: readonly string[], values: readonly unknown[]): string {
  return fields.map((f, i) => `${f}='${String(values[i])}'`).join(", ");
}

/** Create one completed record and check its foreign keys in the same transaction. */
export async function executeScalarCreateWithFkValidation(options: {
  executor: IdbQueryExecutorWithTransaction;
  contract: IdbContract;
  modelName: string;
  data: Record<string, unknown>;
}): Promise<Record<string, unknown>> {
  const { executor, contract, modelName, data } = options;
  // Apply defaults first, so the transaction declares the parent store of a
  // foreign key that a default fills in. `insertSingleRow` checks the result.
  const defaultsCache = createMutationDefaultsCache();
  const record = completeCreateRecord(contract, modelName, data, defaultsCache);
  const storeNames = collectScalarFkStoreNames(contract, modelName, record);
  return withMutationScope(executor, storeNames, (scope) =>
    insertSingleRow(scope, contract, modelName, record, defaultsCache)
  );
}

/**
 * `createAll()` for rows that set foreign keys: checks every row's foreign
 * keys and inserts it, all in one transaction, so one bad row writes nothing.
 * The batch shares one defaults cache, like the plain `createAll()` path.
 */
export async function executeScalarCreateAllWithFkValidation(options: {
  executor: IdbQueryExecutorWithTransaction;
  contract: IdbContract;
  modelName: string;
  data: readonly Record<string, unknown>[];
}): Promise<Record<string, unknown>[]> {
  const { executor, contract, modelName, data } = options;
  const defaultsCache = createMutationDefaultsCache();
  const records = data.map((row) => completeCreateRecord(contract, modelName, row, defaultsCache));
  const storeNames = [...new Set(records.flatMap((row) => collectScalarFkStoreNames(contract, modelName, row)))];
  return withMutationScope(executor, storeNames, async (scope) => {
    const inserted: Record<string, unknown>[] = [];
    for (const record of records) {
      inserted.push(await insertSingleRow(scope, contract, modelName, record, defaultsCache));
    }
    return inserted;
  });
}

/**
 * Adds the stores an `onUpdate` cascade reaches from `modelName`: every child
 * relation's store, walking further through `cascade` edges only.
 */
function addOnUpdateCascadeStores(
  contract: IdbContract,
  modelName: string,
  stores: Set<string>,
  visitedModels: Set<string>
): void {
  if (visitedModels.has(modelName)) return;
  visitedModels.add(modelName);
  for (const edge of getChildEnforcementEdges(contract, modelName)) {
    stores.add(edge.relatedStoreName);
    if (edge.onUpdate === "cascade") addOnUpdateCascadeStores(contract, edge.relatedModelName, stores, visitedModels);
  }
}

/**
 * Every store an `onUpdate` enforcement on `modelName` could touch, whichever
 * fields the write sets. Use it to open a transaction before the write's
 * fields are known.
 */
export function collectOnUpdateClosureStoreNames(contract: IdbContract, modelName: string): string[] {
  const stores = new Set([getStoreName(contract, modelName)]);
  addOnUpdateCascadeStores(contract, modelName, stores, new Set());
  return [...stores];
}

/**
 * Combines FK-existence store scope (this model's own N:1 relations) with
 * `onUpdate` enforcement store scope (this model's child relations) for a
 * single write. Returns the union alongside whether `onUpdate` enforcement
 * actually applies, including self-relations that touch only this model's
 * own store. Callers use that flag to choose between the existing
 * fast blind-write path and the read-before-write enforcement path.
 */
function collectUpdateStoreNames(
  contract: IdbContract,
  modelName: string,
  data: Record<string, unknown>
): { storeNames: string[]; enforcesOnUpdate: boolean } {
  const fkStoreNames = collectScalarFkStoreNames(contract, modelName, data);
  const { storeNames: onUpdateStoreNames, enforces } = collectOnUpdateEnforcementStoreNames(contract, modelName, data);
  return {
    storeNames: [...new Set([...fkStoreNames, ...onUpdateStoreNames])],
    enforcesOnUpdate: enforces,
  };
}

/** The order and offset that pick the row a single-row update changes, as `first()` would. */
export interface RowWindow {
  readonly orderBy?: Readonly<Record<string, "asc" | "desc">>;
  readonly skip?: number;
}

/** The executor, contract, filters, and scalar patch for a validated update. */
interface ScalarUpdateOptions {
  readonly operations?: readonly IdbFieldOperation[];
  readonly executor: IdbQueryExecutorWithTransaction;
  readonly contract: IdbContract;
  readonly modelName: string;
  readonly filters: readonly IdbFilterExpr[];
  readonly data: Record<string, unknown>;
}

/**
 * Updates the first row of the chain, with FK validation and referential actions. The order and offset pick
 * the row, as they do for `first()`; a limit of 0 matches no row, so nothing is written.
 */
export async function executeScalarUpdateWithFkValidation(
  options: ScalarUpdateOptions & { readonly window?: RowWindow & { readonly take?: number } }
): Promise<Record<string, unknown> | null> {
  if (options.window?.take === 0) {
    // No row is selected, but the data is still checked, because Prisma rejects
    // invalid data before it looks for a row. Checks that need a row or the
    // store (foreign keys, `onUpdate` actions) have nothing to run on.
    const { contract, modelName, data, filters } = options;
    const storeName = getStoreName(contract, modelName);
    const patch = applyUpdateDefaults(
      contract.execution?.mutations.defaults,
      storeName,
      data,
      createMutationDefaultsCache()
    );
    assertEnumValues(contract, modelName, patch);
    assertValidRecord(contract, modelName, "update", patch);
    if (filters.length > 0) planQuery(buildCatalog(contract, storeName, modelName), { where: andExpr(filters) });
    return null;
  }
  const rows = await executeScalarUpdates(options, 1, options.window);
  return rows[0] ?? null;
}

/**
 * Bulk counterpart to {@link executeScalarUpdateWithFkValidation}: same FK
 * validation and `onUpdate` enforcement, but applies the patch to every row
 * the filter matches (no `take: 1`) and returns all of them.
 *
 * The transaction scope lets the sync interceptor observe the affected rows
 * and write one outbox event per row in the same transaction. A bulk write's
 * affected keys are only known after it runs, so tracking cannot happen by
 * extending the plan before execution.
 */
export async function executeBulkUpdateWithFkValidation(
  options: ScalarUpdateOptions
): Promise<Record<string, unknown>[]> {
  return executeScalarUpdates(options);
}

/** Shares validation and atomic writes; only single-row updates limit the scan. */
async function executeScalarUpdates(
  options: ScalarUpdateOptions,
  take?: 1,
  window: RowWindow = {}
): Promise<Record<string, unknown>[]> {
  const { executor, contract, modelName, filters, data } = options;
  const storeName = getStoreName(contract, modelName);
  const defaults = contract.execution?.mutations.defaults;
  // One cache for the call, so every row shares one `now()`.
  const defaultsCache = createMutationDefaultsCache();
  // Apply defaults first, so the checks and the store list see every field
  // the write sets, including one an `onUpdate` default fills in.
  const patch = applyUpdateDefaults(defaults, storeName, data, defaultsCache);
  // A default such as `@onUpdate(uuid())` gives each row its own value, so the
  // rows are written one by one, each with its defaults resolved again.
  const defaultsPerRow = updateDefaultsVaryByRow(defaults, storeName, data);
  assertEnumValues(contract, modelName, patch);
  assertValidRecord(contract, modelName, "update", patch);
  const { storeNames, enforcesOnUpdate } = collectUpdateStoreNames(contract, modelName, patch);
  const needsRowForFks = fkCheckNeedsExistingRow(contract, modelName, patch);
  // The same rule as the relation-update guard, so `orderBy({})` picks no row either way.
  const windowed = hasOrderBy(window.orderBy) || window.skip !== undefined;
  const updatedRows = await withMutationScope(executor, storeNames, async (scope) => {
    // With defaults resolved per row, the first resolution is never written; each
    // row's own patch is checked in the loop below.
    if (!windowed && !needsRowForFks && !defaultsPerRow) await validateScalarFks(scope, contract, modelName, patch);
    const meta = makePlanMeta(contract);
    const where = filters.length === 0 ? undefined : andExpr(filters);
    // A cursor write visits rows in key order, so an order or offset needs the rows read first.
    if (!windowed && !enforcesOnUpdate && !needsRowForFks && !options.operations?.length && !defaultsPerRow) {
      return writeMutationRows(scope, contract, modelName, {
        write: "put-merged",
        patch,
        ...(take === undefined ? {} : { take }),
        ...(where === undefined ? {} : { where }),
      });
    }

    // Enforcement needs the preimage for changed referenced fields and for
    // compound foreign keys whose other fields are absent from the patch.
    const oldRows = await readMutationRows(scope, contract, modelName, where, take, window);
    const keyPath = getKeyPath(contract, modelName);
    const results: Record<string, unknown>[] = [];
    for (const oldRow of oldRows) {
      const rowData = defaultsPerRow ? applyUpdateDefaults(defaults, storeName, data, defaultsCache) : patch;
      const rowPatch = applyFieldUpdates(
        contract,
        modelName,
        { patch: rowData, operations: options.operations ?? [] },
        oldRow
      );
      assertEnumValues(contract, modelName, rowPatch);
      assertValidRecord(contract, modelName, "update", rowPatch);
      if (windowed || needsRowForFks || defaultsPerRow) {
        await validateScalarFks(scope, contract, modelName, rowPatch, oldRow);
      }
      if (enforcesOnUpdate) await applyReferentialActionsForRowOnUpdate(scope, contract, modelName, oldRow, rowPatch);
      const key = extractKeyFromRow(oldRow, keyPath);
      const rows = await scope.execute({ meta, kind: "update", storeName, key, patch: rowPatch } as IdbAtomicPlan);
      const updated = rows[0];
      if (updated) results.push(updated);
    }
    return results;
  });
  // The rows come straight from the store, so a field added after they were written is absent.
  return updatedRows.map(absentAsNull(contract, modelName));
}

// ── Delete referential action enforcement ─────────────────────────────────────

/**
 * Returns true if the model has at least one child relation (1:N or parent-side
 * 1:1). Every such relation has an `onDelete` action to enforce: `noAction`
 * behaves like `restrict`, which is also the default.
 */
export function hasEnforceableChildRelations(contract: IdbContract, modelName: string): boolean {
  return getChildEnforcementEdges(contract, modelName).length > 0;
}

/** The store of `modelName` plus the store of every model it has a relation to, in either direction. */
export function collectRelatedStoreNames(contract: IdbContract, modelName: string): string[] {
  const stores = new Set([getStoreName(contract, modelName)]);
  for (const def of getRelationDefinitions(contract, modelName)) stores.add(def.relatedStoreName);
  return [...stores];
}

/**
 * Transitively walks the `onDelete` cascade graph from `modelName`, collecting
 * every store a recursive delete might touch. `cascade` edges are walked
 * further (a cascaded child's own children may themselves cascade);
 * `restrict`/`setNull`/`setDefault` edges still need their store added (each
 * is read or written once) but don't recurse further, since none of them
 * delete the child row. Guarded by a model-level visited set — required
 * because IDB must declare every store a transaction might touch before it
 * opens, so this static walk must terminate even on a self-referential model
 * or a cycle of mutually-cascading models.
 */
export function collectDeleteStoreNames(contract: IdbContract, modelName: string): string[] {
  const stores = new Set<string>();
  const visitedModels = new Set<string>();

  /** Collect cascade stores once per model so cyclic relations cannot recurse indefinitely. */
  function walk(mName: string): void {
    if (visitedModels.has(mName)) return;
    visitedModels.add(mName);
    stores.add(getStoreName(contract, mName));
    for (const edge of getChildEnforcementEdges(contract, mName)) {
      stores.add(edge.relatedStoreName);
      if (edge.onDelete === "cascade") walk(edge.relatedModelName);
    }
  }

  walk(modelName);
  return [...stores];
}

/**
 * Writes `patch` to each child row at once, or defers it when the store still
 * holds a unique-index entry the patched row takes. Deferred patches run during
 * {@link deleteFoundRows}. A patch is deferred when:
 *
 * - **A deleted row holds the entry.** It runs after that row's delete.
 * - **A row with a deferred patch holds the entry** and its patches release it.
 *   It runs after that patch, or after the row's delete.
 * - **The row already has a deferred patch.** It runs after that patch.
 */
async function applyOrDeferPatches(
  scope: IdbTransactionScope,
  contract: IdbContract,
  meta: PlanMeta,
  modelName: string,
  storeName: string,
  rows: readonly Record<string, unknown>[],
  patch: Record<string, unknown>,
  deleted: DeletedRows,
  parentIndex: number,
  pendingPatches: PendingPatches,
  storedEntries: StoredUniqueEntries
): Promise<void> {
  if (rows.length === 0) return;
  assertValidRecord(contract, modelName, "update", patch);
  const keyPath = getKeyPath(contract, modelName);
  const touchedIndexes = touchedUniqueSecondaryIndexes(contract, modelName, patch);
  const decimals = decimalFields(contract, modelName);
  for (const row of rows) {
    const key = extractKeyFromRow(row, keyPath);
    const rowToken = fieldValueToken(key);
    const previous = pendingPatches.latest(storeName, rowToken);
    const merged = { ...(previous?.row ?? row), ...patch };
    const afterDeleted = deleted.uniqueConflicts(storeName, touchedIndexes, merged, decimals);
    const afterPatches = pendingPatches.releases(storeName, touchedIndexes, merged, rowToken, decimals);
    if (previous === undefined && afterDeleted.length === 0 && afterPatches.length === 0) {
      await scope.execute({ meta, kind: "update", storeName, key, patch } as IdbAtomicPlan);
      storedEntries.noteWrite(storeName, key, patch);
      continue;
    }
    await assertNoLiveUniqueHolder(
      scope,
      contract,
      modelName,
      key,
      merged,
      touchedIndexes,
      deleted,
      pendingPatches,
      storedEntries
    );
    // A row without an earlier deferred patch is read straight from its store.
    const stored = previous?.stored ?? row;
    pendingPatches.record(storeName, key, rowToken, stored, merged, patch, afterDeleted, afterPatches, parentIndex);
  }
}

/**
 * Throws the store's unique-constraint error when another row will still hold
 * one of `merged`'s entries in `indexes` once its deferred patch runs. That
 * patch reaches the store only after later actions run, and one of them could
 * delete the other holder first, so the conflict is checked now, when
 * Postgres would check it. A row the statement deletes, and a row whose own
 * deferred patches release the entry, don't count as holders.
 */
async function assertNoLiveUniqueHolder(
  scope: IdbTransactionScope,
  contract: IdbContract,
  modelName: string,
  key: IDBValidKey,
  merged: Record<string, unknown>,
  indexes: readonly CatalogSource[],
  deleted: DeletedRows,
  pendingPatches: PendingPatches,
  storedEntries: StoredUniqueEntries
): Promise<void> {
  const storeName = getStoreName(contract, modelName);
  const keyPath = getKeyPath(contract, modelName);
  const rowToken = fieldValueToken(key);
  const decimalNames = decimalFields(contract, modelName);
  for (const index of indexes) {
    // Referential actions write foreign keys, which are never list fields.
    if (index.multiEntry) continue;
    const values = index.fields.map((field) => merged[field]);
    // IndexedDB leaves a row out of an index when any member is null or absent.
    if (values.some((value) => value === null || value === undefined)) continue;
    const decimals = decimalPositions(contract, modelName, index.fields);
    const holds = (other: Record<string, unknown>): boolean => {
      const otherKey = extractKeyFromRow(other, keyPath);
      if (fieldValueToken(otherKey) === rowToken || deleted.has(storeName, otherKey)) return false;
      const effective = pendingPatches.effectiveRow(storeName, otherKey) ?? other;
      return rowMatchesValues(effective, index.fields, values, decimals);
    };
    let stored: Record<string, unknown>[];
    if (decimals.some(Boolean)) {
      // IndexedDB can't look up a Decimal by numeric value, so read the store once and match in memory.
      if (!storedEntries.loaded(storeName)) {
        storedEntries.load(storeName, keyPath, await readMutationRows(scope, contract, modelName, undefined));
      }
      stored = storedEntries.holders(storeName, index, decimalNames, merged);
    } else {
      const where = andExpr(index.fields.map((field, i) => fieldFilter(field, "eq", values[i])));
      stored = await readMutationRows(scope, contract, modelName, where);
    }
    if (stored.some(holds) || pendingPatches.matching(storeName, index.fields, values, decimals).some(holds)) {
      throw new IdbExecuteError(
        {
          code: "PUT_FAILED",
          planKind: "update",
          storeName,
          cause: new DOMException(
            `Another row holds this entry in unique index "${index.indexName}"`,
            "ConstraintError"
          ),
        },
        `IDB update failed on store "${storeName}": ConstraintError: another row holds this entry in unique index "${index.indexName}"`
      );
    }
  }
}

/** A queued `onDelete` event: a deleted row whose children need their actions, or a `setDefault` check. */
type DeleteEvent =
  | {
      readonly kind: "deleted";
      readonly modelName: string;
      readonly row: Record<string, unknown>;
      /** The row's index in {@link DeletedRows}. */
      readonly index: number;
    }
  | SetDefaultCheck;

/**
 * Runs the `onDelete` actions for `rows` of `modelName`, which one delete
 * statement removes, the way Postgres runs them. Returns the rows the
 * statement removes, `rows` first, and any patches deferred behind deleted rows'
 * unique-index entries; nothing is deleted from a store yet.
 *
 * Postgres deletes the statement's rows first, then queues each row's
 * foreign-key actions and runs the queue in order. An action that deletes or
 * changes child rows does so at once and queues the children's own actions
 * at the end of the queue. So:
 *
 * - Actions run for one row at a time, in the order of
 *   {@link getChildEnforcementEdges}.
 * - `restrict` and `noAction` reject the delete when a child that is not
 *   being deleted still references the row.
 * - `cascade` marks the children as deleted and queues their own actions. A
 *   child that is already marked, as in a cycle or a self-referencing tree,
 *   is not visited again.
 * - `setNull` and `setDefault` write the children that are not being deleted,
 *   and stop there. A `setDefault` with no matching children skips building
 *   and checking its default. A `setDefault` default is checked once the
 *   events queued before it have run.
 *
 * The order matters. A `restrict` that runs before a cascade removes the
 * child it checks rejects the delete, and one that runs after passes.
 */
async function runDeleteActions(
  scope: IdbTransactionScope,
  contract: IdbContract,
  modelName: string,
  rows: readonly Record<string, unknown>[]
): Promise<DeletePlan> {
  const deleted = new DeletedRows();
  const pendingPatches = new PendingPatches();
  const storedEntries = new StoredUniqueEntries();
  const storeName = getStoreName(contract, modelName);
  const keyPath = getKeyPath(contract, modelName);
  const queue: DeleteEvent[] = [];
  for (const row of rows) {
    const { index, added } = deleted.add(storeName, extractKeyFromRow(row, keyPath), row);
    if (added) queue.push({ kind: "deleted", modelName, row, index });
  }

  const meta = makePlanMeta(contract);
  for (let i = 0; i < queue.length; i++) {
    const event = queue[i]!;
    if (event.kind === "setDefaultCheck") {
      await runSetDefaultCheck(scope, contract, event, deleted, pendingPatches);
      continue;
    }

    const { modelName: model, row, index } = event;
    for (const edge of getChildEnforcementEdges(contract, model)) {
      switch (edge.onDelete) {
        case "noAction":
        case "restrict": {
          const blocked =
            deleted.hasAny(edge.relatedStoreName) || pendingPatches.hasAny(edge.relatedStoreName)
              ? (await liveChildren(scope, contract, edge, row, index, deleted, pendingPatches)).length > 0
              : await childExists(scope, contract, meta, edge, row);
          if (blocked) {
            const rowKey = keyToken(extractKeyFromRow(row, getKeyPath(contract, model)));
            throw new Error(
              `Cannot delete ${model} '${rowKey}': child records exist on relation '${edge.relationName}'. ` +
                `Delete those children first, or declare onDelete: Cascade, SetNull or SetDefault on the foreign-key relation in ${edge.relatedModelName}.`
            );
          }
          break;
        }
        case "cascade": {
          const childKeyPath = getKeyPath(contract, edge.relatedModelName);
          for (const child of await liveChildren(scope, contract, edge, row, index, deleted, pendingPatches)) {
            const childKey = extractKeyFromRow(child, childKeyPath);
            // `child` may carry deferred patches; the store still holds the unpatched row until the delete.
            const stored = pendingPatches.storedRow(edge.relatedStoreName, childKey) ?? child;
            const added = deleted.add(edge.relatedStoreName, childKey, stored);
            deleted.link(index, added.index);
            queue.push({ kind: "deleted", modelName: edge.relatedModelName, row: child, index: added.index });
          }
          break;
        }
        case "setNull": {
          const children = await liveChildren(scope, contract, edge, row, index, deleted, pendingPatches);
          if (children.length === 0) break;
          const childPatch = Object.fromEntries(edge.targetFields.map((field) => [field, null]));
          await applyOrDeferPatches(
            scope,
            contract,
            meta,
            edge.relatedModelName,
            edge.relatedStoreName,
            children,
            childPatch,
            deleted,
            index,
            pendingPatches,
            storedEntries
          );
          break;
        }
        case "setDefault": {
          const children = await liveChildren(scope, contract, edge, row, index, deleted, pendingPatches);
          if (children.length === 0) break;
          const childPatch = buildSetDefaultPatch(contract, edge);
          await applyOrDeferPatches(
            scope,
            contract,
            meta,
            edge.relatedModelName,
            edge.relatedStoreName,
            children,
            childPatch,
            deleted,
            index,
            pendingPatches,
            storedEntries
          );
          queue.push(...setDefaultCheck(contract, model, edge, childPatch, children));
          break;
        }
      }
    }
  }
  return { deleted, pendingPatches: pendingPatches.items };
}

/**
 * Reads the children that reference the deleted `row` through `edge` and
 * returns those that are not being deleted, applying any deferred patches on
 * `edge.relatedStoreName` so earlier changes stay visible. Each child that is
 * being deleted is linked after `row` instead, so it is deleted first. The sync
 * server applies each delete on its own, and while a child still references its
 * parent there, the parent's delete would cascade to it, null its foreign
 * key, or be rejected.
 */
async function liveChildren(
  scope: IdbTransactionScope,
  contract: IdbContract,
  edge: ChildEnforcementEdge,
  row: Record<string, unknown>,
  index: number,
  deleted: DeletedRows,
  pendingPatches: PendingPatches
): Promise<Record<string, unknown>[]> {
  const values = referencedValues(edge, row);
  if (!values) return [];
  const childKeyPath = getKeyPath(contract, edge.relatedModelName);
  const hasPending = pendingPatches.hasAny(edge.relatedStoreName);
  const seenKeys = hasPending ? new Set<unknown>() : undefined;
  const decimals = hasPending ? decimalPositions(contract, edge.relatedModelName, edge.targetFields) : [];
  const live: Record<string, unknown>[] = [];
  for (const child of await readChildren(scope, contract, edge, row)) {
    const key = extractKeyFromRow(child, childKeyPath);
    if (seenKeys) seenKeys.add(fieldValueToken(key));
    const childIndex = deleted.indexOf(edge.relatedStoreName, key);
    if (childIndex !== undefined) {
      deleted.link(index, childIndex);
      continue;
    }
    if (hasPending) {
      const effective = pendingPatches.effectiveRow(edge.relatedStoreName, key);
      if (effective !== undefined) {
        if (rowMatchesValues(effective, edge.targetFields, values, decimals)) live.push(effective);
        continue;
      }
    }
    live.push(child);
  }
  if (hasPending) {
    for (const effective of pendingPatches.matching(edge.relatedStoreName, edge.targetFields, values, decimals)) {
      const key = extractKeyFromRow(effective, childKeyPath);
      if (seenKeys!.has(fieldValueToken(key))) continue;
      const childIndex = deleted.indexOf(edge.relatedStoreName, key);
      if (childIndex !== undefined) {
        deleted.link(index, childIndex);
        continue;
      }
      live.push(effective);
    }
  }
  return live;
}

/**
 * Runs the store writes that end a delete statement, in the order
 * {@link orderDeleteSteps} gives.
 */
async function deleteFoundRows(
  scope: IdbTransactionScope,
  contract: IdbContract,
  plan: DeletePlan,
  skip = 0
): Promise<void> {
  const meta = makePlanMeta(contract);
  for (const step of orderDeleteSteps(plan, skip)) {
    await scope.execute({ meta, ...step } as IdbAtomicPlan);
  }
}

/**
 * Runs the `onDelete` actions for one `row` of `modelName` about to be
 * deleted, and deletes the rows its cascades reach, children first. The
 * caller deletes `row` itself afterwards, unless a `setDefault` patch needs a
 * unique-index value `row` holds, in which case `row` is deleted first. See
 * {@link runDeleteActions}.
 */
export async function applyReferentialActionsForRow(
  scope: IdbTransactionScope,
  contract: IdbContract,
  modelName: string,
  row: Record<string, unknown>
): Promise<void> {
  const plan = await runDeleteActions(scope, contract, modelName, [row]);
  await deleteFoundRows(scope, contract, plan, 1);
}

/** Delete a keyed row with its child actions atomically, or throw `P2025` before committing if missing. */
export async function executeDeleteWithReferentialActions(options: {
  executor: IdbQueryExecutorWithTransaction;
  contract: IdbContract;
  modelName: string;
  key: IDBValidKey;
}): Promise<Record<string, unknown>> {
  const { executor, contract, modelName, key } = options;
  const storeNames = collectDeleteStoreNames(contract, modelName);
  return withMutationScope(executor, storeNames, async (scope) => {
    const keyPath = getKeyPath(contract, modelName);
    const fields = keyPathFields(keyPath);
    const values = typeof keyPath === "string" ? [key] : (key as IDBValidKey[]);
    const where = andExpr(fields.map((field, i) => fieldFilter(field, "eq", values[i])));
    const rows = await readMutationRows(scope, contract, modelName, where, 1);
    const row = rows[0];
    if (!row) throw deleteRecordNotFound(modelName);
    await deleteFoundRows(scope, contract, await runDeleteActions(scope, contract, modelName, rows));
    return row;
  });
}

/**
 * Delete filtered rows with all child actions inside the same transaction.
 * The matched rows count as deleted from the start, as in one SQL `DELETE`,
 * so a matched row never blocks the delete of another.
 */
export async function executeDeleteAllWithReferentialActions(options: {
  executor: IdbQueryExecutorWithTransaction;
  contract: IdbContract;
  modelName: string;
  where?: IdbFilterExpr;
}): Promise<Record<string, unknown>[]> {
  const { executor, contract, modelName, where } = options;
  const storeNames = collectDeleteStoreNames(contract, modelName);
  return withMutationScope(executor, storeNames, async (scope) => {
    if (!hasEnforceableChildRelations(contract, modelName)) {
      const deleted = await writeMutationRows(scope, contract, modelName, {
        write: "delete",
        ...(where === undefined ? {} : { where }),
      });
      return deleted.map(absentAsNull(contract, modelName));
    }
    const rows = await readMutationRows(scope, contract, modelName, where);
    await deleteFoundRows(scope, contract, await runDeleteActions(scope, contract, modelName, rows));
    return rows;
  });
}
