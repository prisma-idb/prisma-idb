import { INT32_RANGE, isIntegerIn } from "@prisma/orm-framework/components/codec";
import type { Contract } from "@prisma/orm-framework/contract/types";
import type { TargetBoundComponentDescriptor } from "@prisma/orm-framework/components/components";
import type {
  MigrationOperationPolicy,
  MigrationPlanWithAuthoringSurface,
  MigrationPlanner,
  MigrationPlannerConflict,
  MigrationPlannerResult,
  MigrationScaffoldContext,
  PlanOrigin,
  ResolvedMigrationStatement,
} from "@prisma/orm-framework/components/control";
import type {
  IdbIndexDefinition,
  IdbRecordField,
  IdbRecordFieldType,
  IdbRecordShape,
  IdbStoreDefinition,
} from "./idb-contract-types";
import { keyPathFields } from "./idb-contract-types";
import { isDecimalString } from "./decimal-compare";
import {
  defaultIfMissing,
  placeholder,
  transformRecordsOp,
  createMarkerStoreOp,
  IDB_MARKER_STORE,
  type IdbDdlOp,
  type IdbValueTransform,
} from "./migration-factories";
import { dataLossOf } from "./plan-subjects";
import { planStatements, type StatementPlan, type StoreStatementPlan } from "./plan-statements";
import type { IdbSchemaDiffInput } from "./schema-diff";
import { diffIdbSchema } from "./schema-diff";

// ── Plan type ─────────────────────────────────────────────────────────────────

/**
 * IDB-specific migration plan.
 *
 * Extends `MigrationPlanWithAuthoringSurface` by narrowing `operations` to
 * `readonly IdbDdlOp[]`. This is a valid covariant narrowing because
 * `IdbDdlOp extends MigrationPlanOperation`.
 */
export interface IdbMigrationPlanWithAuthoring extends MigrationPlanWithAuthoringSurface {
  readonly operations: readonly IdbDdlOp[];
}

// ── Contract → schema IR extraction ──────────────────────────────────────────

/**
 * The `storage` section of a raw contract, or `null` when the contract has
 * none. Contracts arrive as `unknown` / `Contract` at planner call sites, so
 * the lookup is dynamic.
 */
function contractStorage(contract: unknown): Record<string, unknown> | null {
  if (contract === null || typeof contract !== "object") return null;
  const storage = (contract as Record<string, unknown>)["storage"];
  return storage !== null && typeof storage === "object" ? (storage as Record<string, unknown>) : null;
}

/**
 * Extract an `IdbSchemaDiffInput` from a raw contract object.
 *
 * Returns `null` for a null contract (fresh database — no prior schema).
 */
export function contractToIdbSchema(contract: unknown): IdbSchemaDiffInput | null {
  const stores = contractStorage(contract)?.["stores"];
  if (stores === null || typeof stores !== "object") return null;
  return { stores: stores as Record<string, IdbStoreDefinition> };
}

/** Reads the storage identity used by migration endpoints and marker checks. */
function extractStorageHash(contract: unknown): string {
  const hash = contractStorage(contract)?.["storageHash"];
  return typeof hash === "string" ? hash : "unknown";
}

// ── TypeScript scaffold renderer ──────────────────────────────────────────────

/**
 * The comment an empty migration has until its author replaces it with operations. The `prisma-idb`
 * commands look for it to tell an unwritten migration from one that is empty on purpose.
 */
export const EMPTY_MIGRATION_COMMENT = "Add this migration's operations here, then run this file to write ops.json.";

/**
 * Render a class-based `migration.ts` scaffold from a planner-derived ops
 * list plus the `describe()` identity bookends. The output is the
 * canonical authoring surface — identical in shape to vendor's Postgres
 * `renderCallsToTypeScript` (shebang → imports → class → describe →
 * operations → MigrationCLI.run).
 *
 * Exported so callers that need to render a scaffold from a modified ops
 * list (e.g. an extension-space baseline that strips the marker-store op —
 * see `migration-plan.ts`) can bypass `plan.renderTypeScript()`, which
 * always renders the planner's original `plan.operations`.
 */
