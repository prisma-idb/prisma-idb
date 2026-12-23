import type { ContractSourceDiagnostic, ContractSourceDiagnostics } from "@prisma/orm-framework/config/config-types";
import type { Contract } from "@prisma/orm-framework/contract/types";
import { readWrittenValueIntoCodec } from "@prisma/orm-framework/components/authoring";
import { nodePslSpan } from "@prisma/orm-framework/psl-parser";
import { idbCodecLookup } from "@prisma-idb/target-idb/runtime";
import type { FieldSymbol, ModelSymbol, PslSpan, SymbolTable } from "@prisma/orm-framework/psl-parser";
import { StringLiteralExprAst } from "@prisma/orm-framework/psl-parser/syntax";
import type { KeyValuePairAst, PslSources } from "@prisma/orm-framework/psl-parser/syntax";
import type {
  IdbKeyPath,
  IdbMutationDefaultGeneratorId,
  IdbReferentialAction,
  IdbStorage,
} from "@prisma-idb/target-idb/pack";
import { notOk, ok } from "@prisma/orm-framework/utils/result";
import type { Result } from "@prisma/orm-framework/utils/result";
import { buildIdbContractFromDefinition } from "./build-contract-from-definition";
import type {
  IdbContractDefinition,
  IdbEnumNode,
  IdbExecutionDefaultNode,
  IdbFieldNode,
  IdbGeneratorNode,
  IdbIndexNode,
  IdbModelNode,
  IdbRelationNode,
} from "./contract-definition";
import { createIdbAttributeBinder, idbDataTypeSupport, ignoredReferenceMessages } from "./psl-binder";
import { idbGeneratorFunctionRegistry, idbGeneratorNode } from "./generator-functions";
import type { IdbAttributeBinder, IdbDefaultValue } from "./psl-binder";
import { PslDefinitionSourceMap } from "./psl-definition-source-map";
import { SCALAR_TO_CODEC_ID } from "./psl-scalars";
import { intDefaultMessage, isIntNumeralText, validateIdbContractDefinition } from "./validate-definition";

/** The removed Prisma field preset that set a field on create and on update. */
const TEMPORAL_UPDATED_AT_PRESET = "temporal.updatedAt";

/** Generator id of `@default(now())`. */
const TIMESTAMP_NOW_GENERATOR_ID: IdbMutationDefaultGeneratorId = "timestampNow";

/** Generator id for plain literals and codec-backed tagged literals. */
const LITERAL_GENERATOR_ID: IdbMutationDefaultGeneratorId = "literal";

/**
 * The call to write in `@onCreate(...)` for a generator function written in
 * `@default(...)`. Prisma 6 wrote `cuid()` for a CUID2, and Prisma 8 requires its
 * version, so `cuid()` is rewritten as `cuid(2)`; any other call stands as written.
 */
function onCreateRewrite(call: string): string {
  return call.replace(/\s/g, "") === "cuid()" ? "cuid(2)" : call;
}

const DECIMAL_CODEC_ID = "idb/decimal@1";
const INT_CODEC_ID = "idb/int32@1";

/** A resolved field default before it is attached to its definition field. */
type FieldExecutionDefault = IdbExecutionDefaultNode & { readonly fieldName: string };

/** The plain literal an `@default(...)` argument spells, or `undefined` for other forms. */
function defaultLiteralValue(form: IdbDefaultValue["form"]): { readonly value: string | number | boolean } | undefined {
  return form.kind === "string" || form.kind === "number" || form.kind === "boolean"
    ? { value: form.value }
    : undefined;
}

/** A supported default generator or the reason its declaration was rejected. */
type DefaultFunctionResolution =
  | { readonly ok: true; readonly generatorId: IdbMutationDefaultGeneratorId }
  | { readonly ok: false; readonly reason: "unknown-function" | "invalid-argument" };

/**
 * Resolves a parsed `@default(...)` function call to a generator id. `now()` is
 * the only one: `autoincrement()` is handled as a storage concern, and generator
 * functions such as uuid() are written in `@onCreate(...)`.
 */
function resolveDefaultFunctionGeneratorId(name: string, arg: string | undefined): DefaultFunctionResolution {
  if (name !== "now") return { ok: false, reason: "unknown-function" };
  return arg === undefined
    ? { ok: true, generatorId: TIMESTAMP_NOW_GENERATOR_ID }
    : { ok: false, reason: "invalid-argument" };
}

// PSL PascalCase referential actions → IDB lowercase
const REFERENTIAL_ACTION_MAP: Record<string, IdbReferentialAction> = {
  Cascade: "cascade",
  SetNull: "setNull",
  SetDefault: "setDefault",
  Restrict: "restrict",
  NoAction: "noAction",
};

// ── Client contract projection (ADR 012) ───────────────────────────────────────

/**
 * `"full"` interprets the schema as-is (today's behavior, unchanged — this is
 * the server-facing shape). `"client"` additionally strips anything marked
 * `@idb.exclude`/`@@idb.exclude`, producing the projected client contract.
 *
 * A surviving model's relation (any cardinality, required or optional) to an
 * excluded model is dropped (with a warning), keeping the underlying FK
 * scalar field — the model itself is never excluded as a result (ADR 013;
 * see its §"Why we don't cascade on requiredness"). Field-level excludes
 * that entangle with a relation (excluding an FK column, or the relation
 * field itself) remain unsupported and are reported as diagnostics — a
 * different, still out-of-scope case ADR 013 doesn't cover.
 */
export type ContractProjection = "full" | "client";

/**
 * ADR 013 — shared between this file and `contract-builder.ts` (which
 * already imports {@link ContractProjection} from here) so the message
 * format isn't duplicated. Called whenever a surviving model's relation is
 * dropped because its target is excluded — any cardinality, required or
 * not; the model itself is never excluded as a result, only the relation.
 */
export function warnDroppedRelation(modelName: string, relationName: string, targetModel: string): void {
  console.warn(
    `[prisma-idb] Dropped relation "${modelName}.${relationName}" from the client contract: target model "${targetModel}" is excluded. The relation's scalar fields are kept.`
  );
}

function lowerFirst(s: string): string {
  return s.charAt(0).toLowerCase() + s.slice(1);
}

/**
 * Reads the stored string of one enum entry: the member name when the entry
 * has no value, or the decoded string literal. Returns `undefined` for any
 * other value.
 */
function enumEntryValue(entry: KeyValuePairAst, memberName: string): string | undefined {
  const value = entry.value();
  if (value === undefined) return memberName;
  return value instanceof StringLiteralExprAst ? value.value() : undefined;
}

/** Resolve declared string enum values and report invalid or duplicated members. */
function interpretEnums(
  table: SymbolTable,
  sourceId: string,
  sources: PslSources | undefined,
  diagnostics: ContractSourceDiagnostic[],
  sourceMap: PslDefinitionSourceMap
): Record<string, IdbEnumNode> {
  // Keyed by user-chosen names, so `__proto__` must stay an own key for validation to refuse it.
  const enums: Record<string, IdbEnumNode> = Object.create(null);

  for (const block of Object.values(table.defaultNamespace.blocks)) {
    if (block.keyword !== "enum") continue;

    sourceMap.set(["enums", block.name], block.span);
    const members: Array<{ readonly name: string; readonly value: string }> = [];

    for (const entry of block.entries) {
      const memberName = entry.key()?.name();
      if (memberName === undefined) continue;
      // Without the parsed sources, a diagnostic can only point at the whole enum block.
      const span = sources !== undefined ? nodePslSpan(entry.syntax, sources) : block.span;
      sourceMap.set(["enums", block.name, "members", memberName], span);
      const value = enumEntryValue(entry, memberName);

      if (value === undefined) {
        diagnostics.push({
          code: "IDB_ENUM_VALUE_NOT_STRING",
          message: `Enum "${block.name}" member "${memberName}" must be a string value. IDB enums are stored as strings.`,
          sourceId,
          span,
        });
        continue;
      }
      members.push({ name: memberName, value });
    }

    enums[block.name] = { name: block.name, members };
  }

  return enums;
}

