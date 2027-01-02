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
import { andExpr, fieldFilter } from "@prisma-idb/adapter-idb/runtime";
import { filterFromObject } from "./filter-fields";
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
import { absentAsNull, snapshotJsonFields } from "@prisma-idb/target-idb/runtime";
import { buildCatalog } from "./planner/catalog";
import { DeletedRows, indexEntryTokens } from "./delete-plan";
import { ActionWrites, type RowCheck, type SatisfiedForeignKey } from "./action-writes";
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
 * declares the stores of the `onUpdate` referential actions that its scalar
 * fields and its own foreign keys can run.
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
  for (const { relation } of parsed.relationMutations) addNestedWriteStores(contract, relation, stores);
  if (kind === "update") {
    // Connect, create and disconnect through an N:1 relation write the model's own foreign key.
    const foreignKeys = partitionByOwnership(parsed.relationMutations).parentOwned.flatMap(
      ({ relation }) => relation.localFields
    );
    const patch = applyUpdateDefaults(
      contract.execution?.mutations.defaults,
      getStoreName(contract, modelName),
      { ...parsed.scalarData, ...Object.fromEntries(foreignKeys.map((field) => [field, null])) },
      createMutationDefaultsCache()
    );
    for (const store of collectOnUpdateEnforcementStoreNames(contract, modelName, patch).storeNames) stores.add(store);
  }
  return [...stores];
}

/**
 * Adds every store a nested create, connect or disconnect through `relation`
 * may touch: the related store, and the parent stores its foreign-key checks
 * read. Connect and disconnect also write the foreign key of a child-owned
 * relation and the child's `onUpdate` defaults, so the stores of the `onUpdate`
 * actions those fields can run are added too.
 */
function addNestedWriteStores(contract: IdbContract, relation: RelationDefinition, stores: Set<string>): void {
  stores.add(relation.relatedStoreName);
  for (const store of fkParentStoreNames(contract, relation.relatedModelName)) stores.add(store);
  if (relation.cardinality === "N:1") return;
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
  let nestedParentRow = existingRow;

  if (Object.keys(scalarData).length > 0) {
    const storeName = getStoreName(contract, modelName);
    const keyPath = getKeyPath(contract, modelName);
    const key = extractKeyFromRow(existingRow, keyPath);
    const meta = makePlanMeta(contract);
    const patch = applyUpdateDefaults(contract.execution?.mutations.defaults, storeName, scalarData, defaultsCache);
    assertEnumValues(contract, modelName, patch);
    assertValidRecord(contract, modelName, "update", patch);
    const rows = await scope.execute({ meta, kind: "update", storeName, key, patch });
    await applyOnUpdateActions(scope, contract, modelName, [{ oldRow: existingRow, patch }]);
    const updated = rows[0];
    if (updated) {
      parentRow = absentAsNull(contract, modelName)(updated);
      nestedParentRow = parentRow;
    }
    if (childOwned.length > 0) {
      // A self-referencing onUpdate cascade can change this row after the initial write;
      // nested child mutations need the current values while the return stays the written snapshot.
      const keyFields = keyPathFields(keyPath);
      const keyValues = typeof keyPath === "string" ? [key] : (key as IDBValidKey[]);
      const byKey = andExpr(keyFields.map((field, i) => fieldFilter(field, "eq", keyValues[i])));
      const currentRows = await readMutationRows(scope, contract, modelName, byKey, 1);
      const current = currentRows[0];
      if (current) nestedParentRow = absentAsNull(contract, modelName)(current);
    }
  }

  for (const item of childOwned) {
    await applyChildOwnedMutation(
      scope,
      contract,
      modelName,
      nestedParentRow,
      item.relation,
      item.mutation,
      defaultsCache
    );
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
      throw new Error("disconnect() is only supported in updateFirst() nested mutations");
    }
    if (relation.cardinality === "M:N") throw new Error("M:N nested mutations are not supported");
    // An empty list names no row to unlink. Only disconnect() without an argument unlinks every related row.
    if (mutation.kind === "disconnect" && mutation.criteria?.length === 0) continue;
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
    if (criteria.length === 0) throw new Error(`${operation} requires a criterion`);
    criteria = [first!];
  }

  const filters: IdbFilterExpr[] = [];
  for (const criterion of criteria) {
    const filter = filterFromObject(contract, relation.relatedModelName, criterion);
    if (filter === undefined) throw new Error(`${operation} requires a non-empty criterion`);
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

  // A parent key with a null field references no child, so there is nothing to disconnect.
  if ([...parentValues.values()].some((value) => value === null || value === undefined)) return;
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
    const written = await writeMutationRows(scope, contract, modelName, {
      write: "put-merged",
      patch: sharedPatch,
      where,
    });
    // One patch serves every row, and it sets whole foreign keys, so one
    // check covers them. Without a written row there is nothing to check.
    if (written.length > 0) await validateScalarFks(scope, contract, modelName, sharedPatch);
    return;
  }
  // Every match is read before the first write, so a write cannot move a row
  // into or out of the match set.
  const meta = makePlanMeta(contract);
  const keyPath = getKeyPath(contract, modelName);
  const updates: UpdatedRow[] = [];
  for (const row of await readMutationRows(scope, contract, modelName, where)) {
    const patch = applyUpdateDefaults(defaults, storeName, setValues, defaultsCache);
    assertValidRecord(contract, modelName, "update", patch);
    const key = extractKeyFromRow(row, keyPath);
    await scope.execute({ meta, kind: "update", storeName, key, patch } as IdbAtomicPlan);
    updates.push({ oldRow: row, patch });
  }
  // Like one SQL `UPDATE`, the actions and checks run once every row is written.
  // A generated value can be a foreign key, or a field other rows reference.
  await applyOnUpdateActions(scope, contract, modelName, updates);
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
 * `true` when two joins pair the same fields, in any order. A parent-side
 * relation can list a compound join's fields in another order than the
 * foreign key does.
 */
