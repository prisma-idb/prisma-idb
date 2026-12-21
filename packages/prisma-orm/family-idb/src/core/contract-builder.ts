import type { Contract } from "@prisma/orm-framework/contract/types";
import type { IdbKeyPath, IdbReferentialAction, IdbStorage } from "@prisma-idb/target-idb/pack";
import { buildIdbContractFromDefinition } from "./build-contract-from-definition";
import type {
  IdbContractDefinition,
  IdbEnumNode,
  IdbExecutionDefaultNode,
  IdbFieldNode,
  IdbIndexNode,
  IdbModelNode,
  IdbRelationNode,
} from "./contract-definition";
import type { ContractProjection } from "./psl-interpreter";
import { warnDroppedRelation } from "./psl-interpreter";
import { IdbContractError } from "./contract-error";
import type { FieldDefault, GeneratedDefault } from "./field-defaults";
import { idbGeneratorFunctionRegistry, idbGeneratorNode } from "./generator-functions";
import {
  decimalDefaultMessage,
  intDefaultMessage,
  literalValueMatchesCodec,
  validateIdbContractDefinition,
  validateRelationActionPlacement,
  type IdbDiagnostic,
} from "./validate-definition";

// ── Field type system ─────────────────────────────────────────────────────────

/** Scalar names supported by the TypeScript IDB contract builder. */
type PrismaScalarType = "String" | "Int" | "Float" | "Boolean" | "DateTime" | "BigInt" | "Decimal" | "Json" | "Bytes";

/** A required scalar, nullable scalar, or required scalar-list declaration. */
type PrismaScalarFieldSpec = PrismaScalarType | `${PrismaScalarType}?` | `${PrismaScalarType}[]`;

/**
 * A field spec string: the Prisma scalar type name, optionally suffixed with
 * `?` for a nullable scalar or `[]` for a required list (e.g. `"String"`, `"Int?"`, `"DateTime[]"`).
 */
export type FieldSpec<EnumName extends string = never> =
  PrismaScalarFieldSpec | EnumName | `${EnumName}?` | `${EnumName}[]`;

/** A named enum's ordered string values. Each value is also its member name. */
export type EnumDef = readonly string[];

/** Named string enums available to model field declarations. */
export type EnumDefs = Readonly<Record<string, EnumDef>>;

const SCALAR_TO_CODEC_ID: Record<PrismaScalarType, string> = {
  String: "idb/string@1",
  Int: "idb/int32@1",
  Float: "idb/double@1",
  Boolean: "idb/bool@1",
  DateTime: "idb/date@1",
  BigInt: "idb/bigint@1",
  Decimal: "idb/decimal@1",
  Json: "idb/json@1",
  Bytes: "idb/bytes@1",
};

// ── Input types ───────────────────────────────────────────────────────────────

/** The join and storage options every relation shares. */
type RelationBase = {
  readonly to: string;
  readonly on: {
    readonly local: readonly string[];
    readonly target: readonly string[];
  };
  /**
   * Whether a to-one (`N:1` / `1:1`) relation can be absent. Defaults to
   * `true` when any `on.local` field is nullable (`"String?"`), `false`
   * otherwise. Ignored for `1:N`.
   */
  readonly nullable?: boolean;
  /**
   * Whether the contract indexes this relation's foreign-key fields (`on.local`).
   * Defaults to `true`, because IndexedDB has no joins and a relation read is an
   * index lookup on the foreign key. Set `false` to skip the index. A declared
   * index with the same name and single-field keyPath also replaces it.
   * Ignored for `1:N`.
   */
  readonly index?: boolean;
  /**
   * Hides this side of the relation from the client: `include()` and nested
   * writes refuse it. Its foreign key and referential actions are still
   * enforced. The other side stays visible unless it sets `ignored` too, while
   * PSL `@ignore` on the foreign-key side also hides the matching backrelation.
   */
  readonly ignored?: boolean;
};

/**
 * A reference relation. Only an `"N:1"` relation, which holds the foreign key,
 * declares referential actions, as in Prisma. For a one-to-one relation,
 * declare the side that holds the foreign key as `"N:1"`.
 */