export function renderMigrationTs(input: {
  readonly fromHash: string | null;
  readonly toHash: string;
  readonly ops: readonly IdbDdlOp[];
  /** The comment that stands in for the operations when `ops` is empty. */
  readonly emptyComment?: string;
}): string {
  const { fromHash, toHash, ops } = input;
  const emptyComment = input.emptyComment ?? "No record or schema operations are needed for this migration.";

  const factoryImports = collectFactoryImports(ops);
  const importList = ["Migration", "MigrationCLI", ...factoryImports].join(", ");

  const operationsBlock =
    ops.length === 0
      ? ["    return [", `      // ${emptyComment}`, "    ];"].join("\n")
      : ["    return [", ops.map((op) => `      ${renderOpCall(op)},`).join("\n"), "    ];"].join("\n");

  return [
    "#!/usr/bin/env -S npx tsx",
    `import { ${importList} } from "@prisma-idb/target-idb/migration";`,
    "",
    "export default class M extends Migration {",
    "  override describe() {",
    "    return {",
    `      from: ${JSON.stringify(fromHash)},`,
    `      to: ${JSON.stringify(toHash)},`,
    "    };",
    "  }",
    "",
    "  override get operations() {",
    operationsBlock,
    "  }",
    "}",
    "",
    "MigrationCLI.run(import.meta.url, M);",
    "",
  ].join("\n");
}

/** Collects the factory names needed by the rendered migration scaffold. */
function collectFactoryImports(ops: readonly IdbDdlOp[]): string[] {
  const names = new Set<string>();
  for (const op of ops) {
    switch (op.kind) {
      case "transformRecords":
        names.add("transformRecordsOp");
        for (const transform of Object.values(op.fields ?? {})) names.add(transform.kind);
        break;
      case "createObjectStore":
        names.add(
          op.storeName === IDB_MARKER_STORE && op.label === createMarkerStoreOp().label
            ? "createMarkerStoreOp"
            : "createObjectStoreOp"
        );
        break;
      case "dropObjectStore":
        names.add("dropObjectStoreOp");
        break;
      case "createIndex":
        names.add("createIndexOp");
        break;
      case "dropIndex":
        names.add("dropIndexOp");
        break;
      case "rebuildObjectStore":
        names.add("rebuildObjectStoreOp");
        break;
    }
  }
  return [...names].sort();
}

/**
 * Render an `IdbIndexDefinition` as an object-literal source fragment.
 *
 * `unique`/`multiEntry` are rendered only when actually present on `def` —
 * never defaulted. The contract canonicaliser strips `unique: false` /
 * `multiEntry: false` from indexes (default-stripping), so an absent key
 * here means "not set", not "false". Rendering an explicit `false` would
 * break the self-emit round trip: `JSON.stringify` drops an `undefined`
 * value's key but keeps `false`, so re-emitting `ops.json` from the rendered
 * TS would produce different bytes — and a different `migrationHash` — than
 * the planner's original output. That would violate `MigrationCLI.run`'s
 * "re-running this file reproduces its own artifacts" contract. Shared by
 * the standalone `createIndexOp(...)` call and the `indexes` map embedded in
 * a `createObjectStoreOp(...)` def so both sites stay symmetric.
 */
function renderIndexDefLiteral(def: IdbIndexDefinition): string {
  const optsParts = [`keyPath: ${JSON.stringify(def.keyPath)}`];
  if (def.unique !== undefined) {
    optsParts.push(`unique: ${def.unique}`);
  }
  if (def.multiEntry !== undefined) {
    optsParts.push(`multiEntry: ${def.multiEntry}`);
  }
  return `{ ${optsParts.join(", ")} }`;
}