function sameJoinPairs(
  leftLocal: readonly string[],
  leftTarget: readonly string[],
  rightLocal: readonly string[],
  rightTarget: readonly string[]
): boolean {
  if (leftLocal.length !== rightLocal.length || leftLocal.length !== leftTarget.length) return false;
  const pairs = new Map(leftLocal.map((field, index) => [field, leftTarget[index]]));
  return pairs.size === leftLocal.length && rightLocal.every((field, index) => pairs.get(field) === rightTarget[index]);
}

/**
 * Returns the child references to enforce when a row of `modelName` is
 * deleted or a referenced value changes, in the order Postgres runs their
 * actions.
 *
 * Actions live only on the `"N:1"` relation that holds the foreign key, as in
 * Prisma, so every such relation that points at this model becomes an edge
 * with its own actions, whether or not this model declares the inverse
 * relation. Postgres enforces the foreign key either way. An edge takes the
 * name of the parent-side relation when one is declared, so errors name the
 * relation the parent sees; otherwise it is named `Child.relation`.
 *
 * Postgres runs the foreign-key actions on a row in the order the constraints
 * were created. The order decides, for example, whether a cascade through one
 * foreign key removes the children another one would reject. Prisma 8
 * creates tables in name order and a table's foreign keys in the order its
 * relations are declared. The edges follow the same order: child tables by
 * name, then each child's foreign keys in declaration order.
 *
 * Authoring refuses a parent-side relation that no foreign key pairs with, so
 * every enforced relation has an edge here.
 */
function getChildEnforcementEdges(contract: IdbContract, modelName: string): ChildEnforcementEdge[] {
  let perContract = childEdgesCache.get(contract);
  if (!perContract) {
    perContract = new Map();
    childEdgesCache.set(contract, perContract);
  }
  const cached = perContract.get(modelName);
  if (cached) return cached;

  const parentSide = getRelationDefinitions(contract, modelName).filter((def) => def.cardinality !== "N:1");
  const edges: ChildEnforcementEdge[] = [];
  const childModels = Object.keys(domainModelsAtDefaultNamespace(contract.domain))
    .map((name) => ({ name, table: sqlTableName(contract, name) }))
    .sort((a, b) => (a.table < b.table ? -1 : a.table > b.table ? 1 : 0));
  for (const { name: childModelName } of childModels) {
    for (const { def: fk, storage } of getForeignKeysInOrder(contract, childModelName)) {
      if (fk.relatedModelName !== modelName) continue;
      const named = parentSide.find(
        (def) =>
          def.relatedModelName === childModelName &&
          sameJoinPairs(def.localFields, def.targetFields, fk.targetFields, fk.localFields)
      );
      edges.push({
        relationName: named?.relationName ?? `${childModelName}.${fk.relationName}`,
        relatedModelName: childModelName,
        relatedStoreName: getStoreName(contract, childModelName),
        cardinality: named?.cardinality ?? "1:N",
        localFields: fk.targetFields,
        targetFields: fk.localFields,
        onDelete: storage.onDelete ?? "noAction",
        onUpdate: storage.onUpdate ?? "noAction",
      });
    }
  }

  perContract.set(modelName, edges);
  return edges;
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
 * Writes `patch` to each of `rows`, one update by key, and returns the
 * foreign-key check to queue for each written row. The patch is checked
 * against the model only when there is a row to write, so an action with no
 * children never fails, as in Postgres.
 */
async function patchRows(
  scope: IdbTransactionScope,
  contract: IdbContract,
  modelName: string,
  rows: readonly Record<string, unknown>[],
  patch: Record<string, unknown>,
  writes: ActionWrites,
  satisfied?: SatisfiedForeignKey
): Promise<RowCheck[]> {
  if (rows.length === 0) return [];
  assertValidRecord(contract, modelName, "update", patch);
  const meta = makePlanMeta(contract);
  const storeName = getStoreName(contract, modelName);
  const keyPath = getKeyPath(contract, modelName);
  const checks: RowCheck[] = [];
  for (const row of rows) {
    const key = extractKeyFromRow(row, keyPath);
    await scope.execute({ meta, kind: "update", storeName, key, patch } as IdbAtomicPlan);
    // A field rewritten with its own value doesn't change the other foreign keys that share it.
    const changed = Object.keys(patch).filter((field) =>
      fieldValueChanged(contract, modelName, field, patch[field], row[field])
    );
    checks.push(writes.record(modelName, storeName, key, { ...row, ...patch }, changed, satisfied));
  }
  return checks;
}

/** Reads a field's literal `@default(...)` value from `IdbModelStorage.fieldDefaults`, if declared. */
function getFieldDefault(contract: IdbContract, modelName: string, fieldName: string): unknown {
  const model = domainModelsAtDefaultNamespace(contract.domain)[modelName];
  const storage = model?.storage as { fieldDefaults?: Record<string, unknown> } | undefined;
  const defaults = storage?.fieldDefaults;
  // A field can be named like an inherited property, such as `toString`.
  return defaults && Object.hasOwn(defaults, fieldName) ? defaults[fieldName] : undefined;
}

/**
 * Builds the patch for a `setDefault` referential action: each of the
 * relation's `targetFields` (the child's FK fields) reset to its own
 * declared literal default — not the parent's. A nullable field without one
 * resets to `null`, the default SQL gives such a column. Throws for a required
 * field without a default, which has nothing to reset to.
 */
function buildSetDefaultPatch(contract: IdbContract, def: RelationDefinition): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  const fields = domainModelsAtDefaultNamespace(contract.domain)[def.relatedModelName]?.fields;
  for (const targetField of def.targetFields) {
    const declared = getFieldDefault(contract, def.relatedModelName, targetField);
    const value = declared === undefined && fields?.[targetField]?.nullable ? null : declared;
    if (value === undefined) {
      throw new Error(
        `setDefault referential action on relation '${def.relationName}' requires field ` +
          `'${def.relatedModelName}.${targetField}' to be nullable or to declare a literal @default(...) value — ` +
          "no default is registered for that field."
      );
    }
    patch[targetField] = value;
  }
  return patch;
}