export type RelationDef =
  | (RelationBase & {
      readonly cardinality: "N:1";
      readonly onDelete?: IdbReferentialAction;
      readonly onUpdate?: IdbReferentialAction;
    })
  | (RelationBase & {
      readonly cardinality: "1:1" | "1:N";
      readonly onDelete?: never;
      readonly onUpdate?: never;
    });

/** The key fields and flags of one secondary index. */
export type IndexDef = {
  /** A single field name, or an ordered list of field names for a compound (multi-field) index. */
  readonly keyPath: IdbKeyPath;
  readonly unique?: boolean;
  readonly multiEntry?: boolean;
};

/** The fields, storage layout, relations, and projection rules of one model. */
export type ModelDef<EnumName extends string = never> = ModelDefBody<EnumName> &
  (
    | {
        /** The primary key field, or an ordered list of fields for a compound primary key. */
        readonly key: IdbKeyPath;
        /**
         * Hides the model and its relations from the client. Its store, rows and
         * referential actions stay in IndexedDB, and its rows stay local.
         */
        readonly ignored?: boolean;
      }
    | {
        /**
         * An `ignored: true` model may omit its key, like a PSL `@@ignore` model without
         * `@id` or `@@id`. Its store then keeps rows under keys IndexedDB generates.
         */
        readonly key?: IdbKeyPath;
        /**
         * Hides the model and its relations from the client. Its store, rows and
         * referential actions stay in IndexedDB, and its rows stay local.
         */
        readonly ignored: true;
      }
  );

/** Everything in a {@link ModelDef} except its key and `ignored` flag. */
type ModelDefBody<EnumName extends string> = {
  readonly store: string;
  /** All scalar fields on the model. Use `"Type"` for non-nullable, `"Type?"` for nullable. */
  readonly fields: Record<string, FieldSpec<EnumName>>;
  readonly indexes?: Record<string, IndexDef>;
  readonly relations?: Record<string, RelationDef>;
  /**
   * Defaults keyed by field name, the TypeScript counterpart of PSL `@default(...)`,
   * `@onCreate(...)` and `@onUpdate(...)`. A sibling map to `fields`, deliberately not folded into
   * `FieldSpec` (a bare type string) to avoid widening that type.
   *
   * `now()` fills the field with the time of `create()`, and `autoincrement()` asks
   * IndexedDB's key generator to assign the store's single `Int` key. A
   * `{ onCreate, onUpdate }` entry names the generator functions the client runs,
   * written with `gen`: `{ onCreate: gen.uuid(7) }` or
   * `{ onCreate: gen.now(), onUpdate: gen.now() }`.
   * A literal fills the field on `create()` and also feeds the `setDefault`
   * referential action, like PSL `@default("x")`.
   */
  readonly defaults?: Record<string, FieldDefault | GeneratedDefault | string | number | boolean | readonly unknown[]>;
  /**
   * Literal default values, keyed by field name — feeds only the `setDefault`
   * referential action (a child's FK field is reset to its own declared
   * default when its parent is deleted/updated with `onDelete`/`onUpdate:
   * "setDefault"`). Does NOT fill the field on `create()`; declare a literal in
   * `defaults` for that. Do not list a field in both maps.
   */
  readonly fieldDefaults?: Record<string, string | number | boolean>;
  /** Server-only model — dropped when `defineContract` runs with `{ projection: "client" }`. See ADR 012. */
  readonly exclude?: boolean;
  /** Server-only fields on an otherwise-synced model — dropped in client projection. See ADR 012. */
  readonly excludeFields?: readonly string[];
};

/** Family and target metadata together with the models and enums to build. */
export type DefineContractInput<TEnums extends EnumDefs = Record<never, never>> = {
  /** Pass the default export of `@prisma-idb/family-idb/pack`. */
  readonly family: { readonly familyId: "idb"; readonly id: string };
  /** Pass the default export of `@prisma-idb/target-idb/pack`. */
  readonly target: { readonly targetId: string; readonly id: string };
  readonly enums?: TEnums;
  readonly models: Record<string, ModelDef<Extract<keyof TEnums, string>>>;
};