/** Renders a planned operation as a factory call, rejecting transforms that need manual authoring. */
function renderOpCall(op: IdbDdlOp): string {
  switch (op.kind) {
    case "transformRecords": {
      const parts: string[] = [];
      if (op.fields !== undefined) {
        const fields = Object.entries(op.fields).map(([name, transform]) => {
          if (transform.kind === "placeholder")
            return `[${JSON.stringify(name)}]: placeholder(${JSON.stringify(transform.slot)})`;
          if (transform.kind !== "defaultIfMissing") {
            throw new Error("IDB: custom transforms must be authored by hand in migration.ts");
          }
          return `[${JSON.stringify(name)}]: defaultIfMissing(${JSON.stringify(transform.value)})`;
        });
        parts.push(`fields: { ${fields.join(", ")} }`);
      }
      if (op.renameFields !== undefined) parts.push(`renameFields: ${JSON.stringify(op.renameFields)}`);
      if (op.removeFields !== undefined) parts.push(`removeFields: ${JSON.stringify(op.removeFields)}`);
      if (op.renameModel !== undefined) parts.push(`renameModel: ${JSON.stringify(op.renameModel)}`);
      return `transformRecordsOp(${JSON.stringify(op.storeName)}, { ${parts.join(", ")} })`;
    }
    case "createObjectStore": {
      // Preserve the internal marker's label as well as its DDL properties.
      if (op.storeName === IDB_MARKER_STORE && op.label === createMarkerStoreOp().label) {
        return "createMarkerStoreOp()";
      }
      const optsParts = [`keyPath: ${JSON.stringify(op.def.keyPath)}`];
      if (op.def.autoIncrement !== undefined) {
        optsParts.push(`autoIncrement: ${op.def.autoIncrement}`);
      }
      // `diffIdbSchema` keeps DDL properties (including indexes) in a
      // freshly-created store's `def`, omitting contract record metadata.
      // `applyOneDdlOp` never reads `def.indexes` (the separate
      // `createIndexOp`s do the work), so this is inert metadata. It is
      // still rendered: the planner's `ops.json` has it, and a re-emit that
      // dropped it would produce different hashes (see `renderIndexDefLiteral`).
      if (op.def.indexes !== undefined && Object.keys(op.def.indexes).length > 0) {
        const entries = Object.entries(op.def.indexes)
          .map(([indexName, def]) => `${JSON.stringify(indexName)}: ${renderIndexDefLiteral(def)}`)
          .join(", ");
        optsParts.push(`indexes: { ${entries} }`);
      }
      return `createObjectStoreOp(${JSON.stringify(op.storeName)}, { ${optsParts.join(", ")} })`;
    }
    case "rebuildObjectStore": {
      const { keyPath, autoIncrement, orderBy } = op;
      return `rebuildObjectStoreOp(${JSON.stringify(op.storeName)}, ${JSON.stringify({ keyPath, autoIncrement, orderBy })})`;
    }
    case "dropObjectStore":
      return `dropObjectStoreOp(${JSON.stringify(op.storeName)})`;
    case "createIndex":
      return `createIndexOp(${JSON.stringify(op.storeName)}, ${JSON.stringify(op.indexName)}, ${renderIndexDefLiteral(op.def)})`;
    case "dropIndex":
      return `dropIndexOp(${JSON.stringify(op.storeName)}, ${JSON.stringify(op.indexName)})`;
  }
}

/** Whether a nested type change can preserve existing values without a transform. */
function typeAcceptsExistingValues(from: IdbRecordFieldType, to: IdbRecordFieldType): boolean {
  if (from.kind === "valueObject" && to.kind === "valueObject") {
    if (from.name !== to.name) return false;
    // Removed embedded fields need an authored transform; the record DSL only removes top-level fields.
    if (Object.keys(from.fields).some((name) => !Object.hasOwn(to.fields, name))) return false;
    return Object.entries(to.fields).every(([name, field]) =>
      Object.hasOwn(from.fields, name) ? fieldAcceptsExistingValues(from.fields[name]!, field) : field.nullable
    );
  }
  return JSON.stringify(from) === JSON.stringify(to);
}

/** Whether existing values remain valid in the destination field. */
function fieldAcceptsExistingValues(from: IdbRecordField, to: IdbRecordField): boolean {
  if (from.nullable && !to.nullable) return false;
  if (Boolean(from.many) !== Boolean(to.many) || from.dict !== to.dict) return false;
  if (from.many?.elementNullable && !to.many?.elementNullable) return false;
  if (!typeAcceptsExistingValues(from.type, to.type)) return false;
  if (from.valueSet === undefined) return to.valueSet === undefined;
  if (to.valueSet === undefined) return true;
  const destinationEnum = to.valueSet;
  return (
    from.valueSet.codecId === destinationEnum.codecId &&
    from.valueSet.members.every((oldMember) =>
      destinationEnum.members.some((member) => JSON.stringify(member.value) === JSON.stringify(oldMember.value))
    )
  );
}