/**
 * Runs a queued foreign-key check for a row the statement or an action wrote.
 * It checks every foreign key of the row that the statement set or an action changed,
 * against parent rows that still exist, leaving out the rows in `deleted`.
 * A key with a null field isn't checked, like SQL's default `MATCH SIMPLE`.
 * Nothing is checked when the row was deleted, or written again, before the
 * check runs, as in Postgres.
 */
async function runRowCheck(
  scope: IdbTransactionScope,
  contract: IdbContract,
  check: RowCheck,
  writes: ActionWrites,
  deleted?: DeletedRows
): Promise<void> {
  if (deleted?.has(check.storeName, check.key)) return;
  const latest = writes.latest(check);
  if (!latest) return;
  const { row, fields, statementFields, satisfied } = latest;
  const meta = makePlanMeta(contract);
  for (const def of getRelationDefinitions(contract, check.modelName)) {
    if (def.cardinality !== "N:1") continue;
    if (!def.localFields.some((field) => fields.has(field))) continue;
    if (
      satisfied &&
      def.relatedModelName === satisfied.parentModel &&
      sameFields(def.localFields, satisfied.fields) &&
      sameFields(def.targetFields, satisfied.parentFields)
    ) {
      continue;
    }
    const values = def.localFields.map((field) => row[field]);
    if (values.some((value) => value === null || value === undefined)) continue;
    if (writes.hasFoundParent(def.relatedModelName, def.targetFields, values)) continue;
    const filter = deleted?.filterFor(contract, def.relatedModelName);
    if (await rowExists(scope, contract, meta, def.relatedModelName, def.targetFields, values, filter)) {
      writes.foundParent(def.relatedModelName, def.targetFields, values);
      continue;
    }
    if (!def.localFields.some((field) => fields.has(field) && !statementFields.has(field)))
      throw missingParent(def, values);
    throw new Error(
      `FK violation on relation '${def.relationName}': a referential action set ${check.modelName} ` +
        `'${keyToken(check.key)}' to ${describeTuple(def.localFields, values)}, but no ${def.relatedModelName} with ` +
        `${describeTuple(def.targetFields, values)} exists. A setDefault action needs a @default(...) that references an existing row.`
    );
  }
}

/**
 * Adds the parent stores of `childModel`'s foreign keys that share a field
 * with `fields`, which an action writes. The child's row check reads them.
 */
function addActionCheckStores(
  contract: IdbContract,
  childModel: string,
  fields: readonly string[],
  stores: Set<string>
): void {
  for (const def of getRelationDefinitions(contract, childModel)) {
    if (def.cardinality === "N:1" && def.localFields.some((field) => fields.includes(field))) {
      stores.add(def.relatedStoreName);
    }
  }
}

// ── Update referential action enforcement ─────────────────────────────────────

/**
 * Collects every store an `onUpdate`-enforced write to `modelName` might
 * touch: the model's own store, plus the store of each child reference whose
 * referenced fields appear in the raw patch. It checks field *presence*, not
 * whether the value changes, since the current row isn't read yet when this
 * runs. {@link addOnUpdateStores} describes how the walk continues past a
 * child.
 *
 * Returns `enforces: false` when no `onUpdate` enforcement can apply to this
 * write. Callers then keep the blind-write path instead of reading each row
 * first. The flag is explicit because a self-relation adds no store beyond
 * the model's own, so the store count can't tell the two cases apart.
 */
export function collectOnUpdateEnforcementStoreNames(
  contract: IdbContract,
  modelName: string,
  data: Record<string, unknown>
): { storeNames: string[]; enforces: boolean } {
  const stores = new Set([getStoreName(contract, modelName)]);
  addOnUpdateStores(contract, modelName, Object.keys(data), stores, new Map());
  const enforces = getChildEnforcementEdges(contract, modelName).some((edge) =>
    edge.localFields.some((f) => f in data)
  );
  return { storeNames: [...stores], enforces };
}

/** A row an update wrote: its values before the write, and the patch the write applied. */
export interface UpdatedRow {
  readonly oldRow: Record<string, unknown>;
  readonly patch: Record<string, unknown>;
}

/** A queued event for a row an update or an action wrote, whose referenced values may have changed. */
type UpdatedEvent = { readonly kind: "updated"; readonly modelName: string } & UpdatedRow;

/**
 * Queues the update event and then the foreign-key check of each child an
 * action wrote, one child at a time, as Postgres queues a row's action
 * triggers before its check triggers. `checks` holds one check per child, in
 * the same order.
 */
function queueChildWrites(
  enqueue: (event: UpdatedEvent | RowCheck) => void,
  modelName: string,
  children: readonly Record<string, unknown>[],
  patch: Record<string, unknown>,
  checks: readonly RowCheck[]
): void {
  for (const [position, child] of children.entries()) {
    enqueue({ kind: "updated", modelName, oldRow: child, patch });
    const check = checks[position];
    if (check) enqueue(check);
  }
}