/** Projection settings for the TypeScript contract builder. */
export type DefineContractOptions = {
  /** @default "full" */
  readonly projection?: ContractProjection;
};

/** A model's `defaults` and `fieldDefaults`, read once from the authored definition. */
type CapturedDefaults = {
  readonly defaults: NonNullable<ModelDef<string>["defaults"]>;
  readonly fieldDefaults: NonNullable<ModelDef<string>["fieldDefaults"]>;
};

/**
 * Copies a `defaults` or `fieldDefaults` map once, reading each entry once. An accessor on
 * the map or on one of its entries then returns the same value to every check and to
 * lowering, so a value can't pass a check and be replaced before it is stored. A list
 * default is copied too. A non-enumerable entry is kept, and stays non-enumerable, only when
 * a field declares it: nothing else reads an entry that names no field, so it is never evaluated.
 */
function captureDefaultMap<Value>(
  map: Record<string, Value> | undefined,
  declared: ReadonlySet<string>
): Record<string, Value> {
  const captured: Record<string, Value> = Object.create(null);
  if (map === undefined || map === null) return captured;
  for (const name of Object.getOwnPropertyNames(map)) {
    const enumerable = Object.prototype.propertyIsEnumerable.call(map, name);
    if (!enumerable && !declared.has(name)) continue;
    const value = map[name] as Value;
    Object.defineProperty(captured, name, {
      value: Array.isArray(value) ? [...value] : value,
      enumerable,
      writable: true,
      configurable: true,
    });
  }
  return captured;
}

/**
 * Captures every model's default maps, excluded models included. The model definitions
 * stay as authored, so the properties that projection reads are read as before.
 */
function captureModelDefaults(models: Record<string, ModelDef<string>>): Map<string, CapturedDefaults> {
  const captured = new Map<string, CapturedDefaults>();
  for (const [modelName, def] of Object.entries(models)) {
    const { defaults, fieldDefaults, fields } = def;
    // The fields that lowering sees: it lists them, so a hidden one is not declared.
    const declared = new Set(Object.keys(fields));
    captured.set(modelName, {
      defaults: captureDefaultMap(defaults, declared),
      fieldDefaults: captureDefaultMap(fieldDefaults, declared),
    });
  }
  return captured;
}

/** Internal source names survive projection so the shared validator can check exclusions. */
type ProjectedModelDef = ModelDef<string> & {
  readonly declaredFields?: readonly string[];
  readonly relationFields?: readonly string[];
};

/**
 * Drops `exclude: true` models and `excludeFields` entries for the client
 * projection (ADR 012). Any relation a survivor still has to an excluded
 * model is dropped too (ADR 013) — for every cardinality, required or not;
 * the model itself is never excluded as a result (see ADR 013 §"Why we
 * don't cascade on requiredness"). The underlying FK scalar field (if any)
 * is kept, orphaned but inert.
 */
function projectModelsForClient(
  models: Record<string, ModelDef<string>>,
  captured: ReadonlyMap<string, CapturedDefaults>,
  droppedRelationDiagnostics: IdbDiagnostic[]
): Record<string, ProjectedModelDef> {
  const excludedModelNames = new Set(
    Object.entries(models)
      .filter(([, def]) => def.exclude === true)
      .map(([name]) => name)
  );

  const result: Record<string, ProjectedModelDef> = Object.create(null);

  for (const [modelName, def] of Object.entries(models)) {
    const modelDefaults = captured.get(modelName)!;
    if (excludedModelNames.has(modelName)) {
      // The projection drops this model before any other check reads it.
      checkExcludedDefaults(modelName, def, Object.keys(def.fields), modelDefaults);
      continue;
    }

    const excludedFields = new Set(def.excludeFields ?? []);
    checkExcludedDefaults(modelName, def, excludedFields, modelDefaults);
    const relations: Record<string, RelationDef> = Object.create(null);
    for (const [relName, rel] of Object.entries(def.relations ?? {})) {
      if (excludedModelNames.has(rel.to)) {
        const before = droppedRelationDiagnostics.length;
        validateRelationActionPlacement(modelName, { name: relName, ...rel }, (code, message, at) => {
          droppedRelationDiagnostics.push({ code, message, at });
        });
        if (droppedRelationDiagnostics.length === before) warnDroppedRelation(modelName, relName, rel.to);
        continue;
      }
      relations[relName] = rel;
    }

    const fields: Record<string, FieldSpec<string>> = Object.create(null);
    for (const [fieldName, spec] of Object.entries(def.fields)) {
      if (excludedFields.has(fieldName)) continue;
      fields[fieldName] = spec;
    }

    const { store, key, indexes, ignored } = def;
    // `def` already pairs a missing `key` with `ignored: true`; picking its
    // properties one by one hides that pairing from the type checker.
    result[modelName] = {
      store,
      ...(key === undefined ? {} : { key }),
      ...(indexes === undefined ? {} : { indexes }),
      ...(ignored === undefined ? {} : { ignored }),
      ...modelDefaults,
      excludeFields: [...excludedFields],
      fields,
      relations,
      declaredFields: Object.keys(def.fields),
      relationFields: Object.keys(def.relations ?? {}),
    } as ProjectedModelDef;
  }

  return result;
}