/** Resolve literal defaults to the native value written by the record-transform runner. */
function storedLiteralDefault(
  field: IdbRecordField,
  value: string | number | boolean
): string | number | boolean | undefined {
  if (field.type.kind !== "scalar") return undefined;
  let stored: string | number | boolean;
  switch (field.type.codecId) {
    case "idb/decimal@1":
      // Authoring stores Decimal defaults as decimal strings. A number is still converted, for contracts
      // emitted before that or built by hand, because IDB's Decimal codec stores strings.
      if (typeof value !== "number" && typeof value !== "string") return undefined;
      stored = String(value);
      if (!isDecimalString(stored)) return undefined;
      break;
    case "idb/string@1":
      if (typeof value !== "string") return undefined;
      stored = value;
      break;
    case "idb/bool@1":
      if (typeof value !== "boolean") return undefined;
      stored = value;
      break;
    case "idb/int32@1":
      if (!isIntegerIn(value, INT32_RANGE)) return undefined;
      stored = value;
      break;
    case "idb/double@1":
      if (typeof value !== "number") return undefined;
      stored = value;
      break;
    case "idb/json@1":
      stored = value;
      break;
    default:
      // Date, bigint, bytes and unknown codecs cannot be expressed by this JSON-literal operation.
      return undefined;
  }
  if (field.valueSet && !field.valueSet.members.some((member) => Object.is(member.value, stored))) return undefined;
  return stored;
}

/** Rejects unsupported types in stored metadata, including legacy source contracts. */
function assertSupportedRecordFields(fields: Record<string, IdbRecordField>, owner: string): void {
  for (const [name, field] of Object.entries(fields)) {
    if (field.type.kind === "union") {
      throw new Error(`${owner} field "${name}" uses a union type, which prisma-idb does not support`);
    }
    if (field.type.kind === "valueObject") {
      assertSupportedRecordFields(field.type.fields, `Value object "${field.type.name}"`);
    }
  }
}

/** Rejects unsupported field types in the stored record metadata of every store in `schema`. */
function assertSupportedSchemaRecords(schema: IdbSchemaDiffInput | null): void {
  for (const store of Object.values(schema?.stores ?? {})) {
    if (store.record) assertSupportedRecordFields(store.record.fields, `Model "${store.record.model}"`);
  }
}

/**
 * Returns the value an added field's literal create default stores, or
 * `undefined` when the field has no default the record-transform runner can write as-is.
 */
function storedCreateDefault(
  contract: Contract,
  storeName: string,
  name: string,
  field: IdbRecordField
): string | number | boolean | (string | number | boolean)[] | undefined {
  const spec = contract.execution?.mutations?.defaults?.find(
    (entry) => entry.ref.entry === storeName && entry.ref.field === name
  )?.onCreate;
  const value = spec?.params?.["value"];
  if (spec?.id !== "literal" || field.dict || field.type.kind !== "scalar") return undefined;
  if (field.many) {
    // Each element is stored the way a scalar default of the element type is.
    if (!Array.isArray(value)) return undefined;
    const stored: (string | number | boolean)[] = [];
    for (const element of value) {
      if (typeof element !== "string" && typeof element !== "number" && typeof element !== "boolean") return undefined;
      if (typeof element === "number" && !Number.isFinite(element)) return undefined;
      const one = storedLiteralDefault(field, element);
      if (one === undefined) return undefined;
      stored.push(one);
    }
    return stored;
  }
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return undefined;
  if (typeof value === "number" && !Number.isFinite(value)) return undefined;
  return storedLiteralDefault(field, value);
}

/**
 * Returns the transform that fills a field added to a store with existing rows.
 * Nullable fields need none. Non-nullable fields take their literal create default
 * when it can be stored as-is, and otherwise get a placeholder the author must fill in.
 */
function planAddedFieldTransform(
  contract: Contract,
  storeName: string,
  newRecord: IdbRecordShape,
  name: string,
  field: IdbRecordField
): IdbValueTransform | undefined {
  if (field.nullable) return undefined;
  const stored = storedCreateDefault(contract, storeName, name, field);
  return stored === undefined ? placeholder(`${newRecord.model}.${name}`) : defaultIfMissing(stored);
}

/**
 * Plans the `transformRecords` op for one store whose record shape changed, or
 * `undefined` when its existing rows need no rewrite. Conflicts the planner
 * cannot resolve are appended to `conflicts`.
 */