/**
 * Runs the `onUpdate` actions and the foreign-key checks for rows of
 * `modelName` that one update statement has already written, the way Postgres
 * runs them. Call it after the statement writes every row it changes. The
 * transaction must roll back if this throws.
 *
 * Postgres queues each changed row's foreign-key actions, then the check of
 * the row's own foreign keys, and runs the queue in order. An action that changes child rows writes them at once and queues
 * their own actions at the end of the queue. So:
 *
 * - Actions run for one row at a time, in the order of
 *   {@link getChildEnforcementEdges}.
 * - `restrict` and `noAction` reject the update when a child still references
 *   the row's old values. `noAction` passes when another row now holds those
 *   values, as Postgres's `NO ACTION` check does: an earlier action of the
 *   same statement can give another row the values this row gave up.
 * - `cascade`, `setNull` and `setDefault` write the children and queue their
 *   own `onUpdate` actions, in case the children's changed fields are
 *   referenced in turn. Postgres changes the children with an `UPDATE`, which
 *   queues those actions like any other update.
 * - Each child an action writes has its changed foreign keys checked once the
 *   events queued before the check have run. A `setDefault` with no matching
 *   children doesn't build its default.
 *
 * Only fields the patch changes are enforced. Children are matched against
 * the old values, and a compound reference is matched as one tuple.
 *
 * Writing the row first means a check never sees the row's own old values,
 * and the update reaches the outbox before the child updates it causes. The
 * sync server applies events in that order, and its database cascades the
 * parent's change itself.
 */
export async function applyOnUpdateActions(
  scope: IdbTransactionScope,
  contract: IdbContract,
  modelName: string,
  updates: readonly UpdatedRow[]
): Promise<void> {
  const writes = new ActionWrites();
  const storeName = getStoreName(contract, modelName);
  const keyPath = getKeyPath(contract, modelName);
  // An action can give another row the value a foreign key of an updated row needs, so the row's
  // check waits for the actions queued before it.
  const queue = updates.flatMap(({ oldRow, patch }): Array<UpdatedEvent | RowCheck> => {
    const key = extractKeyFromRow(oldRow, keyPath);
    return [
      { kind: "updated", modelName, oldRow, patch },
      writes.recordStatementRow(modelName, storeName, key, { ...oldRow, ...patch }, Object.keys(patch)),
    ];
  });
  const enqueue = (event: UpdatedEvent | RowCheck): void => {
    queue.push(event);
  };
  for (let i = 0; i < queue.length; i++) {
    const event = queue[i]!;
    if (event.kind === "rowCheck") await runRowCheck(scope, contract, event, writes);
    else await runUpdatedEvent(scope, contract, event, enqueue, writes);
  }
}

/**
 * Runs the `onUpdate` actions for a row another database has already updated,
 * such as a change pulled from a sync server. That database accepted the
 * update, so this only writes the children it changed: `restrict` and
 * `noAction` never reject the update, and the children's foreign keys aren't
 * checked, since their new parent may not exist here. `scope` must span
 * {@link collectOnUpdateClosureStoreNames}.
 */
export async function applyAcceptedOnUpdateActions(
  scope: IdbTransactionScope,
  contract: IdbContract,
  modelName: string,
  update: UpdatedRow
): Promise<void> {
  const queue: UpdatedEvent[] = [{ kind: "updated", modelName, ...update }];
  const writes = new ActionWrites();
  const enqueue = (event: UpdatedEvent | RowCheck): void => {
    if (event.kind === "updated") queue.push(event);
  };
  for (let i = 0; i < queue.length; i++) {
    await runUpdatedEvent(scope, contract, queue[i]!, enqueue, writes, undefined, { accepted: true });
  }
}

/**
 * Runs the `onUpdate` actions of one updated row, as
 * {@link applyOnUpdateActions} describes. Inside a delete statement,
 * `deleted` holds the rows it removes: they neither restrict the update nor
 * receive its writes, since Postgres has already deleted them. With
 * `accepted`, the update can't be rejected any more, so nothing restricts it.
 */