// ── Validate key/index field types against IDB's valid-key algorithm ──────────

/** A field type name with its nullability and list shape. */
type ParsedFieldSpec = {
  readonly typeName: string;
  readonly nullable: boolean;
  readonly many: boolean;
};

/** Separate the field type name from nullable and list suffixes. */
function parseFieldSpec(spec: string): ParsedFieldSpec {
  const nullable = spec.endsWith("?");
  const withoutOptional = nullable ? spec.slice(0, -1) : spec;
  const many = withoutOptional.endsWith("[]");
  return {
    typeName: many ? withoutOptional.slice(0, -2) : withoutOptional,
    nullable,
    many,
  };
}

// ── Lowering into the shared contract definition ──────────────────────────────

/**
 * Lower named string enum members and check TS-only input shapes. Runs on
 * the complete enum map, so a client projection still rejects an invalid enum
 * that only excluded models use.
 */
function lowerEnums(enums: EnumDefs): IdbEnumNode[] {
  return Object.entries(enums).map(([name, values]) => {
    // Preserve the existing TS input restriction on inherited object keys.
    // Validation refuses `__proto__` with `IDB_RESERVED_NAME`, as in PSL.
    if (name !== "__proto__" && name in SCALAR_TO_CODEC_ID && !Object.hasOwn(SCALAR_TO_CODEC_ID, name)) {
      throw new Error(`defineContract: enum "${name}" conflicts with the built-in scalar type of the same name.`);
    }
    if (!Array.isArray(values)) new Set(values);
    return { name, members: values.map((value) => ({ name: value, value })) };
  });
}

/**
 * Client projection: drop enums that no remaining field uses, so an enum that
 * only excluded models or fields reference doesn't reach the client contract.
 */
function keepReferencedEnums(enums: readonly IdbEnumNode[], models: Record<string, ModelDef<string>>): IdbEnumNode[] {
  const referenced = new Set(
    Object.values(models).flatMap((def) => Object.values(def.fields).map((spec) => parseFieldSpec(spec).typeName))
  );
  return enums.filter((node) => referenced.has(node.name));
}

/** Translate one field declaration, and its literal default if it has one, into a field node. */
function lowerField(
  name: string,
  spec: FieldSpec<string>,
  enums: EnumDefs,
  literalDefault: string | number | boolean | undefined,
  executionDefault: IdbExecutionDefaultNode | undefined
): IdbFieldNode {
  const { typeName, nullable, many } = parseFieldSpec(spec);
  const isEnum = Object.hasOwn(enums, typeName);
  const codecId = isEnum ? SCALAR_TO_CODEC_ID.String : SCALAR_TO_CODEC_ID[typeName as PrismaScalarType];
  return {
    name,
    codecId: codecId ?? "",
    ...(codecId === undefined ? { unsupportedType: typeName } : {}),
    nullable,
    list: many,
    ...(isEnum ? { enumName: typeName } : {}),
    ...(literalDefault !== undefined ? { literalDefault } : {}),
    ...(executionDefault !== undefined ? { executionDefault } : {}),
  };
}