// ── Per-model interpretation result ───────────────────────────────────────────

/** A lowered model with mutable relations for the backrelation pass. */
interface InterpretedModel {
  readonly definition: IdbModelNode & { readonly relations: IdbRelationNode[] };
  /**
   * FK-side declarations that aren't `@ignore`, keyed by target model. A
   * visible backrelation pairs with the last one declared for its model.
   */
  readonly fksByTarget: ReadonlyMap<string, { fieldName: string; localFields: string[]; targetFields: string[] }>;
  /** Every FK-side declaration, `@ignore` ones included, keyed by {@link relationPairKey}. */
  readonly fksByPair: ReadonlyMap<string, { fieldName: string; localFields: string[]; targetFields: string[] }>;
  /** Every FK-side declaration, `@ignore` ones included, keyed by target model. */
  readonly allFksByTarget: ReadonlyMap<string, { fieldName: string; localFields: string[]; targetFields: string[] }>;
}

// ── Core interpreter ───────────────────────────────────────────────────────────

/** The `@ignore` and `@@ignore` declarations of a schema, in every projection. */
interface IgnoredDeclarations {
  /** Models marked `@@ignore`. */
  readonly models: ReadonlySet<string>;
  /** The `@ignore` fields of each model. */
  readonly fieldsByModel: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * Whether the owning relation a backrelation resolves to is `@ignore`, so
   * the backrelation is hidden too. A named backrelation is hidden only when
   * every owning field with that relation name is `@ignore`. An unnamed one is
   * hidden only when every owning field in `owningModel` that points to
   * `targetModel` is `@ignore`.
   */
  readonly isOwnerIgnored: (owningModel: string, targetModel: string, name: string | undefined) => boolean;
  /** Unnamed list inverses of ignored owners, used only when no retained FK resolves the list. */
  readonly fallbackBackrelations: ReadonlySet<string>;
}

/**
 * Pairs relations for `@ignore` by owning model, target model and relation name.
 * An empty name counts as unnamed.
 */
function relationPairKey(owningModel: string, targetModel: string, name: string | undefined): string {
  return JSON.stringify([owningModel, targetModel, name === "" ? undefined : name]);
}

/**
 * The foreign key a hidden backrelation pairs with. A named one pairs only with
 * the owner of that name, as in Prisma. An unnamed one pairs with the last owner
 * that isn't `@ignore`, as it would if it were visible, so hiding it doesn't
 * change its join. It pairs with an `@ignore` owner only when there is no other.
 */
function hiddenBackrelationFk(
  owning: Pick<InterpretedModel, "fksByTarget" | "fksByPair" | "allFksByTarget">,
  owningModel: string,
  targetModel: string,
  name: string | undefined
) {
  if (name) return owning.fksByPair.get(relationPairKey(owningModel, targetModel, name));
  return owning.fksByTarget.get(targetModel) ?? owning.allFksByTarget.get(targetModel);
}

/**
 * The `IDB_IGNORED_FIELD_REFERENCED` messages for a relation whose foreign key
 * uses `@ignore` fields, local or referenced.
 */
function ignoredJoinMessages(
  model: string,
  field: string,
  ignoredLocalFields: readonly string[],
  targetModel: string,
  ignoredTargetFields: readonly string[]
): string[] {
  const relation = `relation field "${model}.${field}"`;
  const fix = "The relation enforces its foreign key even when it is @ignore, so remove @ignore from the field.";
  return [
    ...ignoredLocalFields.map(
      (name) => `Field "${model}.${name}" is marked @ignore, but ${relation} joins on it. ${fix}`
    ),
    ...ignoredTargetFields.map(
      (name) => `Field "${targetModel}.${name}" is marked @ignore, but ${relation} references it. ${fix}`
    ),
  ];
}

/**
 * Collects the `@ignore`/`@@ignore` declarations of a schema.
 *
 * An excluded model is never interpreted, so a relation of one that joins on
 * `@ignore` fields is reported here, as the full projection reports it.
 */
function collectIgnoredDeclarations(
  models: readonly ModelSymbol[],
  excludedModelNames: ReadonlySet<string>,
  attributes: IdbAttributeBinder,
  reportIgnoredJoin: (message: string, span: PslSpan) => void
): IgnoredDeclarations {
  const fieldsByModel = new Map<string, ReadonlySet<string>>();
  const fallbackBackrelations = new Set<string>();
  // Whether each owning relation is `@ignore`, by name, as backrelations pair.
  // By target model, whether every owning relation to it is `@ignore`: an
  // unnamed visible backrelation pairs with a visible owner whenever one exists.
  const ownerIgnoredByPair = new Map<string, boolean>();
  const ownerIgnoredByTarget = new Map<string, boolean>();
  // Several owners can share a pair key, such as two unnamed relations. The
  // backrelation is hidden only when all of them are `@ignore`.
  const recordOwner = (owningModel: string, targetModel: string, name: string | undefined, ignored: boolean) => {
    const pairKey = relationPairKey(owningModel, targetModel, name);
    ownerIgnoredByPair.set(pairKey, (ownerIgnoredByPair.get(pairKey) ?? true) && ignored);
    const targetKey = JSON.stringify([owningModel, targetModel]);
    ownerIgnoredByTarget.set(targetKey, (ownerIgnoredByTarget.get(targetKey) ?? true) && ignored);
  };
  const modelsByName = new Map(models.map((model) => [model.name, model]));
  const ignoredModels = new Set(models.filter((model) => attributes.isModelIgnored(model)).map((model) => model.name));
  for (const model of models) {
    // An excluded model is projected out, and its attributes are unread. Its
    // `@ignore` owning relations are bound, as the full projection binds them.
    // Its other owning relations are read silently, so a backrelation pairs
    // with them as in the full projection without reporting their argument
    // errors. Neither happens when the full projection stops at the model.
    // Its `@ignore` fields are recorded too, so a relation that joins on one
    // from an interpreted model is refused in both projections.
    fieldsByModel.set(
      model.name,
      new Set(
        Object.values(model.fields)
          .filter((field) => attributes.isFieldIgnored(field))
          .map((field) => field.name)
      )
    );
    if (excludedModelNames.has(model.name)) {
      if (!attributes.isExcludedModelReadable(model)) continue;
      for (const field of Object.values(model.fields)) {
        if (field.list || !modelsByName.has(field.typeName)) continue;
        const read = attributes.readExcludedRelation(model, field);
        const fields = read?.relation.fields;
        if (read === undefined || fields === undefined) continue;
        const { relation, joinsChecked } = read;
        recordOwner(model.name, field.typeName, relation.name, attributes.isFieldIgnored(field));
        if (!joinsChecked || relation.references === undefined) continue;
        const isIgnoredField = (owner: ModelSymbol | undefined, name: string): boolean => {
          const symbol = owner === undefined || !Object.hasOwn(owner.fields, name) ? undefined : owner.fields[name];
          return symbol !== undefined && attributes.isFieldIgnored(symbol);
        };
        const span = field.attributes.find(({ name }) => name === "relation")?.span ?? field.span;
        const messages = ignoredJoinMessages(
          model.name,
          field.name,
          fields.filter((name) => isIgnoredField(model, name)),
          field.typeName,
          relation.references.filter((name) => isIgnoredField(modelsByName.get(field.typeName), name))
        );
        for (const message of messages) reportIgnoredJoin(message, span);
      }
      continue;
    }
    // The model is never interpreted when its own attributes fail, so its fields stay unread.
    if (attributes.model(model).failed) continue;
    for (const field of Object.values(model.fields)) {
      if (field.list) continue;
      const target = modelsByName.get(field.typeName);
      if (target === undefined) continue;
      const relation = attributes.field(model, field).relation?.value;
      if (relation?.fields === undefined) continue;
      const fieldIgnored = attributes.isFieldIgnored(field);
      recordOwner(model.name, field.typeName, relation.name, fieldIgnored);
      // A target whose own attributes fail is never interpreted, so its fields stay unread too.
      if (
        !fieldIgnored ||
        !relation.name ||
        ignoredModels.has(target.name) ||
        excludedModelNames.has(target.name) ||
        attributes.model(target).failed
      )
        continue;

      // Prefer the named inverse. List backrelations can also pair by model when unnamed.
      let hasExactInverse = false;
      let hasUnnamedList = false;
      for (const inverse of Object.values(target.fields)) {
        if (inverse.typeName !== model.name) continue;
        const inverseRelation = attributes.field(target, inverse).relation?.value;
        if (!inverse.list && inverseRelation?.fields !== undefined) continue;
        if (inverseRelation?.name === relation.name) {
          hasExactInverse = true;
          break;
        }
        if (inverse.list && !inverseRelation?.name) hasUnnamedList = true;
      }
      if (!hasExactInverse && hasUnnamedList) {
        fallbackBackrelations.add(relationPairKey(model.name, target.name, undefined));
      }
    }
  }
  return {
    models: ignoredModels,
    fieldsByModel,
    // A named backrelation only pairs with the owner of that name. Without one,
    // it is visible, and pairing fails as it would without `@ignore`.
    isOwnerIgnored: (owningModel, targetModel, name) =>
      name
        ? (ownerIgnoredByPair.get(relationPairKey(owningModel, targetModel, name)) ?? false)
        : (ownerIgnoredByTarget.get(JSON.stringify([owningModel, targetModel])) ?? false),
    fallbackBackrelations,
  };
}