async function runUpdatedEvent(
  scope: IdbTransactionScope,
  contract: IdbContract,
  event: UpdatedEvent,
  enqueue: (event: UpdatedEvent | RowCheck) => void,
  writes: ActionWrites,
  deleted?: DeletedRows,
  { accepted = false }: { readonly accepted?: boolean } = {}
): Promise<void> {
  const { modelName: model, oldRow } = event;
  const keyPath = getKeyPath(contract, model);
  const patch = preserveDecimalKeySpelling(contract, model, event.patch, extractKeyFromRow(oldRow, keyPath));
  const meta = makePlanMeta(contract);
  for (const edge of getChildEnforcementEdges(contract, model)) {
    const changedFields = edge.localFields.filter(
      (f) => f in patch && fieldValueChanged(contract, model, f, patch[f], oldRow[f])
    );
    if (changedFields.length === 0) continue;

    const restricted = (): Error =>
      new Error(
        `Cannot update ${model} '${keyToken(extractKeyFromRow(oldRow, keyPath))}': changing field(s) ${changedFields.join(", ")} ` +
          `is blocked, because child records on relation '${edge.relationName}' still reference the old values. ` +
          `Update or remove those children first, or declare onUpdate: Cascade, SetNull or SetDefault on the foreign-key relation in ${edge.relatedModelName}.`
      );
    const childRemains = (): Promise<boolean> => {
      const values = referencedValues(edge, oldRow);
      if (!values) return Promise.resolve(false);
      const filter = deleted?.filterFor(contract, edge.relatedModelName);
      return rowExists(scope, contract, meta, edge.relatedModelName, edge.targetFields, values, filter);
    };
    const children = async (): Promise<Record<string, unknown>[]> => {
      const rows = await readChildren(scope, contract, edge, oldRow);
      if (!deleted?.hasAny(edge.relatedStoreName)) return rows;
      const childKeyPath = getKeyPath(contract, edge.relatedModelName);
      return rows.filter((row) => !deleted.has(edge.relatedStoreName, extractKeyFromRow(row, childKeyPath)));
    };
    switch (edge.onUpdate) {
      case "noAction":
      case "restrict": {
        if (accepted || !(await childRemains())) break;
        if (
          edge.onUpdate === "noAction" &&
          (await referencedValuesHeld(scope, contract, model, edge, oldRow, deleted))
        ) {
          break;
        }
        throw restricted();
      }
      case "cascade": {
        const childPatch: Record<string, unknown> = {};
        edge.localFields.forEach((field, index) => {
          if (changedFields.includes(field)) childPatch[edge.targetFields[index]!] = patch[field];
        });
        const rows = await children();
        // Inside a delete, a row the delete removes may still hold a unique value the cascade writes.
        if (deleted) await releaseHeldEntries(scope, contract, edge, rows, childPatch, deleted, "cascade");
        // The children now hold the row's new values, so that foreign key needs no check.
        const satisfied = { parentModel: model, fields: edge.targetFields, parentFields: edge.localFields };
        const checks = await patchRows(scope, contract, edge.relatedModelName, rows, childPatch, writes, satisfied);
        queueChildWrites(enqueue, edge.relatedModelName, rows, childPatch, checks);
        break;
      }
      case "setNull": {
        const childPatch = Object.fromEntries(edge.targetFields.map((field) => [field, null]));
        const rows = await children();
        const checks = await patchRows(scope, contract, edge.relatedModelName, rows, childPatch, writes);
        queueChildWrites(enqueue, edge.relatedModelName, rows, childPatch, checks);
        break;
      }
      case "setDefault": {
        const rows = await children();
        if (rows.length === 0) break;
        const childPatch = buildSetDefaultPatch(contract, edge);
        if (deleted) await releaseHeldEntries(scope, contract, edge, rows, childPatch, deleted, "setDefault");
        const checks = await patchRows(scope, contract, edge.relatedModelName, rows, childPatch, writes);
        queueChildWrites(enqueue, edge.relatedModelName, rows, childPatch, checks);
        // A default equal to the row's old values leaves the children referencing them.
        // Postgres runs its NO ACTION check right after the action.
        if (
          !accepted &&
          (await childRemains()) &&
          !(await referencedValuesHeld(scope, contract, model, edge, oldRow, deleted))
        ) {
          throw restricted();
        }
        break;
      }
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

    const exists = await rowExists(scope, contract, meta, def.relatedModelName, def.targetFields, values);
    if (!exists) throw missingParent(def, values);
  }
}

/** The error for a foreign key the caller set to values no parent row holds. */
function missingParent(def: RelationDefinition, values: readonly unknown[]): Error {
  return new Error(
    `FK violation on relation '${def.relationName}': no ${def.relatedModelName} with ${describeTuple(def.targetFields, values)}`
  );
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
 * Adds the stores the `onUpdate` actions reach when an update to `modelName`
 * writes `fields`: the store of each child relation that references one of
 * them. An action that writes the children runs their own `onUpdate` actions
 * in turn, so the walk continues with the child fields it writes. It leaves
 * out relations on other fields, such as the child's primary key, since the
 * open transaction blocks other writes to every store it holds.
 *
 * `visited` holds the fields already walked per model. Another path can reach
 * the same model through a different field, and other relations count then.
 */
function addOnUpdateStores(
  contract: IdbContract,
  modelName: string,
  fields: readonly string[],
  stores: Set<string>,
  visited: Map<string, Set<string>>
): void {
  const seen = visited.get(modelName) ?? new Set<string>();
  visited.set(modelName, seen);
  const changed = new Set(fields.filter((field) => !seen.has(field)));
  for (const field of changed) seen.add(field);

  for (const edge of getChildEnforcementEdges(contract, modelName)) {
    if (!edge.localFields.some((field) => changed.has(field))) continue;
    stores.add(edge.relatedStoreName);
    if (!writesChildren(edge.onUpdate)) continue;
    // A cascade copies only the changed fields. The other actions write the whole foreign key.
    const written =
      edge.onUpdate === "cascade"
        ? edge.targetFields.filter((_, index) => changed.has(edge.localFields[index]!))
        : edge.targetFields;
    addActionCheckStores(contract, edge.relatedModelName, written, stores);
    addOnUpdateStores(contract, edge.relatedModelName, written, stores, visited);
  }
}

/** `true` for the actions that write the children: `cascade`, `setNull` and `setDefault`. */
function writesChildren(action: IdbReferentialAction): boolean {
  return action !== "noAction" && action !== "restrict";
}

/**
 * Every store an `onUpdate` enforcement on `modelName` could touch, whichever
 * fields the write sets. Use it to open a transaction before the write's
 * fields are known.
 */
export function collectOnUpdateClosureStoreNames(contract: IdbContract, modelName: string): string[] {
  const stores = new Set([getStoreName(contract, modelName)]);
  const referenced = getChildEnforcementEdges(contract, modelName).flatMap((edge) => edge.localFields);
  addOnUpdateStores(contract, modelName, referenced, stores, new Map());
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
    const meta = makePlanMeta(contract);
    const where = filters.length === 0 ? undefined : andExpr(filters);
    // A cursor write visits rows in key order, so an order or offset needs the rows read first.
    if (!windowed && !enforcesOnUpdate && !needsRowForFks && !options.operations?.length && !defaultsPerRow) {
      const rows = await writeMutationRows(scope, contract, modelName, {
        write: "put-merged",
        patch,
        ...(take === undefined ? {} : { take }),
        ...(where === undefined ? {} : { where }),
      });
      // Every row gets the same foreign keys, so one check covers them. Without a row there is nothing to check.
      if (rows.length > 0) await validateScalarFks(scope, contract, modelName, patch);
      return rows;
    }

    // Enforcement needs the preimage for changed referenced fields and for
    // compound foreign keys whose other fields are absent from the patch.
    const oldRows = await readMutationRows(scope, contract, modelName, where, take, window);
    const keyPath = getKeyPath(contract, modelName);
    const results: Record<string, unknown>[] = [];
    const updates: UpdatedRow[] = [];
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
      const key = extractKeyFromRow(oldRow, keyPath);
      const rows = await scope.execute({ meta, kind: "update", storeName, key, patch: rowPatch } as IdbAtomicPlan);
      const updated = rows[0];
      if (updated) results.push(updated);
      updates.push({ oldRow, patch: rowPatch });
    }
    // Like one SQL `UPDATE`, the actions and checks run once every row is written.
    await applyOnUpdateActions(scope, contract, modelName, updates);
    return results;
  });
  // The rows come straight from the store, so a field added after they were written is absent.
  return updatedRows.map(absentAsNull(contract, modelName));
}