/** Translate one relation declaration into a relation node, resolving whether a to-one relation is nullable. */
function lowerRelation(name: string, rel: RelationDef, def: ModelDef<string>): IdbRelationNode {
  return {
    name,
    to: rel.to,
    cardinality: rel.cardinality,
    localFields: rel.on.local,
    targetFields: rel.on.target,
    // The emitter rejects a to-one relation without a boolean `nullable`.
    ...(rel.cardinality === "1:N"
      ? {}
      : { nullable: rel.nullable ?? rel.on.local.some((f) => def.fields[f]?.endsWith("?") === true) }),
    ...(rel.onDelete !== undefined ? { onDelete: rel.onDelete } : {}),
    ...(rel.onUpdate !== undefined ? { onUpdate: rel.onUpdate } : {}),
    ...(rel.index !== undefined ? { index: rel.index } : {}),
    ...(rel.ignored === true ? { ignored: true } : {}),
  };
}

/** Translate one index declaration into an index node. */
function lowerIndex(name: string, idx: IndexDef): IdbIndexNode {
  return {
    name,
    keyPath: idx.keyPath,
    unique: idx.unique ?? false,
    ...(idx.multiEntry !== undefined ? { multiEntry: idx.multiEntry } : {}),
  };
}

/** A `defaults` entry: a helper's result, generator function calls, or a literal value. */
type DeclaredDefault = FieldDefault | GeneratedDefault | string | number | boolean | readonly unknown[];

const GENERATOR_PHASES = ["onCreate", "onUpdate"] as const;

/** A generator function call as a `gen` helper returns it. */
function isGeneratorCall(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { name?: unknown }).name === "string" &&
    typeof (value as { args?: unknown }).args === "object" &&
    (value as { args?: unknown }).args !== null
  );
}

/** `true` for a `{ onCreate, onUpdate }` entry: at least one phase, each a generator function call. */
function isGeneratedDefault(value: DeclaredDefault): value is GeneratedDefault {
  if (typeof value !== "object" || Array.isArray(value) || "kind" in value) return false;
  const keys = Object.keys(value);
  return (
    keys.length > 0 &&
    keys.every((key) => (GENERATOR_PHASES as readonly string[]).includes(key)) &&
    keys.every((key) => isGeneratorCall((value as Record<string, unknown>)[key]))
  );
}

/** Runtime callers must supply a scalar literal or one of this package's helper shapes. */
function isDeclaredDefault(value: unknown): value is DeclaredDefault {
  if (Array.isArray(value) || typeof value === "string" || typeof value === "number" || typeof value === "boolean")
    return true;
  if (typeof value !== "object" || value === null) return false;
  if (isGeneratedDefault(value as DeclaredDefault)) return true;
  const helper = value as FieldDefault;
  if (helper.kind === "autoincrement") return true;
  if (helper.kind !== "execution" || typeof helper.execution !== "object" || helper.execution === null) return false;
  const { onCreate, onUpdate } = helper.execution;
  return typeof onCreate === "object" && onCreate !== null && onCreate.id === "timestampNow" && onUpdate === undefined;
}

/**
 * Resolves the generator function calls of a `{ onCreate, onUpdate }` entry for
 * the field's codec, through the same generator functions as PSL `@onCreate(...)`
 * and `@onUpdate(...)`. A call that does not apply to the field is refused with
 * upstream's message.
 */