/** Resolve one model into IDB fields, indexes, defaults, and reference relations. */
function interpretModel(
  model: ModelSymbol,
  modelNames: ReadonlySet<string>,
  enums: Readonly<Record<string, IdbEnumNode>>,
  sourceId: string,
  diagnostics: ContractSourceDiagnostic[],
  projection: ContractProjection,
  excludedModelNames: ReadonlySet<string>,
  sourceMap: PslDefinitionSourceMap,
  attributes: IdbAttributeBinder,
  ignored: IgnoredDeclarations
): InterpretedModel | undefined {
  sourceMap.recordModel(model);
  const modelAttributes = attributes.model(model);
  // The binder already reported why; interpreting past it would only add noise.
  if (modelAttributes.failed) return undefined;
  const modelFields = Object.values(model.fields);
  const ignoredFieldNames = new Set(modelFields.filter((f) => attributes.isFieldIgnored(f)).map((f) => f.name));
  // Fields marked `@idb.exclude`. Empty (no-op) in "full" projection — the
  // attribute only takes effect when projecting the client contract. An
  // `@ignore` scalar leaves the contract in every projection, so exclusion has
  // nothing left to do for it. An `@ignore` relation stays in the contract, so
  // its exclusion is checked like any other relation's.
  const isIgnoredScalar = (f: FieldSymbol) => ignoredFieldNames.has(f.name) && !modelNames.has(f.typeName);
  const excludedFieldNames = new Set(
    projection === "client"
      ? modelFields.filter((f) => attributes.isFieldExcluded(f) && !isIgnoredScalar(f)).map((f) => f.name)
      : []
  );
  // Server-only scalars need no attribute binding beyond exclusion validation.
  // Retain key/index markers so projection cannot hide an invalid exclusion.
  const excludedScalarAttributes = new Map(
    modelFields
      .filter((field) => excludedFieldNames.has(field.name) && !modelNames.has(field.typeName))
      .map((field) => [field, attributes.excludedField(model, field)])
  );
  // Derive store name from @@map or lowerFirst(modelName)
  const mapAttr = modelAttributes.map;
  const storeName = mapAttr?.value.name ?? lowerFirst(model.name);

  // Find the keyPath: @id field-level attribute OR @@id([field, ...]) model-level.
  // `keyPath` collapses to a bare string for the common single-field case and
  // stays an array only for a genuine compound key, matching how every other
  // single-field model in this codebase is authored.
  let keyPath: IdbKeyPath | undefined;

  const idModelAttr = modelAttributes.id;
  if (idModelAttr) {
    const fields = [...idModelAttr.value.fields];
    keyPath = fields.length === 1 ? fields[0]! : fields;
  }

  const idFields = modelFields.filter(
    (f) => (excludedScalarAttributes.get(f) ?? attributes.field(model, f)).id !== undefined
  );
  if (idFields.length > 1) {
    diagnostics.push({
      code: "IDB_MULTIPLE_ID_FIELDS",
      message: `Model "${model.name}" declares @id on multiple fields (${idFields.map((f) => f.name).join(", ")}). Only one @id field is allowed — for a compound primary key, use @@id([${idFields.map((f) => f.name).join(", ")}]) instead.`,
      sourceId,
      span: model.span,
    });
    return undefined;
  }
  if (idFields.length === 1) {
    if (keyPath !== undefined) {
      diagnostics.push({
        code: "IDB_INVALID_ID",
        message: `Model "${model.name}" cannot declare both a field-level @id and a model-level @@id.`,
        sourceId,
        span: model.span,
      });
      return undefined;
    }
    keyPath = idFields[0]!.name;
  }

  keyPath ??= [];
  // A relation field in a key or an index fails with its own error: it holds no value.
  const isIgnoredScalarName = (name: string) =>
    Object.hasOwn(model.fields, name) && isIgnoredScalar(model.fields[name]!);
  const ignoredKeyFields = (typeof keyPath === "string" ? [keyPath] : keyPath).filter(isIgnoredScalarName);
  if (ignoredKeyFields.length > 0) {
    for (const name of ignoredKeyFields) {
      diagnostics.push({
        code: "IDB_IGNORED_FIELD_REFERENCED",
        message: ignoredReferenceMessages.key(model.name, name),
        sourceId,
        span: model.fields[name]?.span ?? model.span,
      });
    }
    return undefined;
  }
  sourceMap.set(
    ["models", model.name, "key"],
    idModelAttr?.span ??
      (idFields[0]
        ? (excludedScalarAttributes.get(idFields[0]) ?? attributes.field(model, idFields[0])).id!
        : model.span)
  );
  sourceMap.set(["models", model.name, "storeName"], mapAttr?.span ?? model.span);

  // ── Build indexes ────────────────────────────────────────────────────────────
  // Keep every declared name until collision and contract validation have run.
  const indexes: Record<string, Omit<IdbIndexNode, "name">> = Object.create(null);
  // Foreign-key fields of the relations seen so far. The builder indexes them (it has no opt-out in PSL).
  const foreignKeyFields = new Set<string>();

  /**
   * Add an index. A second index with a name already taken is merged into the
   * first when it covers the same fields with the same options, keeping it
   * unique when either is, as upstream Prisma's Mongo authoring merges
   * redundant indexes. Otherwise the name is refused, instead of one index
   * replacing the other.
   */
  // For each index name the attribute that generated it, or undefined when the schema wrote the name.
  const generatedFrom = new Map<string, string | undefined>();
  const addIndex = (
    name: string,
    node: Omit<IdbIndexNode, "name">,
    span: ModelSymbol["span"],
    origin: string | undefined
  ): void => {
    const existing = Object.hasOwn(indexes, name) ? indexes[name] : undefined;
    if (
      existing !== undefined &&
      JSON.stringify(existing.keyPath) === JSON.stringify(node.keyPath) &&
      (existing.multiEntry ?? false) === (node.multiEntry ?? false)
    ) {
      if (node.unique && !existing.unique) {
        indexes[name] = { ...existing, unique: true };
        sourceMap.set(["models", model.name, "indexes", name], span);
      }
      return;
    }
    if (existing !== undefined) {
      const firstOrigin = generatedFrom.get(name);
      const describe = (from: string | undefined) =>
        from === undefined ? "one declared with that name" : `one generated from ${from}`;
      diagnostics.push({
        code: "IDB_INVALID_INDEX",
        message:
          firstOrigin === undefined && origin === undefined
            ? `Model "${model.name}" declares index name "${name}" more than once. Give each index its own name.`
            : `Model "${model.name}" has two different indexes named "${name}": ${describe(firstOrigin)} and ${describe(origin)}. Give the declared index another name, or name a generated one with name: on @@index or @@unique.`,
        sourceId,
        span,
      });
      return;
    }
    generatedFrom.set(name, origin);
    indexes[name] = node;
    sourceMap.set(["models", model.name, "indexes", name], span);
  };

  // @@index([fields]) / @@unique([fields]) model attribute — `fields` may be
  // a single field or an ordered list for a compound (multi-field) index.
  for (const index of modelAttributes.indexes) {
    const fields = [...index.fields];
    const ignoredIndexFields = fields.filter(isIgnoredScalarName);
    if (ignoredIndexFields.length > 0) {
      for (const name of ignoredIndexFields) {
        diagnostics.push({
          code: "IDB_IGNORED_FIELD_REFERENCED",
          message: ignoredReferenceMessages.index(model.name, name),
          sourceId,
          span: index.span,
        });
      }
      continue;
    }
    const defaultName = fields.length === 1 ? fields[0]! : fields.join("_");
    const indexName = index.name ?? (index.unique ? `${defaultName}_unique` : defaultName);
    const keyPath: IdbKeyPath = fields.length === 1 ? fields[0]! : fields;
    const attribute = `${index.unique ? "@@unique" : "@@index"}([${fields.join(", ")}])`;
    addIndex(
      indexName,
      { keyPath, unique: index.unique },
      index.span,
      index.name === undefined ? attribute : undefined
    );
  }

  // ── Walk fields ──────────────────────────────────────────────────────────────
  // Keyed by user-chosen names, so `__proto__` must stay an own key for validation to refuse it.
  const fields: Record<string, IdbFieldNode> = Object.create(null);
  const relations: Record<string, IdbRelationNode> = Object.create(null);
  const fieldDefaults: Record<string, string | number | boolean> = Object.create(null);
  const fksByTarget = new Map<string, { fieldName: string; localFields: string[]; targetFields: string[] }>();
  const fksByPair = new Map<string, { fieldName: string; localFields: string[]; targetFields: string[] }>();
  const allFksByTarget = new Map<string, { fieldName: string; localFields: string[]; targetFields: string[] }>();
  const fieldExecutionDefaults: FieldExecutionDefault[] = [];
  let autoIncrement = false;
  const autoIncrementFields: string[] = [];

  for (const field of modelFields) {
    // An `@ignore` scalar leaves the contract. An `@ignore` relation field stays, hidden from the client, below.
    if (ignoredFieldNames.has(field.name) && !modelNames.has(field.typeName)) {
      const { default: defaultValue, unique } = attributes.field(model, field);
      attributes.checkOmittedFieldDefault(model, field, defaultValue);
      if (unique) {
        diagnostics.push({
          code: "IDB_IGNORED_FIELD_REFERENCED",
          message: ignoredReferenceMessages.unique(model.name, field.name),
          sourceId,
          span: unique,
        });
      }
      continue;
    }
    const excludedAttributes = excludedScalarAttributes.get(field);
    if (excludedAttributes) {
      if (excludedAttributes.unique) {
        addIndex(
          `${field.name}_unique`,
          { keyPath: field.name, unique: true },
          excludedAttributes.unique,
          `@unique on "${field.name}"`
        );
      }
      // Its type and other attributes belong to the server projection.
      continue;
    }
    const fieldAttributes = attributes.field(model, field);
    if (fieldAttributes.failed) continue;

    // A singular backrelation (a to-one field without foreign-key fields) has
    // no field of its own here. When it or its owning relation is `@ignore`, or
    // when either model is `@@ignore`, the client would hide it anyway, so the
    // field is left out instead of refused. The second pass keeps a hidden
    // parent-side relation entry, so delete enforcement still finds the child
    // rows. An owning relation itself keeps its foreign key.
    if (!field.list && modelNames.has(field.typeName) && fieldAttributes.relation?.value.fields === undefined) {
      const relationName = fieldAttributes.relation?.value.name;
      if (
        ignoredFieldNames.has(field.name) ||
        ignored.models.has(model.name) ||
        ignored.models.has(field.typeName) ||
        ignored.isOwnerIgnored(field.typeName, model.name, relationName)
      ) {
        // Hiding the field doesn't make the actions or join it declares valid.
        // They belong on the relation field that holds the foreign key.
        const declared = fieldAttributes.relation;
        if (declared?.value.references) {
          diagnostics.push({
            code: "IDB_INVALID_RELATION",
            message: `Back-relation field "${model.name}.${field.name}" can't declare references without fields. Declare them on the relation field in "${field.typeName}" that holds the foreign key.`,
            sourceId,
            span: declared.span,
          });
        } else if (declared?.value.onDelete || declared?.value.onUpdate) {
          diagnostics.push({
            code: "IDB_RELATION_ACTION_NOT_ON_FOREIGN_KEY",
            message: `Back-relation field "${model.name}.${field.name}" can't declare onDelete or onUpdate. Declare them on the relation field in "${field.typeName}" that holds the foreign key.`,
            sourceId,
            span: declared.span,
          });
        }
        continue;
      }
    }

    // Relation list field (backrelation) — skip for now, resolved in second pass
    if (field.list && modelNames.has(field.typeName)) {
      if (excludedModelNames.has(field.typeName)) {
        // The model itself is never excluded because of a relation (ADR
        // 013) — just drop this backrelation and keep the model.
        warnDroppedRelation(model.name, field.name, field.typeName);
      }
      continue;
    }

    // FK-side relation field: non-list, type is a model, has @relation
    const relationAttr = fieldAttributes.relation;
    if (!field.list && modelNames.has(field.typeName) && relationAttr) {
      const { references, onDelete: onDeleteRaw, onUpdate: onUpdateRaw } = relationAttr.value;
      const localFields = relationAttr.value.fields?.slice();
      const targetFields = references?.slice();
      const joinsIgnored =
        localFields && targetFields
          ? ignoredJoinMessages(
              model.name,
              field.name,
              localFields.filter((name) => ignoredFieldNames.has(name)),
              field.typeName,
              targetFields.filter((name) => ignored.fieldsByModel.get(field.typeName)?.has(name) === true)
            )
          : [];
      // The join is checked before an excluded target drops the relation, so
      // both projections refuse a join on an `@ignore` field.
      if (joinsIgnored.length > 0) {
        for (const message of joinsIgnored) {
          diagnostics.push({ code: "IDB_IGNORED_FIELD_REFERENCED", message, sourceId, span: relationAttr.span });
        }
        continue;
      }
      if (excludedModelNames.has(field.typeName)) {
        // Same reasoning as the backrelation case above: drop the relation
        // (required or not), keep the model, keep the FK scalar field (it's
        // processed independently, below, as a plain scalar).
        warnDroppedRelation(model.name, field.name, field.typeName);
        continue;
      }

      if (!localFields || !targetFields) {
        diagnostics.push({
          code: "IDB_INVALID_RELATION",
          message: `Relation field "${model.name}.${field.name}" must declare both fields and references in @relation.`,
          sourceId,
          span: field.span,
        });
        continue;
      }
      const onDelete = onDeleteRaw ? REFERENTIAL_ACTION_MAP[onDeleteRaw] : undefined;

      if (onDeleteRaw && onDelete === undefined) {
        diagnostics.push({
          code: "IDB_UNKNOWN_REFERENTIAL_ACTION",
          message: `Relation field "${model.name}.${field.name}" has unknown onDelete value "${onDeleteRaw}". Valid values: ${Object.keys(REFERENTIAL_ACTION_MAP).join(", ")}.`,
          sourceId,
          span: field.span,
        });
      }

      const onUpdate = onUpdateRaw ? REFERENTIAL_ACTION_MAP[onUpdateRaw] : undefined;

      if (onUpdateRaw && onUpdate === undefined) {
        diagnostics.push({
          code: "IDB_UNKNOWN_REFERENTIAL_ACTION",
          message: `Relation field "${model.name}.${field.name}" has unknown onUpdate value "${onUpdateRaw}". Valid values: ${Object.keys(REFERENTIAL_ACTION_MAP).join(", ")}.`,
          sourceId,
          span: field.span,
        });
      }

      relations[field.name] = {
        name: field.name,
        to: field.typeName,
        cardinality: "N:1",
        localFields,
        targetFields,
        // `author User?` is the PSL spelling of an optional to-one relation.
        nullable: field.optional,
        ...(onDelete !== undefined ? { onDelete } : {}),
        ...(onUpdate !== undefined ? { onUpdate } : {}),
        ...(ignoredFieldNames.has(field.name) ? { ignored: true } : {}),
      };
      sourceMap.set(["models", model.name, "relations", field.name], relationAttr.span);
      const fk = { fieldName: field.name, localFields, targetFields };
      if (!ignoredFieldNames.has(field.name)) fksByTarget.set(field.typeName, fk);
      allFksByTarget.set(field.typeName, fk);
      fksByPair.set(relationPairKey(model.name, field.typeName, relationAttr.value.name), fk);

      for (const fkField of localFields) {
        if (excludedFieldNames.has(fkField)) continue;
        foreignKeyFields.add(fkField);
        // Points a diagnostic on the builder's foreign-key index at the relation.
        if (!Object.hasOwn(indexes, fkField))
          sourceMap.set(["models", model.name, "indexes", fkField], relationAttr.span);
      }
      continue;
    }

    // Non-model relation field without @relation — not a scalar, skip with error
    if (!field.list && modelNames.has(field.typeName) && !relationAttr) {
      diagnostics.push({
        code: "IDB_MISSING_RELATION_ATTRIBUTE",
        message: `Field "${model.name}.${field.name}" has model type "${field.typeName}" but no @relation attribute. Add @relation(fields: [...], references: [...]).`,
        sourceId,
        span: field.span,
      });
      continue;
    }

    const enumType = enums[field.typeName];

    // A field typed by a call, such as `temporal.updatedAt()`. IDB has no type
    // constructors. `temporal.updatedAt()` was a Prisma field preset, which Prisma 8
    // removed; it is refused with upstream's rewrite.
    if (field.typeConstructor) {
      const path = field.typeConstructor.path.join(".");
      diagnostics.push(
        path === TEMPORAL_UPDATED_AT_PRESET
          ? {
              code: "PSL_UNRESOLVED_REFERENCE",
              message: `${path}() was a field preset, and Prisma 8 removed field presets. Write DateTime${field.optional ? "?" : ""} @onCreate(now()) @onUpdate(now()).`,
              sourceId,
              span: field.typeConstructor.span,
            }
          : {
              code: "IDB_UNSUPPORTED_TYPE_CONSTRUCTOR",
              message: `Field "${model.name}.${field.name}" uses unsupported type constructor "${path}()". IDB has no type constructors.`,
              sourceId,
              span: field.typeConstructor.span,
            }
      );
      continue;
    }

    const codecId = enumType !== undefined ? SCALAR_TO_CODEC_ID["String"]! : SCALAR_TO_CODEC_ID[field.typeName];
    fields[field.name] = {
      name: field.name,
      nullable: field.optional,
      codecId: codecId ?? "",
      ...(codecId === undefined ? { unsupportedType: field.typeName } : {}),
      list: field.list,
      ...(enumType !== undefined ? { enumName: field.typeName } : {}),
    };

    const defaultAttr = fieldAttributes.default;
    if (defaultAttr) {
      sourceMap.set(["models", model.name, "fields", field.name, "literalDefault"], defaultAttr.span);
      sourceMap.set(["models", model.name, "fields", field.name, "executionDefault"], defaultAttr.span);
    }

    // `@onCreate(fn())` and `@onUpdate(fn())`: a generator function the client
    // runs when a record is created, or on every update. Each resolves through
    // the generator functions bound to the field's codec.
    const generated: { onCreate?: IdbGeneratorNode; onUpdate?: IdbGeneratorNode } = {};
    let generatorFailed = false;
    for (const phase of ["onCreate", "onUpdate"] as const) {
      const attribute = fieldAttributes[phase];
      if (attribute === undefined) continue;
      const call = attribute.value;
      if (field.list) {
        diagnostics.push({
          code: "PSL_LIST_EXECUTION_DEFAULT_UNSUPPORTED",
          message: `Field "${model.name}.${field.name}" is a list and cannot use @${phase}(${call.text}). Lists have no per-element generated values; remove @${phase}(...).`,
          sourceId,
          span: attribute.span,
        });
        generatorFailed = true;
        continue;
      }
      const resolution =
        codecId === undefined || enumType !== undefined
          ? undefined
          : idbGeneratorFunctionRegistry.resolve(
              { name: call.fn, args: call.args },
              { codecId, typeParams: undefined, length: undefined }
            );
      if (resolution?.ok) {
        generated[phase] = idbGeneratorNode(resolution.generator);
        continue;
      }
      diagnostics.push({
        code: "PSL_GENERATOR_NOT_APPLICABLE",
        message:
          resolution?.reason === "refused"
            ? `Field "${model.name}.${field.name}": ${resolution.message}`
            : `Field "${model.name}.${field.name}": ${call.fn}() does not apply to codec "${codecId}".`,
        sourceId,
        span: attribute.span,
      });
      generatorFailed = true;
    }
    if (generatorFailed) continue;
    const generatorAttr = fieldAttributes.onCreate ?? fieldAttributes.onUpdate;
    if (generatorAttr !== undefined && defaultAttr === undefined) {
      sourceMap.set(["models", model.name, "fields", field.name, "executionDefault"], generatorAttr.span);
    }

    if (defaultAttr) {
      const { raw, form } = defaultAttr.value;

      const enumMember = enumType === undefined ? undefined : enumType.members.find((member) => raw === member.name);

      if (form.kind === "list") {
        if (!field.list) {
          diagnostics.push({
            code: "IDB_INVALID_DEFAULT_VALUE",
            message: `Field "${model.name}.${field.name}": A scalar field cannot have a list default.`,
            sourceId,
            span: defaultAttr.span,
          });
          continue;
        }
        // Each element is read as the field's element type, the way a scalar default is.
        // The shared definition check then refuses elements the type can't hold.
        const values: (string | number | boolean)[] = [];
        let invalidElement: string | undefined;
        let invalidScalarDefault: string | undefined;
        for (const [index, element] of form.elements.entries()) {
          if (enumType !== undefined) {
            // A member named `true` or `false` is written like a boolean, as in a scalar enum default.
            const name =
              element.kind === "identifier"
                ? element.name
                : element.kind === "boolean"
                  ? String(element.value)
                  : undefined;
            const member = name === undefined ? undefined : enumType.members.find((m) => m.name === name);
            if (member === undefined) {
              invalidElement =
                element.kind === "identifier"
                  ? element.name
                  : element.kind === "number"
                    ? element.text
                    : JSON.stringify(element.value);
              break;
            }
            values.push(member.value);
          } else if (element.kind === "identifier") {
            invalidElement = element.name;
            break;
          } else if (element.kind === "number" && codecId === INT_CODEC_ID && !isIntNumeralText(element.text)) {
            // Read the digits as written: converting first would round 2147483647.00000001 to a valid Int.
            invalidScalarDefault = intDefaultMessage(
              `Field "${model.name}.${field.name}"`,
              `element ${index} (${element.text})`
            );
            break;
          } else if (element.kind === "string" && codecId === DECIMAL_CODEC_ID) {
            invalidScalarDefault = `Field "${model.name}.${field.name}" default element ${index} is a quoted Decimal. Write an unquoted decimal number, such as 12.50.`;
            break;
          } else {
            // A Decimal keeps the digits as written; a JS number would round them.
            values.push(element.kind === "number" && codecId === DECIMAL_CODEC_ID ? element.text : element.value);
          }
        }
        if (invalidScalarDefault !== undefined) {
          diagnostics.push({
            code: "IDB_INVALID_DEFAULT_VALUE",
            message: invalidScalarDefault,
            sourceId,
            span: defaultAttr.span,
          });
          continue;
        }
        if (invalidElement !== undefined) {
          diagnostics.push({
            code: enumType !== undefined ? "IDB_INVALID_ENUM_DEFAULT" : "IDB_INVALID_DEFAULT_VALUE",
            message:
              enumType !== undefined
                ? `Field "${model.name}.${field.name}" default element ${invalidElement} is not a declared value of enum "${enumType.name}".`
                : `Field "${model.name}.${field.name}" has unsupported list default element "${invalidElement}".`,
            sourceId,
            span: defaultAttr.span,
          });
          continue;
        }
        fieldExecutionDefaults.push({
          fieldName: field.name,
          onCreate: { id: LITERAL_GENERATOR_ID, params: { value: values } },
        });
      } else if (form.kind === "tagged") {
        // The field's codec reads the tagged literal: its data type says which
        // tags it takes, refuses text that names no value, and stores the value
        // in the JSON form the codec reads back on each create.
        const read =
          codecId === undefined || field.list
            ? undefined
            : readWrittenValueIntoCodec({
                support: idbDataTypeSupport,
                codecLookup: idbCodecLookup,
                ref: { codecId },
                written: form.written,
                subject: `Field "${model.name}.${field.name}" default`,
              });
        if (!read?.ok) {
          diagnostics.push({
            code: read?.failure.code ?? "IDB_INVALID_DEFAULT_VALUE",
            message:
              read?.failure.message ?? `Field "${model.name}.${field.name}" cannot have the tagged default "${raw}".`,
            sourceId,
            span: defaultAttr.span,
          });
          continue;
        }
        fieldExecutionDefaults.push({
          fieldName: field.name,
          onCreate: { id: LITERAL_GENERATOR_ID, params: { value: read.value, codecId } },
        });
      } else if (enumType !== undefined) {
        const value = enumMember?.value ?? raw;
        fieldExecutionDefaults.push({
          fieldName: field.name,
          onCreate: { id: LITERAL_GENERATOR_ID, params: { value } },
        });
        fieldDefaults[field.name] = value;
      } else if (!field.list && form.kind === "number" && codecId === INT_CODEC_ID && !isIntNumeralText(form.text)) {
        // Read the digits as written: converting first would round 2147483647.00000001 to a valid Int.
        diagnostics.push({
          code: "IDB_INVALID_DEFAULT_VALUE",
          message: intDefaultMessage(`Field "${model.name}.${field.name}"`, form.text),
          sourceId,
          span: defaultAttr.span,
        });
        continue;
      } else if (!field.list && form.kind === "string" && codecId === DECIMAL_CODEC_ID) {
        diagnostics.push({
          code: "IDB_INVALID_DEFAULT_VALUE",
          message: `Field "${model.name}.${field.name}" has a quoted Decimal default. Write an unquoted decimal number, such as 12.50.`,
          sourceId,
          span: defaultAttr.span,
        });
        continue;
      } else {
        // A Decimal keeps the digits as written; a JS number would round them.
        const literal =
          form.kind === "number" && codecId === DECIMAL_CODEC_ID ? { value: form.text } : defaultLiteralValue(form);
        if (literal) {
          fieldExecutionDefaults.push({
            fieldName: field.name,
            onCreate: { id: LITERAL_GENERATOR_ID, params: { value: literal.value } },
          });
          // Also feeds `IdbModelStorage.fieldDefaults` (setDefault referential
          // action) — only literal defaults land here, never a generator
          // (uuid()/cuid()/now()/autoincrement()), matching Prisma's own rule
          // that `SetDefault` may only target a scalar/literal default.
          fieldDefaults[field.name] = literal.value;
        } else {
          if (form.kind !== "call") {
            diagnostics.push({
              code: "IDB_INVALID_DEFAULT_VALUE",
              message: `Field "${model.name}.${field.name}" has unsupported default value "${raw}".`,
              sourceId,
              span: defaultAttr.span,
            });
            continue;
          }

          if (form.name === "autoincrement") {
            autoIncrementFields.push(field.name);
            autoIncrement = true;
            continue;
          }

          // `@default` takes a value, not a generator: a generator function such
          // as uuid() is written in `@onCreate(...)`, as in upstream's SQL PSL.
          if (form.name !== "now" && idbGeneratorFunctionRegistry.has(form.name)) {
            diagnostics.push({
              code: "PSL_GENERATOR_IN_DEFAULT",
              message: `Field "${model.name}.${field.name}": ${raw} is a value the client generates, and @default sets a database default only. Write @onCreate(${onCreateRewrite(raw)}) instead.`,
              sourceId,
              span: defaultAttr.span,
            });
            continue;
          }

          const callArg = form.args.length > 0 ? form.args.join(", ") : undefined;
          const resolution = resolveDefaultFunctionGeneratorId(form.name, callArg);
          if (!resolution.ok) {
            diagnostics.push({
              code:
                resolution.reason === "unknown-function"
                  ? "IDB_UNKNOWN_DEFAULT_FUNCTION"
                  : "IDB_INVALID_DEFAULT_FUNCTION_ARGUMENT",
              message:
                resolution.reason === "unknown-function"
                  ? `Field "${model.name}.${field.name}" uses unsupported default function "${form.name}(...)". Supported: now(), autoincrement().`
                  : `Field "${model.name}.${field.name}" — @default(${form.name}(${callArg ?? ""})) has an unsupported argument.`,
              sourceId,
              span: defaultAttr.span,
            });
            continue;
          }

          // Checked here, before an `@onCreate(...)` can replace the create value
          // and hide a `now()` the field cannot hold.
          if (codecId !== SCALAR_TO_CODEC_ID["DateTime"] || enumType !== undefined || field.list) {
            diagnostics.push({
              code: "IDB_INVALID_DEFAULT_VALUE",
              message: `Field "${model.name}.${field.name}" uses now(), which requires a DateTime field.`,
              sourceId,
              span: defaultAttr.span,
            });
            continue;
          }

          fieldExecutionDefaults.push({
            fieldName: field.name,
            onCreate: { id: resolution.generatorId },
          });
        }
      }
    }

    if (generated.onCreate !== undefined || generated.onUpdate !== undefined) {
      // A `@default(...)` may already give this field a create value. `@onCreate`
      // replaces it, as a client generator always supplies the value before a SQL
      // database default could; `@onUpdate` joins it.
      const existing = fieldExecutionDefaults.findIndex(({ fieldName }) => fieldName === field.name);
      const merged: FieldExecutionDefault = {
        ...(existing === -1 ? { fieldName: field.name } : fieldExecutionDefaults[existing]!),
        ...(generated.onCreate !== undefined ? { onCreate: generated.onCreate } : {}),
        ...(generated.onUpdate !== undefined ? { onUpdate: generated.onUpdate } : {}),
      };
      if (existing === -1) fieldExecutionDefaults.push(merged);
      else fieldExecutionDefaults[existing] = merged;
    }

    // @unique field attribute → unique index
    if (fieldAttributes.unique) {
      const existingKey = Object.entries(indexes).find(([, idx]) => idx.keyPath === field.name)?.[0];
      if (existingKey && !indexes[existingKey]!.unique)
        indexes[existingKey] = { ...indexes[existingKey]!, unique: true };
      if (!existingKey) {
        // A unique foreign key that follows its `@relation` takes the name the builder's
        // foreign-key index would have, so the store keeps one unique index and the
        // builder adds no plain duplicate. Changing this changes `storageHash`.
        const takesForeignKeyIndexName = foreignKeyFields.has(field.name) && !Object.hasOwn(indexes, field.name);
        const indexName = takesForeignKeyIndexName ? field.name : `${field.name}_unique`;
        addIndex(
          indexName,
          { keyPath: field.name, unique: true },
          fieldAttributes.unique,
          `@unique on "${field.name}"`
        );
      }
    }
  }

  const executionDefaults = new Map(fieldExecutionDefaults.map(({ fieldName, ...node }) => [fieldName, node]));
  return {
    definition: {
      modelName: model.name,
      storeName,
      key: keyPath,
      indexes: Object.entries(indexes).map(([name, node]) => ({ name, ...node })),
      fields: Object.values(fields).map((field) => ({
        ...field,
        ...(Object.hasOwn(fieldDefaults, field.name) ? { literalDefault: fieldDefaults[field.name]! } : {}),
        ...(executionDefaults.has(field.name) ? { executionDefault: executionDefaults.get(field.name)! } : {}),
      })),
      relations: Object.values(relations),
      autoIncrement,
      ...(ignored.models.has(model.name) ? { ignored: true } : {}),
      ...(autoIncrementFields.length > 0 ? { autoIncrementFields } : {}),
      ...(projection === "client"
        ? {
            exclusions: {
              fields: [...excludedFieldNames],
              declaredFields: modelFields.map((field) => field.name),
              relationFields: modelFields.filter((field) => modelNames.has(field.typeName)).map((field) => field.name),
            },
          }
        : {}),
    },
    fksByTarget,
    fksByPair,
    allFksByTarget,
  };
}