// ── Delete referential action enforcement ─────────────────────────────────────

/**
 * Returns true if the model has at least one child reference to enforce on
 * delete. Every such reference has an `onDelete` action, `noAction` by
 * default.
 */
export function hasEnforceableChildRelations(contract: IdbContract, modelName: string): boolean {
  return getChildEnforcementEdges(contract, modelName).length > 0;
}

/**
 * The store of `modelName`, the store of every model it has a relation to, in
 * either direction, and the stores a nested write through each relation may
 * touch. It leaves out stores no nested write can reach, since an open
 * transaction blocks other writes to every store it holds.
 */
export function collectRelatedStoreNames(contract: IdbContract, modelName: string): string[] {
  const stores = new Set([getStoreName(contract, modelName)]);
  for (const def of getRelationDefinitions(contract, modelName)) addNestedWriteStores(contract, def, stores);
  return [...stores];
}

/**
 * Transitively walks the `onDelete` cascade graph from `modelName`, collecting
 * every store a recursive delete might touch. `cascade` edges are walked
 * further, since a cascaded child's own children may cascade too. `setNull`
 * and `setDefault` edges add the stores the children's own `onUpdate`
 * actions reach. Restricting edges need only their store, which is read
 * once. IndexedDB needs every store before the transaction opens, so the walk
 * visits each model once and ends even on a self-relation or a cycle of
 * cascades.
 */
export function collectDeleteStoreNames(contract: IdbContract, modelName: string): string[] {
  const stores = new Set<string>();
  const visitedModels = new Set<string>();
  const visitedUpdates = new Map<string, Set<string>>();

  /** Collect cascade stores once per model so cyclic relations cannot recurse indefinitely. */
  function walk(mName: string): void {
    if (visitedModels.has(mName)) return;
    visitedModels.add(mName);
    stores.add(getStoreName(contract, mName));
    for (const edge of getChildEnforcementEdges(contract, mName)) {
      stores.add(edge.relatedStoreName);
      if (edge.onDelete === "cascade") walk(edge.relatedModelName);
      if (edge.onDelete === "setNull" || edge.onDelete === "setDefault") {
        addActionCheckStores(contract, edge.relatedModelName, edge.targetFields, stores);
        addOnUpdateStores(contract, edge.relatedModelName, edge.targetFields, stores, visitedUpdates);
      }
    }
  }

  walk(modelName);
  return [...stores];
}

/**
 * A queued event of a delete statement: a deleted row whose children need
 * their `onDelete` actions, a child row an action wrote, whose own `onUpdate`
 * actions run, or a child row's foreign-key check.
 */
type DeleteEvent =
  | {
      readonly kind: "deleted";
      readonly modelName: string;
      readonly row: Record<string, unknown>;
      /** The row's index in {@link DeletedRows}. */
      readonly index: number;
    }
  | UpdatedEvent
  | RowCheck;

/**
 * Runs the `onDelete` actions for `rows` of `modelName`, which one delete
 * statement removes, the way Postgres runs them. Returns the rows the
 * statement removes, `rows` first; nothing is deleted from a store yet.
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
 * - `setNull` and `setDefault` write the children that are not being deleted
 *   and queue the children's own `onUpdate` actions, as
 *   {@link applyOnUpdateActions} runs them. Each written child's foreign keys
 *   are checked once the events queued before the check have run. A
 *   `setDefault` with no matching children doesn't build its default.
 *
 * The order matters. A `restrict` that runs before a cascade removes the
 * child it checks rejects the delete, and one that runs after passes.
 */