function lowerGeneratedDefault(
  modelName: string,
  fieldName: string,
  spec: FieldSpec<string>,
  enums: EnumDefs,
  declared: GeneratedDefault
): IdbExecutionDefaultNode {
  const { typeName, many } = parseFieldSpec(spec);
  const codecId = Object.hasOwn(enums, typeName) ? undefined : SCALAR_TO_CODEC_ID[typeName as PrismaScalarType];
  const subject = `Field "${modelName}.${fieldName}"`;
  const fail = (message: string): never => {
    throw new IdbContractError([
      {
        code: "IDB_INVALID_DEFAULT_VALUE",
        message,
        at: ["models", modelName, "fields", fieldName, "executionDefault"],
      },
    ]);
  };
  const node: { onCreate?: IdbExecutionDefaultNode["onCreate"]; onUpdate?: IdbExecutionDefaultNode["onUpdate"] } = {};
  for (const phase of GENERATOR_PHASES) {
    const call = declared[phase];
    if (call === undefined) continue;
    if (many) {
      fail(`${subject} is a list and cannot use ${phase}: ${call.name}(). Lists have no per-element generated values.`);
    }
    if (!idbGeneratorFunctionRegistry.has(call.name)) {
      fail(`${subject}: no pack in the contract declares the generator function "${call.name}".`);
    }
    const resolution =
      codecId === undefined
        ? undefined
        : idbGeneratorFunctionRegistry.resolve(call, { codecId, typeParams: undefined, length: undefined });
    if (resolution?.ok) {
      node[phase] = idbGeneratorNode(resolution.generator);
      continue;
    }
    fail(
      resolution?.reason === "refused"
        ? `${subject}: ${resolution.message}`
        : `${subject}: ${call.name}() does not apply to ${codecId === undefined ? "the field's type" : `codec "${codecId}"`}.`
    );
  }
  return node as IdbExecutionDefaultNode;
}

/**
 * Returns an own entry of a defaults map, or `undefined` when there is none.
 * Reads own properties only, so a field named like an `Object.prototype` member
 * (for example `toString`) never picks up an inherited value.
 */
function ownEntry<T>(map: Record<string, T> | undefined, fieldName: string): T | undefined {
  return map && Object.hasOwn(map, fieldName) ? map[fieldName] : undefined;
}

/** Recognize readonly list defaults separately from helper objects. */
function isListDefault(value: DeclaredDefault): value is readonly unknown[] {
  return Array.isArray(value);
}

/** `true` for `autoincrement()`, which sets a store property and no field default. */
function isAutoincrement(declared: DeclaredDefault | undefined): boolean {
  return (
    declared !== undefined &&
    typeof declared === "object" &&
    !isListDefault(declared) &&
    "kind" in declared &&
    declared.kind === "autoincrement"
  );
}

/**
 * Lowers one field's declared defaults. A `defaults` literal fills the field on
 * `create()` and feeds `setDefault`, as PSL `@default("x")` does. A `fieldDefaults`
 * literal feeds `setDefault` only.
 */
function lowerFieldDefaults(
  declared: DeclaredDefault | undefined,
  setDefaultLiteral: string | number | boolean | undefined,
  lowerGenerated: (declared: GeneratedDefault) => IdbExecutionDefaultNode
): { literalDefault?: string | number | boolean; executionDefault?: IdbExecutionDefaultNode } {
  if (declared === undefined || isAutoincrement(declared)) {
    return setDefaultLiteral !== undefined ? { literalDefault: setDefaultLiteral } : {};
  }
  if (isListDefault(declared)) {
    return { executionDefault: { onCreate: { id: "literal", params: { value: [...declared] } } } };
  }
  if (isGeneratedDefault(declared)) {
    // A generator supplies the create value, so a `setDefault` literal is kept beside it.
    return {
      ...(setDefaultLiteral !== undefined ? { literalDefault: setDefaultLiteral } : {}),
      executionDefault: lowerGenerated(declared),
    };
  }
  if (typeof declared === "object") {
    return declared.kind === "execution" ? { executionDefault: declared.execution } : {};
  }
  return {
    literalDefault: declared,
    executionDefault: { onCreate: { id: "literal", params: { value: declared } } },
  };
}

/**
 * Rejects invalid default values, entries that name an undeclared field,
 * and fields listed in both maps. Excluded fields stay allowed: a client
 * projection drops them from `fields` but they are still declared.
 */