// ── Main export ────────────────────────────────────────────────────────────────

/**
 * Interprets a PSL symbol table (`buildSymbolTable` from `@prisma/orm-toolchain`)
 * and produces an IDB `Contract`.
 *
 * This is the IDB equivalent of `interpretPslDocumentToSqlContract` from the
 * SQL family. It handles IDB-specific constraints:
 *
 * - No namespace blocks (IDB has a single implicit `__unbound__` namespace)
 * - Compound primary keys (`@@id([a, b])`) and compound secondary indexes
 *   (`@@index([a, b])`/`@@unique([a, b])`) lower to an array `keyPath`,
 *   matching native `createObjectStore`/`createIndex` sequence support
 * - Relations are FK-side (`@relation`) + backrelation list fields
 * - Indexes map directly to `IDBObjectStore.createIndex()` calls
 *
 * `options.projection: "client"` additionally strips models/fields marked
 * `@@idb.exclude`/`@idb.exclude`, producing the projected client contract
 * (ADR 012). Call this twice — once per projection — to emit both the full
 * and client `Contract`s from the same schema.
 */
export interface InterpretPslOptions {
  /** @default "full" */
  readonly projection?: ContractProjection;
  /** The parsed sources; with them, enum member diagnostics point at the member instead of the block. */
  readonly sources?: PslSources;
}