async function runDeleteActions(
  scope: IdbTransactionScope,
  contract: IdbContract,
  modelName: string,
  rows: readonly Record<string, unknown>[]
): Promise<DeletedRows> {
  const deleted = new DeletedRows();
  const writes = new ActionWrites();
  const queue: DeleteEvent[] = [];
  const markDeleted = (model: string, row: Record<string, unknown>): { index: number; added: boolean } => {
    const storeName = getStoreName(contract, model);
    const marked = deleted.add(model, storeName, extractKeyFromRow(row, getKeyPath(contract, model)), row);
    writes.forgetParents();
    if (marked.added) {
      queue.push({ kind: "deleted", modelName: model, row, index: marked.index });
      // A row with no child references has no actions to run.
      if (getChildEnforcementEdges(contract, model).length === 0) deleted.markProcessed(marked.index);
    }
    return marked;
  };
  for (const row of rows) markDeleted(modelName, row);
  const enqueue = (event: UpdatedEvent | RowCheck): void => {
    queue.push(event);
  };

  for (let i = 0; i < queue.length; i++) {
    const event = queue[i]!;
    if (event.kind === "rowCheck") {
      await runRowCheck(scope, contract, event, writes, deleted);
      continue;
    }
    if (event.kind === "updated") {
      await runUpdatedEvent(scope, contract, event, enqueue, writes, deleted);
      continue;
    }

    const { modelName: model, row, index } = event;
    const edges = getChildEnforcementEdges(contract, model);
    for (const [edgePosition, edge] of edges.entries()) {
      switch (edge.onDelete) {
        case "noAction":
        case "restrict": {
          if (
            (await liveChildExists(scope, contract, edge, row, deleted)) &&
            !(edge.onDelete === "noAction" && (await referencedValuesHeld(scope, contract, model, edge, row, deleted)))
          ) {
            throw deleteRestricted(contract, model, row, edge);
          }
          // The children left are being deleted. Link them so they leave their stores first.
          if (deleted.hasAny(edge.relatedStoreName)) await liveChildren(scope, contract, edge, row, index, deleted);
          break;
        }
        case "cascade": {
          for (const child of await liveChildren(scope, contract, edge, row, index, deleted)) {
            deleted.link(index, markDeleted(edge.relatedModelName, child).index);
          }
          break;
        }
        case "setNull": {
          const children = await liveChildren(scope, contract, edge, row, index, deleted);
          const childPatch = Object.fromEntries(edge.targetFields.map((field) => [field, null]));
          const checks = await patchRows(scope, contract, edge.relatedModelName, children, childPatch, writes);
          queueChildWrites(enqueue, edge.relatedModelName, children, childPatch, checks);
          break;
        }
        case "setDefault": {
          const children = await liveChildren(scope, contract, edge, row, index, deleted);
          if (children.length === 0) break;
          const childPatch = buildSetDefaultPatch(contract, edge);
          await releaseHeldEntries(scope, contract, edge, children, childPatch, deleted, "setDefault", {
            index,
            edgePosition,
          });
          const checks = await patchRows(scope, contract, edge.relatedModelName, children, childPatch, writes);
          queueChildWrites(enqueue, edge.relatedModelName, children, childPatch, checks);
          // A default equal to the deleted row's values leaves the children referencing it. Postgres
          // runs its NO ACTION check right after the action, before any later action can delete them.
          if (
            (await liveChildExists(scope, contract, edge, row, deleted)) &&
            !(await referencedValuesHeld(scope, contract, model, edge, row, deleted))
          ) {
            throw deleteRestricted(contract, model, row, edge);
          }
          break;
        }
      }
    }
    deleted.markProcessed(index);
  }
  return deleted;
}

/** The deleted row whose actions are running, and the position of the action in its edge list. */
interface RunningAction {
  readonly index: number;
  readonly edgePosition: number;
}

/**
 * Removes the deleted rows that still hold a unique-index entry a `setDefault`
 * patch, or a cascade inside a delete, is about to give one of `children`.
 * Postgres removes a statement's deleted rows at once, so their entries are
 * free, but here they stay in their stores until the statement ends.
 *
 * A holder leaves its store early, together with the deleted rows below it
 * and children first, once no more rows that reference any of them can be
 * found: each one's own actions have run, or no row references it through
 * the ones still to run. Otherwise this throws, since the sync server needs
 * those rows deleted first. `running` names the deleted row whose action
 * calls this; it is absent when the action belongs to a row an action updated.
 */
async function releaseHeldEntries(
  scope: IdbTransactionScope,
  contract: IdbContract,
  edge: ChildEnforcementEdge,
  children: readonly Record<string, unknown>[],
  patch: Record<string, unknown>,
  deleted: DeletedRows,
  action: "setDefault" | "cascade",
  running?: RunningAction
): Promise<void> {
  const storeName = edge.relatedStoreName;
  if (!deleted.hasAny(storeName)) return;
  const catalog = buildCatalog(contract, storeName, edge.relatedModelName);
  const indexes = catalog.indexes.filter(
    (index) => index.unique && index.indexName !== undefined && index.fields.some((field) => field in patch)
  );
  if (indexes.length === 0) return;
  const meta = makePlanMeta(contract);
  const childKeyPath = getKeyPath(contract, edge.relatedModelName);
  for (const child of children) {
    const patched = { ...child, ...patch };
    for (const index of indexes) {
      for (const token of indexEntryTokens(patched, index, catalog)) {
        for (const holder of deleted.holdersOf(storeName, index, catalog, token)) {
          const subtree = deleted.subtree(holder);
          for (const unfinished of subtree.unfinished) {
            const fromEdge = running && unfinished === running.index ? running.edgePosition + 1 : 0;
            const { modelName, row } = deleted.rowAt(unfinished);
            if (await isReferenced(scope, contract, modelName, row, fromEdge)) {
              const holderName = `${edge.relatedModelName} '${keyToken(deleted.rowAt(holder).key)}'`;
              const blockerName = `${modelName} '${keyToken(deleted.rowAt(unfinished).key)}'`;
              const blocked =
                unfinished === holder
                  ? "and rows still reference it through actions that haven't run"
                  : `and ${blockerName}, which it removes with it, is still referenced through actions that haven't run`;
              throw new Error(
                `Cannot set ${edge.relatedModelName} '${keyToken(extractKeyFromRow(child, childKeyPath))}' ${action === "setDefault" ? "to its default" : "to its parent's new values"} on relation '${edge.relationName}': ` +
                  `${holderName}, which this delete also removes, still holds that value in unique index '${index.indexName}', ${blocked}. ` +
                  `Change or delete the rows that reference ${blockerName} first, then retry.`
              );
            }
            // No row references it now through the actions still to run.
            deleted.markProcessed(unfinished);
          }
          for (const rowIndex of subtree.order) {
            const { storeName: rowStore, key } = deleted.rowAt(rowIndex);
            await scope.execute({ meta, kind: "delete", storeName: rowStore, key } as IdbAtomicPlan);
            deleted.markRemoved(rowIndex);
          }
        }
      }
    }
  }
}