function checkDeclaredDefaults(modelName: string, def: ProjectedModelDef, captured: CapturedDefaults): void {
  const fail = (name: string, message: string) => failDefault(modelName, name, message);
  for (const [mapName, map] of [
    ["defaults", captured.defaults],
    ["fieldDefaults", captured.fieldDefaults],
  ] as const) {
    for (const [name, value] of Object.entries(map)) {
      if (!Object.hasOwn(def.fields, name) && !def.excludeFields?.includes(name)) {
        fail(name, `Model "${modelName}" ${mapName} references field "${name}", which is not declared in "fields".`);
      }
      if (!isDeclaredDefault(value) || (mapName === "fieldDefaults" && typeof value === "object")) {
        fail(
          name,
          `Model "${modelName}" ${mapName} field "${name}" must be a scalar literal${mapName === "defaults" ? " or a recognized default helper result" : ""}.`
        );
      }
    }
  }
  // Own names, not enumerable ones: lowering reads a non-enumerable entry, so it can duplicate one too.
  for (const name of Object.getOwnPropertyNames(captured.defaults)) {
    if (Object.hasOwn(captured.fieldDefaults, name)) {
      fail(name, `Model "${modelName}" declares a default for field "${name}" in both "defaults" and "fieldDefaults".`);
    }
  }
}

/** Throws an `IDB_INVALID_DEFAULT_VALUE` error located at the named field's default. */
function failDefault(modelName: string, name: string, message: string): never {
  throw new IdbContractError([
    {
      code: "IDB_INVALID_DEFAULT_VALUE",
      message,
      at: ["models", modelName, "fields", name, "literalDefault"],
    },
  ]);
}

/**
 * A client projection drops an excluded field or model before the shared validator reads it, so
 * the defaults of `Float`, `Int` and `Decimal` fields are checked here and a client build refuses
 * what a full build refuses. Reading each entry by name finds a non-enumerable one too, as lowering
 * does. Other types are not checked here, as in the shared validator.
 */