/** The lowered definition and source locations used to anchor shared diagnostics. */
export interface LoweredPslDefinition {
  readonly definition: IdbContractDefinition;
  readonly sourceMap: PslDefinitionSourceMap;
}

/** Lower supported PSL declarations and pair backrelations without assembling a contract. */
export function lowerPslDocumentToIdbContractDefinition(
  table: SymbolTable,
  sourceId: string,
  options?: InterpretPslOptions
): Result<LoweredPslDefinition, ContractSourceDiagnostics> {
  const projection: ContractProjection = options?.projection ?? "full";
  const diagnostics: ContractSourceDiagnostic[] = [];
  const sourceMap = new PslDefinitionSourceMap();
  const enums = interpretEnums(table, sourceId, options?.sources, diagnostics, sourceMap);
  const attributes = createIdbAttributeBinder({ table, sourceId, sources: options?.sources, diagnostics });

  // IDB does not support namespace blocks
  const explicitNamespaces = Object.values(table.namespaces).filter((ns) => ns !== table.defaultNamespace);
  for (const ns of explicitNamespaces) {
    // A namespace can be declared more than once; anchor on its first declaration.
    const span = ns.declarations[0]?.span;
    diagnostics.push({
      code: "IDB_UNSUPPORTED_NAMESPACE_BLOCK",
      message: `IDB does not support \`namespace ${ns.name} { … }\` blocks. All models must be declared at the top level.`,
      sourceId,
      ...(span !== undefined ? { span } : {}),
    });
  }

  const allModelsUnprojected = [
    ...Object.values(table.defaultNamespace.models),
    ...explicitNamespaces.flatMap((ns) => Object.values(ns.models)),
  ];
  // Full set, including excluded models — needed so field-type checks below
  // still recognize a reference to an excluded model as "a relation", not an
  // unsupported scalar type.
  const modelNames = new Set(allModelsUnprojected.map((m) => m.name));

  // Models marked `@@idb.exclude`. Empty (no-op) in "full" projection. This
  // is the *only* way a model ends up excluded — relations never add to this
  // set (ADR 013 §"Why we don't cascade on requiredness"); a surviving
  // model's relation into this set is dropped, not cascaded.
  const excludedModelNames = new Set(
    projection === "client" ? allModelsUnprojected.filter((m) => attributes.isModelExcluded(m)).map((m) => m.name) : []
  );

  // `@@ignore` models and `@ignore` relations stay in the contract, flagged so
  // the client hides them while their stores and foreign keys keep working.
  // `@ignore` scalar fields leave the contract.
  const ignored = collectIgnoredDeclarations(allModelsUnprojected, excludedModelNames, attributes, (message, span) =>
    diagnostics.push({ code: "IDB_IGNORED_FIELD_REFERENCED", message, sourceId, span })
  );

  // The models actually interpreted — excluded models are dropped entirely
  // in "client" projection, never reaching `interpretModel`.
  const allModels = allModelsUnprojected.filter((m) => projection !== "client" || !excludedModelNames.has(m.name));

  const interpretedByName = new Map<string, InterpretedModel>();

  // First pass: interpret each model individually
  for (const model of allModels) {
    const result = interpretModel(
      model,
      modelNames,
      enums,
      sourceId,
      diagnostics,
      projection,
      excludedModelNames,
      sourceMap,
      attributes,
      ignored
    );
    if (result) {
      interpretedByName.set(model.name, result);
    }
  }

  // Second pass: resolve backrelation fields
  for (const model of allModels) {
    const interp = interpretedByName.get(model.name);
    if (!interp) continue;

    for (const field of Object.values(model.fields)) {
      if (!modelNames.has(field.typeName)) continue;
      const relationAttr = attributes.field(model, field).relation;
      const relation = relationAttr?.value;

      if (!field.list) {
        // A singular backrelation the first pass left out — it, one of its
        // models, or its owner is `@ignore`/`@@ignore` — keeps a hidden
        // parent-side entry. Delete enforcement reads the deleted model's
        // relations to find child rows, so without the entry a Cascade would
        // orphan them and a Restrict would not block the delete. The FK side
        // keeps the declared action.
        if (relation?.fields !== undefined) continue; // an FK-side relation, handled by the first pass
        const omitted =
          ignored.fieldsByModel.get(model.name)?.has(field.name) === true ||
          ignored.models.has(model.name) ||
          ignored.models.has(field.typeName) ||
          ignored.isOwnerIgnored(field.typeName, model.name, relation?.name);
        if (!omitted) continue;
        const targetInterp = interpretedByName.get(field.typeName);
        if (!targetInterp) continue;
        const fk = hiddenBackrelationFk(targetInterp, field.typeName, model.name, relation?.name);
        if (fk === undefined) continue;
        interp.definition.relations.push({
          name: field.name,
          to: field.typeName,
          cardinality: "1:N",
          localFields: fk.targetFields,
          targetFields: fk.localFields,
          ignored: true,
        });
        sourceMap.set(["models", model.name, "relations", field.name], field.span);
        continue;
      }

      const pair = relationPairKey(field.typeName, model.name, relation?.name);
      // An ignored owner hides its backrelation too. Ignoring the backrelation alone leaves the owner visible.
      const hidden =
        ignored.fieldsByModel.get(model.name)?.has(field.name) === true ||
        ignored.isOwnerIgnored(field.typeName, model.name, relation?.name);
      // A list holds no foreign key, so the join and the actions belong on the
      // other model's `@relation(fields, references)`, as Prisma requires.
      if (relationAttr && (relation?.fields || relation?.references)) {
        diagnostics.push({
          code: "IDB_INVALID_RELATION",
          message: `Back-relation list field "${model.name}.${field.name}" can't declare fields or references. Declare them on the relation field in "${field.typeName}" that holds the foreign key.`,
          sourceId,
          span: relationAttr.span,
        });
        continue;
      }
      if (relationAttr && (relation?.onDelete || relation?.onUpdate)) {
        diagnostics.push({
          code: "IDB_RELATION_ACTION_NOT_ON_FOREIGN_KEY",
          message: `Back-relation list field "${model.name}.${field.name}" can't declare onDelete or onUpdate. Declare them on the relation field in "${field.typeName}" that holds the foreign key.`,
          sourceId,
          span: relationAttr.span,
        });
        continue;
      }
      // Already warned about and dropped by the first pass — don't also
      // report it as an unresolved backrelation.
      if (excludedModelNames.has(field.typeName)) continue;

      const targetInterp = interpretedByName.get(field.typeName);
      if (!targetInterp) continue;

      // Find the FK in the target model that points back to this model. A
      // visible list pairs with the last one that isn't `@ignore`.
      const hiddenByModel = ignored.models.has(model.name) || ignored.models.has(field.typeName);
      const fk =
        hidden || hiddenByModel
          ? hiddenBackrelationFk(targetInterp, field.typeName, model.name, relation?.name)
          : targetInterp.fksByTarget.get(model.name);
      if (!fk) {
        if (ignored.fallbackBackrelations.has(pair)) continue;
        // A hidden list with no foreign key, such as one side of an implicit
        // many-to-many relation, has nothing to enforce, so it is left out.
        if (hidden || hiddenByModel) continue;
        interp.definition.relations.push({
          name: field.name,
          to: field.typeName,
          cardinality: "1:N",
          localFields: [],
          targetFields: [],
          unresolvedBackrelation: true,
        });
        continue;
      }

      // The 1:N side: localFields are the PK fields of this model, targetFields are the FK fields in the target
      interp.definition.relations.push({
        name: field.name,
        to: field.typeName,
        cardinality: "1:N",
        localFields: fk.targetFields,
        targetFields: fk.localFields,
        ...(hidden ? { ignored: true } : {}),
      });
      sourceMap.set(["models", model.name, "relations", field.name], field.span);
    }
  }

  const models = [...interpretedByName.values()].map((model) => model.definition);
  const sharedDiagnostics = validateIdbContractDefinition({ models, enums: Object.values(enums) });
  diagnostics.push(
    ...sharedDiagnostics.map(({ code, message, at }) => {
      const span = sourceMap.resolve(at);
      return { code, message, sourceId, ...(span !== undefined ? { span } : {}) };
    })
  );
  if (diagnostics.length > 0) {
    return notOk({ summary: "PSL to IDB contract interpretation failed", diagnostics });
  }

  // Enum declarations are validated before projection; only referenced enums reach a client contract.
  const keptEnums = Object.values(enums).filter(
    (node) =>
      projection !== "client" || models.some((model) => model.fields.some((field) => field.enumName === node.name))
  );
  return ok({ definition: { models, enums: keptEnums }, sourceMap });
}

/** Interpret PSL through the same definition builder used by the TypeScript DSL. */
export function interpretPslDocumentToIdbContract(
  table: SymbolTable,
  sourceId: string,
  options?: InterpretPslOptions
): Result<Contract<IdbStorage>, ContractSourceDiagnostics> {
  const result = lowerPslDocumentToIdbContractDefinition(table, sourceId, options);
  if (!result.ok) return result;
  return ok(buildIdbContractFromDefinition(result.value.definition));
}