/**
 * `true` if any row references `row` through `modelName`'s child references
 * from `fromEdge` on. A child that a `setNull` or `setDefault` action changes
 * counts too: a later action of the same statement may still delete it, and
 * its delete must reach the outbox before `row`'s.
 */
async function isReferenced(
  scope: IdbTransactionScope,
  contract: IdbContract,
  modelName: string,
  row: Record<string, unknown>,
  fromEdge: number
): Promise<boolean> {
  const meta = makePlanMeta(contract);
  for (const edge of getChildEnforcementEdges(contract, modelName).slice(fromEdge)) {
    if (await childExists(scope, contract, meta, edge, row)) return true;
  }
  return false;
}

function deleteRestricted(
  contract: IdbContract,
  modelName: string,
  row: Record<string, unknown>,
  edge: ChildEnforcementEdge
): Error {
  const rowKey = keyToken(extractKeyFromRow(row, getKeyPath(contract, modelName)));
  return new Error(
    `Cannot delete ${modelName} '${rowKey}': child records exist on relation '${edge.relationName}'. ` +
      `Delete those children first, or declare onDelete: Cascade, SetNull or SetDefault on the foreign-key relation in ${edge.relatedModelName}.`
  );
}

/**
 * `true` if a live row of `modelName` now holds the values `row` held in the
 * fields `edge` references. Postgres's NO ACTION check passes in that case,
 * since the children still reference an existing row: an earlier action of
 * the same statement can give another row the values `row` gave up.
 * RESTRICT skips this check.
 */
async function referencedValuesHeld(
  scope: IdbTransactionScope,
  contract: IdbContract,
  modelName: string,
  edge: ChildEnforcementEdge,
  row: Record<string, unknown>,
  deleted?: DeletedRows
): Promise<boolean> {
  const values = referencedValues(edge, row);
  if (!values) return false;
  const filter = deleted?.filterFor(contract, modelName);
  return rowExists(scope, contract, makePlanMeta(contract), modelName, edge.localFields, values, filter);
}

/**
 * `true` if a child that the statement doesn't delete references the deleted
 * `row` through `edge`. It stops at the first such child.
 */
async function liveChildExists(
  scope: IdbTransactionScope,
  contract: IdbContract,
  edge: ChildEnforcementEdge,
  row: Record<string, unknown>,
  deleted: DeletedRows
): Promise<boolean> {
  const values = referencedValues(edge, row);
  if (!values) return false;
  const filter = deleted.filterFor(contract, edge.relatedModelName);
  const meta = makePlanMeta(contract);
  return rowExists(scope, contract, meta, edge.relatedModelName, edge.targetFields, values, filter);
}

/**
 * Reads the children that reference the deleted `row` through `edge` and
 * returns those that are not being deleted. Each child that is being deleted
 * is linked after `row` instead, so it is deleted first. The sync server
 * applies each delete on its own, and while a child still references its
 * parent there, the parent's delete would cascade to it, null its foreign
 * key, or be rejected.
 */
async function liveChildren(
  scope: IdbTransactionScope,
  contract: IdbContract,
  edge: ChildEnforcementEdge,
  row: Record<string, unknown>,
  index: number,
  deleted: DeletedRows
): Promise<Record<string, unknown>[]> {
  const childKeyPath = getKeyPath(contract, edge.relatedModelName);
  const live: Record<string, unknown>[] = [];
  for (const child of await readChildren(scope, contract, edge, row)) {
    const childIndex = deleted.indexOf(edge.relatedStoreName, extractKeyFromRow(child, childKeyPath));
    if (childIndex === undefined) live.push(child);
    else deleted.link(index, childIndex);
  }
  return live;
}

/**
 * Deletes the rows a delete statement removed from their stores, children
 * first, in the order {@link liveChildren} explains.
 */
async function deleteFoundRows(scope: IdbTransactionScope, contract: IdbContract, deleted: DeletedRows): Promise<void> {
  const meta = makePlanMeta(contract);
  for (const { storeName, key } of deleted.childrenFirst()) {
    await scope.execute({ meta, kind: "delete", storeName, key } as IdbAtomicPlan);
  }
}

/**
 * Deletes `row` of `modelName` inside `scope` and runs its `onDelete`
 * actions, as {@link executeDeleteWithReferentialActions} does. For callers
 * that already hold a transaction, such as sync pull.
 */
export async function deleteRowWithReferentialActions(
  scope: IdbTransactionScope,
  contract: IdbContract,
  modelName: string,
  row: Record<string, unknown>
): Promise<void> {
  await deleteFoundRows(scope, contract, await runDeleteActions(scope, contract, modelName, [row]));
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