function planStoreRecordTransform(
  contract: Contract,
  storeName: string,
  store: IdbStoreDefinition,
  oldRecord: IdbRecordShape,
  newRecord: IdbRecordShape,
  conflicts: MigrationPlannerConflict[],
  statements: StoreStatementPlan | undefined
): IdbDdlOp | undefined {
  const fields: Record<string, IdbValueTransform> = Object.create(null);
  const renameFields = statements?.renameFields ?? {};
  const removeFields = Object.keys(oldRecord.fields).filter(
    (name) => !Object.hasOwn(newRecord.fields, name) && !statements?.renamedFrom.has(name)
  );
  for (const [name, field] of Object.entries(newRecord.fields)) {
    // A renamed field's old value moves here, so it is checked against its old declaration.
    const sourceName = Object.hasOwn(renameFields, name) ? renameFields[name]! : name;
    const oldField = Object.hasOwn(oldRecord.fields, sourceName) ? oldRecord.fields[sourceName] : undefined;
    // The author supplies the values for a backfill or conversion statement.
    if (statements?.authored.has(name)) {
      fields[name] = placeholder(`${newRecord.model}.${name}`);
      continue;
    }
    if (oldField === undefined) {
      const transform = planAddedFieldTransform(contract, storeName, newRecord, name, field);
      if (transform !== undefined) fields[name] = transform;
      continue;
    }
    if (fieldAcceptsExistingValues(oldField, field)) continue;
    // The runner rejects transforms that touch an existing primary key.
    if (keyPathFields(store.keyPath).some((key) => key === name || key.startsWith(`${name}.`))) {
      conflicts.push({
        kind: "MIGRATION.CHANGE_CANNOT_BE_PLANNED",
        summary: `Cannot migrate incompatible key field "${name}" in store "${storeName}".`,
        why:
          `transformRecords cannot change key field "${name}". ` +
          'To keep the rows, run "prisma-idb migration new --name <slug>" and write the migration there. Convert the ' +
          "field with transformRecordsOp while another field is the store's key, and change the key with rebuildObjectStoreOp.",
      });
    } else {
      fields[name] = placeholder(`${newRecord.model}.${name}`);
    }
  }
  const hasRenames = Object.keys(renameFields).length > 0;
  const renameModel = statements?.renameModel;
  if (Object.keys(fields).length === 0 && removeFields.length === 0 && !hasRenames && renameModel === undefined) {
    return undefined;
  }
  return transformRecordsOp(storeName, {
    ...(Object.keys(fields).length > 0 ? { fields } : {}),
    ...(hasRenames ? { renameFields: { ...renameFields } } : {}),
    ...(removeFields.length > 0 ? { removeFields } : {}),
    ...(renameModel !== undefined ? { renameModel } : {}),
  });
}

/** Plans stored-record transformations after rejecting unsupported metadata. */
function diffRecordShapes(
  from: IdbSchemaDiffInput | null,
  to: IdbSchemaDiffInput,
  contract: Contract,
  statements: StatementPlan
): { ops: IdbDdlOp[]; conflicts: MigrationPlannerConflict[] } {
  assertSupportedSchemaRecords(from);
  assertSupportedSchemaRecords(to);
  const ops: IdbDdlOp[] = [];
  const conflicts: MigrationPlannerConflict[] = [];
  for (const [storeName, store] of Object.entries(to.stores)) {
    const oldRecord =
      from !== null && Object.hasOwn(from.stores, storeName) ? from.stores[storeName]!.record : undefined;
    const newRecord = store.record;
    // New stores have no rows to backfill. Legacy DDL-only contracts carry no field history.
    if (oldRecord === undefined || newRecord === undefined) continue;
    const storeStatements = statements.get(storeName);
    if (oldRecord.model !== newRecord.model && storeStatements?.renameModel?.from !== oldRecord.model) {
      conflicts.push({
        kind: "MIGRATION.CHANGE_CANNOT_BE_PLANNED",
        summary: `The model for store "${storeName}" changed from "${oldRecord.model}" to "${newRecord.model}".`,
        why: `Plan again with --rename ${oldRecord.model}:${newRecord.model} to preserve queued sync edits.`,
      });
      continue;
    }
    const op = planStoreRecordTransform(contract, storeName, store, oldRecord, newRecord, conflicts, storeStatements);
    if (op !== undefined) ops.push(op);
  }
  return { ops, conflicts };
}

// ── Planner ───────────────────────────────────────────────────────────────────

/**
 * IDB migration planner.
 *
 * `plan()` converts `fromContract` and `contract` into `IdbSchemaDiffInput`s,
 * diffs their stores, indexes, and record shapes, and returns an
 * {@link IdbMigrationPlanWithAuthoring} that can be executed by
 * {@link IdbMigrationRunner} or rendered to a TypeScript migration file via
 * the class-based scaffold matching vendor's Postgres/Mongo authoring surface.
 *
 * The planner does NOT apply the policy — it always returns the full op set.
 * Policy enforcement happens in the runner and in the browser-side
 * auto-migrate path.
 */