function checkExcludedDefaults(
  modelName: string,
  def: ModelDef<string>,
  names: Iterable<string>,
  captured: CapturedDefaults
): void {
  for (const name of names) {
    const spec = ownEntry(def.fields, name);
    if (spec === undefined) continue;
    const type = parseFieldSpec(spec);
    if (type.many) continue;
    for (const map of [captured.defaults, captured.fieldDefaults]) {
      const value = ownEntry(map, name);
      const label = `Field "${modelName}.${name}"`;
      if (type.typeName === "Float") {
        checkFiniteDefault(modelName, name, value, (field, message) => failDefault(modelName, field, message));
      } else if (type.typeName === "Int" && typeof value === "number") {
        if (!literalValueMatchesCodec(value, "idb/int32@1")) {
          failDefault(modelName, name, intDefaultMessage(label, String(value)));
        }
      } else if (
        type.typeName === "Decimal" &&
        (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
      ) {
        if (!literalValueMatchesCodec(value, "idb/decimal@1")) {
          failDefault(modelName, name, decimalDefaultMessage(label, value));
        }
      }
    }
  }
}

/** A contract stores a Float default as JSON, which has no number for NaN or an infinity. */
function checkFiniteDefault(
  modelName: string,
  name: string,
  value: unknown,
  fail: (name: string, message: string) => never
): void {
  if (typeof value !== "number" || Number.isFinite(value)) return;
  fail(
    name,
    `Field "${modelName}.${name}" has the default ${value}, which a contract can't store. Use a finite number.`
  );
}

/** Translate one model declaration into a model node. */
function lowerModel(
  modelName: string,
  def: ProjectedModelDef,
  enums: EnumDefs,
  captured: CapturedDefaults
): IdbModelNode {
  checkDeclaredDefaults(modelName, def, captured);
  const key = def.key;
  const autoIncrementFields = Object.keys(def.fields).filter((name) =>
    isAutoincrement(ownEntry(captured.defaults, name))
  );
  return {
    modelName,
    storeName: def.store,
    ...(def.declaredFields
      ? {
          exclusions: {
            fields: def.excludeFields ?? [],
            declaredFields: def.declaredFields,
            relationFields: def.relationFields ?? [],
          },
        }
      : {}),
    ...(key === undefined ? {} : { key }),
    // Same as PSL: the request is retained so validation can reject a misplaced one.
    autoIncrement: autoIncrementFields.length > 0,
    ...(autoIncrementFields.length > 0 ? { autoIncrementFields } : {}),
    fields: Object.entries(def.fields).map(([name, spec]) => {
      const { literalDefault, executionDefault } = lowerFieldDefaults(
        ownEntry(captured.defaults, name),
        ownEntry(captured.fieldDefaults, name),
        (declared) => lowerGeneratedDefault(modelName, name, spec, enums, declared)
      );
      return lowerField(name, spec, enums, literalDefault, executionDefault);
    }),
    indexes: Object.entries(def.indexes ?? {}).map(([name, idx]) => lowerIndex(name, idx)),
    relations: Object.entries(def.relations ?? {}).map(([name, rel]) => lowerRelation(name, rel, def)),
    ...(def.ignored === true ? { ignored: true } : {}),
  };
}

/**
 * Validates a `defineContract` input and lowers it into the shared
 * {@link IdbContractDefinition}. Mirrors upstream's `buildContractDefinition`
 * in `@prisma/orm-family-sql/contract-ts`.
 *
 * Applies the client projection first, so most checks and the definition see
 * only the models and fields the projected contract keeps. Two checks still
 * reject authoring mistakes before projection drops them: the finite-number
 * check on defaults, and referential-action placement on surviving models'
 * relations.
 *
 * @throws {IdbContractError} With every shared diagnostic. TS input shape errors stay in this front end.
 */
export function buildIdbContractDefinition(
  input: DefineContractInput<EnumDefs>,
  options?: DefineContractOptions
): IdbContractDefinition {
  const projection: ContractProjection = options?.projection ?? "full";
  const enums: EnumDefs = input.enums ?? {};
  // Read the model entries once, so capture, projection and lowering all see the same definitions.
  const declared: Record<string, ModelDef<string>> = Object.create(null);
  for (const [modelName, def] of Object.entries(input.models)) declared[modelName] = def;
  const captured = captureModelDefaults(declared);
  const droppedRelationDiagnostics: IdbDiagnostic[] = [];
  const models: Record<string, ProjectedModelDef> =
    projection === "client" ? projectModelsForClient(declared, captured, droppedRelationDiagnostics) : declared;

  const enumNodes = lowerEnums(enums);

  const definition = {
    enums: enumNodes,
    models: Object.entries(models).map(([modelName, def]) =>
      lowerModel(modelName, def, enums, captured.get(modelName)!)
    ),
  };
  const diagnostics = [...droppedRelationDiagnostics, ...validateIdbContractDefinition(definition)];
  if (diagnostics.length > 0) throw new IdbContractError(diagnostics);
  return { ...definition, enums: projection === "client" ? keepReferencedEnums(enumNodes, models) : enumNodes };
}

// ── defineContract ────────────────────────────────────────────────────────────

/**
 * Builds a typed IDB contract from a developer-friendly model definition.
 *
 * @throws {IdbContractError} Lists every shared diagnostic with its `IDB_*` code.
 * Unlike upstream TS authoring, which throws the first `CONTRACT.*` error,
 * IDB collects all definition diagnostics before throwing.
 *
 * This is the TypeScript-first (no-emit) authoring path per ADR 006. The
 * returned contract object can be passed directly to `createIdbClient()` or
 * to `typescriptContract()` for config-file usage.
 *
 * @example
 * ```ts
 * import { defineContract } from '@prisma-idb/family-idb/contract-ts';
 * import idbFamily from '@prisma-idb/family-idb/pack';
 * import idbTarget from '@prisma-idb/target-idb/pack';
 *
 * export default defineContract({
 *   family: idbFamily,
 *   target: idbTarget,
 *   models: {
 *     User: {
 *       store: 'users',
 *       key: 'id',
 *       fields: { id: 'String', name: 'String?', email: 'String' },
 *       indexes: { byEmail: { keyPath: 'email', unique: true } },
 *     },
 *   },
 * });
 * ```
 */
export function defineContract<const TEnums extends EnumDefs = Record<never, never>>(
  input: DefineContractInput<TEnums>,
  options?: DefineContractOptions
): Contract<IdbStorage> {
  return buildIdbContractFromDefinition(buildIdbContractDefinition(input, options));
}