export class IdbMigrationPlanner implements MigrationPlanner<"idb", "idb"> {
  /** Diffs schema and record shapes, returning conflicts or an editable migration plan. */
  plan(options: {
    readonly contract: unknown;
    readonly schema: unknown;
    readonly policy: MigrationOperationPolicy;
    readonly fromContract: Contract | null;
    /** The origin the plan asserts, which the runner checks against the marker; `null` skips the check. */
    readonly origin: PlanOrigin | null;
    /** Statements the user gave: field and same-store model renames, backfills and conversions. */
    readonly statements: readonly ResolvedMigrationStatement[];
    readonly frameworkComponents: ReadonlyArray<TargetBoundComponentDescriptor<"idb", "idb">>;
    /** Accepted for framework interface conformance; the IDB planner does not use this value. */
    readonly spaceId: string;
  }): MigrationPlannerResult {
    const { contract, fromContract, origin, statements } = options;

    const fromSchema = contractToIdbSchema(fromContract);
    const toSchema = contractToIdbSchema(contract);

    if (toSchema === null) {
      return {
        kind: "failure",
        conflicts: [
          {
            kind: "MIGRATION.CHANGE_CANNOT_BE_PLANNED",
            summary:
              "Could not extract IDB schema from contract. " +
              "Expected contract.storage.stores to be a record of IdbStoreDefinition.",
          },
        ],
      };
    }

    const statementPlan = planStatements(
      statements,
      fromSchema,
      toSchema,
      (store, name, field) =>
        !field.nullable && storedCreateDefault(contract as Contract, store, name, field) !== undefined
    );
    if (!statementPlan.ok) return { kind: "failure", conflicts: statementPlan.conflicts };
    const recordDiff = diffRecordShapes(fromSchema, toSchema, contract as Contract, statementPlan.plan);
    if (recordDiff.conflicts.length > 0) return { kind: "failure", conflicts: recordDiff.conflicts };
    const rewrittenStores = new Set(recordDiff.ops.map((op) => op.storeName));
    const beforeRewrites: IdbDdlOp[] = [];
    const afterRewrites: IdbDdlOp[] = [];
    for (const op of diffIdbSchema(fromSchema, toSchema)) {
      // Build new indexes over the rewritten values. Old values can violate a new unique index.
      const destination =
        op.kind === "createIndex" && rewrittenStores.has(op.storeName) ? afterRewrites : beforeRewrites;
      destination.push(op);
    }
    const ops = [...beforeRewrites, ...recordDiff.ops, ...afterRewrites];

    // On first migration (fresh database), create the internal
    // _prisma_next_marker store so the runtime can verify the
    // contract marker before executing queries. Subsequent migrations
    // don't need this — the marker store persists across upgrades
    // since it's an internal store not declared in the user's contract.
    if (fromSchema === null) {
      ops.unshift(createMarkerStoreOp());
    }

    const fromHash = origin?.storageHash ?? null;
    const toHash = extractStorageHash(contract);

    const plan: IdbMigrationPlanWithAuthoring = {
      targetId: "idb",
      // `null` means "no origin validation" — the runner skips the origin check.
      origin,
      destination: { storageHash: toHash },
      operations: ops,
      renderTypeScript() {
        return renderMigrationTs({ fromHash, toHash, ops });
      },
    };

    return {
      kind: "success",
      plan,
      appliedStatements: statements.map((statement, index) => ({
        statement,
        operationIndexes: ops.flatMap((op, opIndex) =>
          op.kind === "transformRecords" && statementPlan.plan.get(op.storeName)?.statementIndexes.includes(index)
            ? [opIndex]
            : []
        ),
      })),
      dataLoss: dataLossOf(ops, fromSchema),
      accessChanges: [],
      temporaryValues: [],
    };
  }

  /** Creates an empty migration between the scaffold context’s storage identities. */
  emptyMigration(context: MigrationScaffoldContext, _spaceId: string): MigrationPlanWithAuthoringSurface {
    const { fromHash, toHash } = context;
    return {
      targetId: "idb",
      origin: fromHash !== null ? { storageHash: fromHash } : null,
      destination: { storageHash: toHash },
      operations: [],
      renderTypeScript() {
        return renderMigrationTs({
          fromHash,
          toHash,
          ops: [],
          emptyComment: EMPTY_MIGRATION_COMMENT,
        });
      },
    };
  }
}
