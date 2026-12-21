import { assembleAuthoringContributions } from "@prisma/orm-framework/components/control";
import { type DataTypeSupport, knownTags, type WrittenScalar } from "@prisma/orm-framework/components/authoring";
import type { GeneratorPhase } from "@prisma/orm-framework/components/components";
import { createDataTypeLookup, dataTypeId } from "@prisma/orm-framework/components/codec";
import idbTarget from "@prisma-idb/target-idb/pack";
import type { ContractSourceDiagnostic } from "@prisma/orm-framework/config/config-types";
import {
  EMPTY_DATA_TYPES,
  bool,
  createBinder,
  fieldAttribute,
  funcCall,
  generatorAttributeSpec,
  identifier,
  interpretAttribute,
  leafDiagnostic,
  list,
  mapArg,
  mapPslDiagnostics,
  modelAttribute,
  nodePslSpan,
  numLiteral,
  oneOf,
  optional,
  str,
  taggedLiteral,
  typeGeneratorAttributeSpec,
} from "@prisma/orm-framework/psl-parser";
import type {
  ArgType,
  AttributeCtx,
  AttributeSpec,
  AttributeSpecNamespace,
  FieldAttributeCtx,
  FieldSymbol,
  ModelAttributeCtx,
  ModelSymbol,
  PslSpan,
  ResolvedAttribute,
  SymbolTable,
  TypeAttributeSpecContext,
  TypedFuncCall,
} from "@prisma/orm-framework/psl-parser";
import {
  FunctionCallAst,
  PslSources,
  SourceFile,
  TaggedLiteralExprAst,
  printSyntax,
} from "@prisma/orm-framework/psl-parser/syntax";
import type {
  FieldAttributeAst,
  ModelAttributeAst,
  ExpressionAst,
  SyntaxNode,
} from "@prisma/orm-framework/psl-parser/syntax";
import { notOk, ok } from "@prisma/orm-framework/utils/result";
import { idbGeneratorFunctionRegistry } from "./generator-functions";
import { idbScalarTypes } from "./psl-scalars";
import { intDefaultMessage, isIntNumeralText } from "./validate-definition";

/*
 * The only module that imports the PSL binder and attribute-spec APIs. They are
 * release-candidate APIs in `@prisma/orm-framework`, so keeping them behind this
 * file limits the churn of a later upstream change to one place. The interpreter
 * reads typed attribute values from {@link IdbAttributeBinder} and never touches
 * attribute arguments itself.
 *
 * Follows upstream's SQL family: `@prisma/orm-family-sql/contract-psl`
 * (`sqlAttributeSpecs`, `interpretModelAttribute`, `interpretFieldAttribute`).
 */

/** The attribute namespace family-idb owns. A foreign PSL parser rejects it, see `stripIdbExcludeAttributes`. */
export const IDB_EXCLUDE_ATTR = "idb.exclude";
/** Prisma's `@ignore`/`@@ignore`: a scalar field leaves the contract; a model or relation is hidden from the client. */
export const IGNORE_ATTR = "ignore";

// ── Argument types ─────────────────────────────────────────────────────────────

/**
 * The value of an `@default(...)` argument as written: its source text, plus the
 * form the interpreter needs to pick a default.
 *
 * The interpreter, not the spec, decides which functions and literals a field
 * type admits. That keeps the `IDB_*` diagnostics (unknown function, bad
 * argument, wrong literal type) in one place, shared with the TypeScript DSL.
 */
export interface IdbDefaultValue {
  /** The argument's source text, trimmed. Quoted in diagnostics and used as the stored value of an enum default. */
  readonly raw: string;
  readonly form:
    | { readonly kind: "string"; readonly value: string }
    | { readonly kind: "boolean"; readonly value: boolean }
    /** `text` is the literal as written, which a `Decimal` default keeps without rounding. */
    | { readonly kind: "number"; readonly value: number; readonly text: string }
    | { readonly kind: "tagged"; readonly written: WrittenScalar }
    | { readonly kind: "identifier"; readonly name: string }
    | { readonly kind: "list"; readonly elements: readonly IdbListDefaultElement[] }
    | { readonly kind: "call"; readonly name: string; readonly args: readonly string[] };
}

/** One element of a `@default([...])` list: a plain literal or an enum member. */
export type IdbListDefaultElement =
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "boolean"; readonly value: boolean }
  | { readonly kind: "number"; readonly value: number; readonly text: string }
  | { readonly kind: "identifier"; readonly name: string };

/** The source text of one syntax node without its surrounding whitespace. */
function sourceText(node: SyntaxNode): string {
  return printSyntax(node).trim();
}

/**
 * An argument that is a call to any function, for example `uuid(7)`. Upstream's
 * `funcCall` is bound to one function name, so it could not report an unknown
 * function by name. This arm only checks the argument is a call; the form is
 * read in {@link defaultValueArg}.
 */
function anyFunctionCall(): ArgType<unknown, AttributeCtx> {
  return {
    ...funcCall("function", { documentation: "A default function." }),
    label: "function call",
    claims: (arg: ExpressionAst) => FunctionCallAst.cast(arg.syntax) !== undefined,
    parse: (arg, ctx) => {
      const call = FunctionCallAst.cast(arg.syntax);
      const name = call?.name();
      if (call === undefined || name === undefined)
        return notOk([leafDiagnostic(ctx, arg, "Expected a function call")]);
      return ok({ fn: sourceText(name.syntax), span: nodePslSpan(arg.syntax, ctx.sources), args: {} });
    },
  };
}

/** Reads the name and the argument text of a call that {@link anyFunctionCall} accepted. */
function callForm(arg: ExpressionAst): IdbDefaultValue["form"] {
  const call = FunctionCallAst.cast(arg.syntax)!;
  return {
    kind: "call",
    name: sourceText(call.name()!.syntax),
    args: Array.from(call.args(), (argument) => sourceText(argument.syntax)),
  };
}

/**
 * The IDB target's data types with their PSL authoring entries: what reads a
 * tagged literal, such as date`2024-01-01T00:00:00Z`, into the value a codec stores.
 */
export const idbDataTypeSupport: DataTypeSupport = (() => {
  const descriptors = new Map(
    idbTarget.types.codecTypes.codecDescriptors.map((descriptor) => [descriptor.codecId, descriptor] as const)
  );
  return {
    entries: idbTarget.authoring.dataTypes,
    lookup: createDataTypeLookup(idbTarget.dataTypes),
    dataTypeOfCodec: (codecId) => {
      const dataType = descriptors.get(codecId)?.dataType;
      return dataType === undefined ? undefined : dataTypeId(dataType);
    },
  };
})();

/**
 * A tagged literal, such as date`2024-01-01T00:00:00Z`. The binder keeps the tag and its
 * text; the interpreter reads them into the field's codec, which knows which
 * tags the field takes and refuses the rest.
 */
function taggedDefault(): ArgType<{ readonly kind: "tagged"; readonly written: WrittenScalar }, AttributeCtx> {
  const tagged = taggedLiteral(knownTags(idbDataTypeSupport), {
    documentation: "A tagged literal, such as date`2024-01-01T00:00:00Z`.",
  });
  // Drop the original output-type witness because parse below returns the written form.
  const { _out: _parsedType, ...metadata } = tagged;
  return {
    ...metadata,
    // Claim only tagged AST nodes so oneOf preserves tag diagnostics while letting untagged arguments try other forms.
    claims: (arg) => TaggedLiteralExprAst.cast(arg.syntax) !== undefined,
    parse: (arg, ctx) => {
      const parsed = tagged.parse(arg, ctx);
      if (!parsed.ok) return parsed;
      const { tag, canonicalization } = parsed.value;
      if (!canonicalization.ok) return notOk([leafDiagnostic(ctx, arg, "Invalid tagged literal text.")]);
      return ok({ kind: "tagged", written: { kind: "tag", tag, text: canonicalization.text } });
    },
  };
}

/** The `@default(...)` argument: a plain or tagged literal, an enum member, a list, or a function call. */
function defaultValueArg(): ArgType<IdbDefaultValue, AttributeCtx> {
  return mapArg(
    oneOf(
      mapArg(bool(), (value) => ({ kind: "boolean" as const, value })),
      mapArg(str(), (value) => ({ kind: "string" as const, value })),
      mapArg(numLiteral(), ({ text }) => ({ kind: "number" as const, value: Number(text), text })),
      taggedDefault(),
      mapArg(identifier(), (name) => ({ kind: "identifier" as const, name })),
      // Keep each element's form, so the interpreter can read it as the field's element type.
      mapArg(
        list(
          oneOf(
            mapArg(bool(), (value): IdbListDefaultElement => ({ kind: "boolean", value })),
            mapArg(str(), (value): IdbListDefaultElement => ({ kind: "string", value })),
            mapArg(numLiteral(), ({ text }): IdbListDefaultElement => ({ kind: "number", value: Number(text), text })),
            mapArg(identifier(), (name): IdbListDefaultElement => ({ kind: "identifier", name }))
          )
        ),
        (elements) => ({ kind: "list" as const, elements })
      ),
      mapArg(anyFunctionCall(), (_call, arg) => callForm(arg))
    ),
    (form, arg) => ({ raw: sourceText(arg.syntax), form })
  );
}

/**
 * A named argument that other Prisma targets give meaning (`sort`, `length`,
 * `clustered`, `type`, `map` on a field default, ...). IDB accepts and ignores
 * it, as it always has, so one schema can serve every target.
 */
const portableOnly = {
  type: optional(oneOf(identifier(), numLiteral(), bool(), str())),
  documentation: "Accepted for schema portability; IDB ignores it.",
};

/** The portable arguments of an attribute that declares a key or an index. */
const portableKeyArgs = { map: portableOnly, length: portableOnly, sort: portableOnly, clustered: portableOnly };

// ── Attribute specs ────────────────────────────────────────────────────────────

/*
 * Argument types are as permissive as the interpreter was before, so that every
 * schema it accepted still binds. Names stay plain identifiers (`identifier()`,
 * not `fieldRef()`): the shared definition validator reports an unknown field
 * with its `IDB_*` code and source span, which `fieldRef()` would pre-empt with
 * a generic reference error.
 */

const mapModelSpec = modelAttribute("map", {
  documentation: "Names the object store this model is stored in.",
  positional: [{ key: "name", type: str(), documentation: "The object store name." }],
});

const idModelSpec = modelAttribute("id", {
  documentation: "Declares a compound primary key for this model.",
  positional: [{ key: "fields", type: list(identifier()), documentation: "The ordered primary-key fields." }],
  named: { ...portableKeyArgs, name: portableOnly },
});

const uniqueModelSpec = modelAttribute("unique", {
  documentation: "Creates a unique index over these fields.",
  positional: [{ key: "fields", type: list(identifier()), documentation: "The ordered indexed fields." }],
  named: {
    ...portableKeyArgs,
    name: { type: optional(str()), documentation: "The index name." },
    map: { type: optional(str()), documentation: "The index name, when `name` is not given." },
  },
});

const indexModelSpec = modelAttribute("index", {
  documentation: "Creates a non-unique index over these fields.",
  positional: [{ key: "fields", type: list(identifier()), documentation: "The ordered indexed fields." }],
  named: {
    ...portableKeyArgs,
    type: portableOnly,
    name: { type: optional(str()), documentation: "The index name." },
    map: { type: optional(str()), documentation: "The index name, when `name` is not given." },
  },
});

const excludeModelSpec = modelAttribute(IDB_EXCLUDE_ATTR, {
  documentation: "Leaves this model out of the client contract.",
});

const ignoreModelSpec = modelAttribute(IGNORE_ATTR, {
  documentation: "Hides this model from the client. IndexedDB keeps its store, records and foreign keys.",
});

const idFieldSpec = fieldAttribute("id", {
  documentation: "Makes this field the primary key.",
  named: portableKeyArgs,
});

const uniqueFieldSpec = fieldAttribute("unique", {
  documentation: "Creates a unique index over this field.",
  named: portableKeyArgs,
});

const defaultFieldSpec = fieldAttribute("default", {
  documentation: "Supplies a value when the field is omitted from a create.",
  positional: [
    {
      key: "value",
      type: defaultValueArg(),
      documentation: "A literal, a tagged literal, an enum member, `now()` or `autoincrement()`.",
    },
  ],
  named: { map: portableOnly },
});

const relationFieldSpec = fieldAttribute("relation", {
  documentation: "Defines the foreign key behind this relation field.",
  positional: [
    { key: "name", type: optional(str()), documentation: "The relation name. Accepted for schema portability." },
  ],
  named: {
    name: { type: optional(str()), documentation: "The relation name. Accepted for schema portability." },
    fields: { type: optional(list(identifier())), documentation: "The local foreign-key fields." },
    references: { type: optional(list(identifier())), documentation: "The referenced fields on the other model." },
    map: { type: optional(str()), documentation: "Accepted for schema portability; IDB ignores it." },
    onDelete: { type: optional(identifier()), documentation: "The referential action on delete." },
    onUpdate: { type: optional(identifier()), documentation: "The referential action on update." },
  },
});

const excludeFieldSpec = fieldAttribute(IDB_EXCLUDE_ATTR, {
  documentation: "Leaves this field out of the client contract.",
});

const ignoreFieldSpec = fieldAttribute(IGNORE_ATTR, {
  documentation:
    "Omits this scalar from the contract. On a relation, hides it from the client and keeps foreign-key enforcement.",
});

/**
 * Every attribute the IDB interpreter reads, keyed by PSL name. Upstream expects a
 * factory per entry because a spec may depend on the field or model; none of
 * these do. The binder refuses other attributes, except the portable `@map`, `@db.*` and `@@schema`.
 */
export const idbAttributeSpecs = {
  model: {
    map: () => mapModelSpec,
    id: () => idModelSpec,
    unique: () => uniqueModelSpec,
    index: () => indexModelSpec,
    [IDB_EXCLUDE_ATTR]: () => excludeModelSpec,
    [IGNORE_ATTR]: () => ignoreModelSpec,
  },
  field: {
    id: () => idFieldSpec,
    unique: () => uniqueFieldSpec,
    default: () => defaultFieldSpec,
    // Editor tooling resolves the field's codec itself and passes it in the context.
    onCreate: generatorAttributeSpec("onCreate"),
    onUpdate: generatorAttributeSpec("onUpdate"),
    relation: () => relationFieldSpec,
    [IDB_EXCLUDE_ATTR]: () => excludeFieldSpec,
    [IGNORE_ATTR]: () => ignoreFieldSpec,
  },
} satisfies AttributeSpecNamespace;

// ── Binding ────────────────────────────────────────────────────────────────────

/** Model attributes IDB reads at most once per model. `@@index` and `@@unique` may repeat. */
const SINGLE_MODEL_ATTRIBUTES = new Set(["map", "id", IDB_EXCLUDE_ATTR, IGNORE_ATTR]);

/**
 * Model attributes IDB accepts: the indexes it reads, and `@@schema`, which
 * names a SQL schema in a schema shared with a SQL server. Anything else is
 * refused rather than dropped.
 */
function isPortableModelAttribute(name: string): boolean {
  return name === "index" || name === "unique" || name === "schema";
}

/** Field attributes IDB reads, each at most once per field. */
const SINGLE_FIELD_ATTRIBUTES = new Set([
  "id",
  "unique",
  "default",
  "onCreate",
  "onUpdate",
  "relation",
  IDB_EXCLUDE_ATTR,
  IGNORE_ATTR,
]);

/** Field attributes that describe a stored value, so a relation field, which stores none, can't take them. */
const SCALAR_ONLY_FIELD_ATTRIBUTES = new Set(["id", "unique", "default", "onCreate", "onUpdate"]);

/**
 * Field attributes IDB accepts without reading, so a schema shared with a SQL
 * server still compiles: `@map` names a SQL column, and `@db.*` a native SQL
 * type. Records are keyed by field name either way. Anything else is refused
 * rather than dropped, since dropping it could change what the schema means.
 */
function isPortableFieldAttribute(name: string): boolean {
  return name === "onCreate" || name === "onUpdate" || name === "map" || name.startsWith("db.");
}

/** One attribute's typed arguments and the source span of the whole attribute. */
export interface BoundAttribute<Value> {
  readonly value: Value;
  readonly span: PslSpan;
}

/** A `@@index` or `@@unique`, with the explicit name it was given, if any. */
export interface BoundIndex {
  readonly unique: boolean;
  readonly fields: readonly string[];
  readonly name: string | undefined;
  readonly span: PslSpan;
}

/** The attributes of one model that the interpreter reads. */
export interface BoundModelAttributes {
  readonly map: BoundAttribute<{ readonly name: string }> | undefined;
  readonly id: BoundAttribute<{ readonly fields: readonly string[] }> | undefined;
  readonly indexes: readonly BoundIndex[];
  /** True when an attribute failed to bind; its diagnostics are already reported. */
  readonly failed: boolean;
}

/** The arguments of `@relation(...)` that the interpreter reads. */
export interface BoundRelation {
  readonly name?: string | undefined;
  readonly fields?: readonly string[] | undefined;
  readonly references?: readonly string[] | undefined;
  readonly onDelete?: string | undefined;
  readonly onUpdate?: string | undefined;
}

/** A generator function call, with the text it is written as, such as `uuid(7)`. */
export interface BoundGeneratorCall extends TypedFuncCall {
  readonly text: string;
}

/** The attributes of one field that the interpreter reads. `id` and `unique` carry only their span. */
export interface BoundFieldAttributes {
  readonly id: PslSpan | undefined;
  readonly unique: PslSpan | undefined;
  readonly default: BoundAttribute<IdbDefaultValue> | undefined;
  /** The generator function call of `@onCreate(fn())`, checked against the field's codec. */
  readonly onCreate: BoundAttribute<BoundGeneratorCall> | undefined;
  /** The generator function call of `@onUpdate(fn())`, checked against the field's codec. */
  readonly onUpdate: BoundAttribute<BoundGeneratorCall> | undefined;
  readonly relation: BoundAttribute<BoundRelation> | undefined;
  /** True when an attribute failed to bind; its diagnostics are already reported. */
  readonly failed: boolean;
}

/** Reads typed attribute values from the models and fields of one parsed schema. */
export interface IdbAttributeBinder {
  /** Binds a model's `@@map`, `@@id`, `@@index` and `@@unique`, reporting failures once. */
  model(model: ModelSymbol): BoundModelAttributes;
  /** Binds a field's `@id`, `@unique`, `@default`, `@onCreate`, `@onUpdate` and `@relation`, reporting failures once. */
  field(model: ModelSymbol, field: FieldSymbol): BoundFieldAttributes;
  /** Validates exclusion markers and retains only key/index presence for a projected-out scalar. */
  excludedField(model: ModelSymbol, field: FieldSymbol): Pick<BoundFieldAttributes, "id" | "unique">;
  /** Checks the scalar default of a field that will be omitted from the contract. */
  checkOmittedFieldDefault(model: ModelSymbol, field: FieldSymbol, bound: BoundFieldAttributes["default"]): void;
  /**
   * Whether `@@idb.exclude` is present. Only the exclusion and ignore attributes are bound, and a malformed one
   * is reported, so an excluded model's other attributes go unread. Its `@ignore` scalars are the exception: the
   * checks the full projection runs on them — keys, indexes, `@unique` and defaults — run here too, because an
   * `@ignore` scalar leaves every projection. They run only when the model's attributes all read, because the
   * full projection stops at a model whose attributes fail. The interpreter checks the relations that join on them.
   */
  isModelExcluded(model: ModelSymbol): boolean;
  /**
   * Whether every attribute of an excluded model reads, so the full projection would check its fields.
   * Checked silently, after {@link IdbAttributeBinder.isModelExcluded}.
   */
  isExcludedModelReadable(model: ModelSymbol): boolean;
  /**
   * Reads the `@relation` of a field of an excluded model. An `@ignore` field is bound and its failures reported,
   * as the full projection binds it. Another field is read silently. `joinsChecked` says whether the full
   * projection would check the fields the relation joins on: it doesn't when the model's key or the field fails.
   */
  readExcludedRelation(
    model: ModelSymbol,
    field: FieldSymbol
  ): { readonly relation: BoundRelation; readonly joinsChecked: boolean } | undefined;
  /** Whether `@idb.exclude` is present. Checked without binding. */
  isFieldExcluded(field: FieldSymbol): boolean;
  /** Whether `@ignore` is present. Checked without binding. */
  isFieldIgnored(field: FieldSymbol): boolean;
  /** Whether `@@ignore` is present. Checked without binding. */
  isModelIgnored(model: ModelSymbol): boolean;
}

/** What {@link createIdbAttributeBinder} needs to bind a parsed schema and report problems against it. */
export interface IdbAttributeBinderInput {
  readonly table: SymbolTable;
  readonly sourceId: string;
  /** The parsed sources. Without them, an equivalent registry is rebuilt from the symbol table. */
  readonly sources: PslSources | undefined;
  /** Receives one diagnostic per attribute that fails to bind. */
  readonly diagnostics: ContractSourceDiagnostic[];
}

/**
 * Rebuilds a source registry from the syntax trees behind the symbol table. Spans
 * only need each tree's text, and printing a tree returns its source exactly, so
 * the rebuilt registry yields the spans of the original.
 */
function sourcesFromSymbolTable(table: SymbolTable, sourceId: string): PslSources {
  const roots = new Set<SyntaxNode>();
  for (const namespace of Object.values(table.namespaces)) {
    for (const model of Object.values(namespace.models)) roots.add(model.node.syntax.root());
  }
  return new PslSources([...roots].map((root) => [root, new SourceFile(sourceId, printSyntax(root))] as const));
}

/**
 * Diagnostics for an ignored field that a primary key, an index or `@unique`
 * references. The interpreter reports them for interpreted models and the
 * binder for excluded ones, so both projections refuse the same schema.
 */
export const ignoredReferenceMessages = {
  key: (model: string, name: string) =>
    `Field "${model}.${name}" is marked @ignore, but the primary key of model "${model}" uses it, and a model needs its key. Remove @ignore from the field.`,
  index: (model: string, name: string) =>
    `Field "${model}.${name}" is marked @ignore, but an index of model "${model}" uses it, and the field is not in the contract. Remove @ignore from the field, or remove the field from the index.`,
  unique: (model: string, name: string) =>
    `Field "${model}.${name}" is marked @ignore, but @unique requires the field in the contract. Remove @ignore or remove @unique.`,
};

/**
 * Binds the supported attributes of a parsed schema, mirroring how upstream's SQL
 * interpreter binds its own. Bind failures become diagnostics in
 * `input.diagnostics`; the caller skips the model or field that failed.
 */
export function createIdbAttributeBinder(input: IdbAttributeBinderInput): IdbAttributeBinder {
  const { table, sourceId, diagnostics } = input;
  const sources = input.sources ?? sourcesFromSymbolTable(table, sourceId);
  // The binder only supplies context to the specs above. Its own diagnostics
  // (for example unresolved types) are left out: the interpreter reports those
  // problems with `IDB_*` codes already.
  const { binder } = createBinder({
    sources,
    symbolTable: table,
    context: {
      authoringContributions: assembleAuthoringContributions([{ authoring: { attributeSpecs: idbAttributeSpecs } }]),
      dataTypes: EMPTY_DATA_TYPES,
      generatorFunctions: idbGeneratorFunctionRegistry,
      controlMutationDefaults: { defaultFunctionRegistry: new Map() },
    },
  });
  const base: AttributeCtx = { sources, symbols: table, binder };

  /** Interprets `attribute` against `spec`. A failure is reported and returns `undefined`. */
  function interpret<Value, Ctx extends AttributeCtx, Node extends FieldAttributeAst | ModelAttributeAst>(
    spec: AttributeSpec<Value, Ctx>,
    attribute: ResolvedAttribute<Node>,
    ctx: Ctx
  ): Value | undefined {
    const result = interpretAttribute(attribute.node, spec, ctx);
    if (result.ok) return result.value;
    diagnostics.push(...mapPslDiagnostics(result.failure, sources));
    return undefined;
  }

  const boundModels = new Map<ModelSymbol, BoundModelAttributes>();

  type AttributeSymbol = ModelSymbol["attributes"][number] | FieldSymbol["attributes"][number];
  const refusedByOwner = new Map<ModelSymbol | FieldSymbol, ReadonlySet<AttributeSymbol>>();

  /**
   * Reports attributes IDB would otherwise drop: a repeat of a single-use
   * attribute, which would lose to the first without a word, and an attribute
   * IDB doesn't support. Excluded fields and models are checked too, so a
   * schema fails the same way in every projection. Each owner is checked once;
   * the result is the set of refused attributes, which binding skips.
   */
  function refuseAttributes(
    owner: ModelSymbol | FieldSymbol,
    attributes: readonly AttributeSymbol[],
    single: ReadonlySet<string>,
    isPortable: (name: string) => boolean,
    describe: { prefix: string; subject: string; unsupportedCode: string; unsupportedMessage: (name: string) => string }
  ): ReadonlySet<AttributeSymbol> {
    const cached = refusedByOwner.get(owner);
    if (cached !== undefined) return cached;
    const refused = new Set<AttributeSymbol>();
    const seen = new Set<string>();
    for (const attribute of attributes) {
      if (single.has(attribute.name)) {
        if (!seen.has(attribute.name)) {
          seen.add(attribute.name);
          continue;
        }
        refused.add(attribute);
        diagnostics.push({
          code: "PSL_DUPLICATE_ATTRIBUTE",
          message: `\`${describe.prefix}${attribute.name}\` declared more than once on ${describe.subject}.`,
          sourceId,
          span: attribute.span,
        });
      } else if (!isPortable(attribute.name)) {
        refused.add(attribute);
        diagnostics.push({
          code: describe.unsupportedCode,
          message: describe.unsupportedMessage(attribute.name),
          sourceId,
          span: attribute.span,
        });
      }
    }
    refusedByOwner.set(owner, refused);
    return refused;
  }

  function refusedModelAttributes(model: ModelSymbol): ReadonlySet<AttributeSymbol> {
    return refuseAttributes(model, model.attributes, SINGLE_MODEL_ATTRIBUTES, isPortableModelAttribute, {
      prefix: "@@",
      subject: `model "${model.name}"`,
      unsupportedCode: "PSL_UNSUPPORTED_MODEL_ATTRIBUTE",
      unsupportedMessage: (name) => `Model "${model.name}" uses unsupported attribute "@@${name}".`,
    });
  }

  const modelNames = new Set(
    Object.values(table.namespaces).flatMap((namespace) => Object.values(namespace.models).map((model) => model.name))
  );

  /** An onUpdate generator may only target a field outside the primary key. */
  function canUpdateField(model: ModelSymbol, field: FieldSymbol): boolean {
    if (field.attributes.some((attribute) => attribute.name === "id")) return false;
    const id = model.attributes.find((attribute) => attribute.name === "id");
    if (id === undefined) return true;
    const result = interpretAttribute(id.node, idModelSpec, { ...base, selfModel: model });
    return result.ok && !result.value.fields.includes(field.name);
  }

  /**
   * Check attribute names, placement, and structural syntax before binding values.
   * Excluded fields run the same scan.
   */
  function refusedFieldAttributes(model: ModelSymbol, field: FieldSymbol): ReadonlySet<AttributeSymbol> {
    const cached = refusedByOwner.get(field);
    if (cached !== undefined) return cached;
    const label = `Field "${model.name}.${field.name}"`;
    const isRelationField = modelNames.has(field.typeName);
    const refused = new Set<AttributeSymbol>();
    const seen = new Set<string>();
    const refuse = (attribute: AttributeSymbol, code: string, message: string) => {
      refused.add(attribute);
      diagnostics.push({ code, message, sourceId, span: attribute.span });
    };
    for (const attribute of field.attributes) {
      const name = attribute.name;
      if (!hasCompleteDefaultArgs(attribute)) refused.add(attribute);
      if (name === "updatedAt") {
        const canUseGenerators =
          field.typeName === "DateTime" &&
          !field.list &&
          canUpdateField(model, field) &&
          !field.attributes.some((other) => other.name === "onCreate" || other.name === "onUpdate");
        refuse(
          attribute,
          "PSL_UNSUPPORTED_FIELD_ATTRIBUTE",
          `${label} uses unsupported attribute "@updatedAt".${canUseGenerators ? " Use @onCreate(now()) @onUpdate(now())." : ""}`
        );
      } else if (SINGLE_FIELD_ATTRIBUTES.has(name) && seen.has(name)) {
        refuse(
          attribute,
          "PSL_DUPLICATE_ATTRIBUTE",
          `\`@${name}\` declared more than once on field "${model.name}.${field.name}".`
        );
      } else if (!SINGLE_FIELD_ATTRIBUTES.has(name) && !isPortableFieldAttribute(name)) {
        refuse(attribute, "PSL_UNSUPPORTED_FIELD_ATTRIBUTE", `${label} uses unsupported attribute "@${name}".`);
      } else {
        seen.add(name);
        if (name === IDB_EXCLUDE_ATTR) {
          if (interpret(excludeFieldSpec, attribute, { ...base, selfModel: model, field }) === undefined) {
            refused.add(attribute);
          }
        } else if (name === "relation" && !isRelationField) {
          refuse(
            attribute,
            "IDB_INVALID_RELATION",
            `${label} has type "${field.typeName}", which is not a model, so it can't declare @relation.`
          );
        } else if (isRelationField && SCALAR_ONLY_FIELD_ATTRIBUTES.has(name)) {
          refuse(
            attribute,
            "PSL_UNSUPPORTED_FIELD_ATTRIBUTE",
            `${label} is a relation field and stores no value, so it can't take "@${name}". Put it on the foreign-key field instead.`
          );
        } else if ((name === "default" || name === "onCreate" || name === "onUpdate") && !attribute.node.argList()) {
          // Bind bare attributes here so exclusion cannot hide a missing argument.
          const ctx: FieldAttributeCtx = { ...base, selfModel: model, field };
          const value =
            name === "default"
              ? interpret(defaultFieldSpec, attribute, ctx)
              : interpret(typeGeneratorAttributeSpec(name, generatorSpecContext(model, field)), attribute, ctx);
          if (value === undefined) refused.add(attribute);
        }
      }
    }
    refusedByOwner.set(field, refused);
    return refused;
  }

  /** Binds one model's attributes. */
  function bindModel(model: ModelSymbol): BoundModelAttributes {
    const cached = boundModels.get(model);
    if (cached !== undefined) return cached;

    const ctx: ModelAttributeCtx = { ...base, selfModel: model };
    let failed = false;
    let map: BoundModelAttributes["map"];
    let id: BoundModelAttributes["id"];
    const indexes: BoundIndex[] = [];
    const refused = refusedModelAttributes(model);
    for (const field of Object.values(model.fields)) refusedFieldAttributes(model, field);
    if (refused.size > 0) failed = true;

    for (const attribute of model.attributes) {
      const span = attribute.span;
      if (refused.has(attribute)) continue;
      switch (attribute.name) {
        case "map": {
          const value = interpret(mapModelSpec, attribute, ctx);
          if (value === undefined) failed = true;
          else map ??= { value, span };
          break;
        }
        case "id": {
          const value = interpret(idModelSpec, attribute, ctx);
          if (value === undefined) failed = true;
          else id ??= { value, span };
          break;
        }
        case "index":
        case "unique": {
          const unique = attribute.name === "unique";
          const value = interpret(unique ? uniqueModelSpec : indexModelSpec, attribute, ctx);
          // `map` names the index when `name` is absent, as it did before the spec table.
          if (value === undefined) failed = true;
          else indexes.push({ unique, fields: value.fields, name: value.name ?? value.map, span });
          break;
        }
        case IDB_EXCLUDE_ATTR:
          if (interpret(excludeModelSpec, attribute, ctx) === undefined) failed = true;
          break;
        case IGNORE_ATTR:
          if (interpret(ignoreModelSpec, attribute, ctx) === undefined) failed = true;
          break;
      }
    }
    const bound = { map, id, indexes, failed };
    boundModels.set(model, bound);
    return bound;
  }

  const boundFields = new Map<FieldSymbol, BoundFieldAttributes>();
  const unreadableExcludedModels = new Set<ModelSymbol>();
  // Excluded models whose key check stops the full projection before their relations.
  const keyStoppedExcludedModels = new Set<ModelSymbol>();

  function hasCompleteDefaultArgs(attribute: ResolvedAttribute<FieldAttributeAst>): boolean {
    if (attribute.name !== "default" && attribute.name !== "onCreate" && attribute.name !== "onUpdate") return true;
    const args = attribute.node.argList();
    // A recovered expression can retain the attribute's closing parenthesis
    // even when a nested list, object, or function call is incomplete.
    if (!args || (args.rparen() && hasBalancedDelimiters(args.syntax))) return true;
    diagnostics.push({
      code: "PSL_INVALID_ATTRIBUTE_SYNTAX",
      message: `The @${attribute.name} argument list is incomplete.`,
      sourceId,
      span: attribute.span,
    });
    return false;
  }

  function hasBalancedDelimiters(node: SyntaxNode): boolean {
    const expected: ("RParen" | "RBracket" | "RBrace")[] = [];
    for (const token of node.tokens()) {
      if (token.kind === "LParen") expected.push("RParen");
      else if (token.kind === "LBracket") expected.push("RBracket");
      else if (token.kind === "LBrace") expected.push("RBrace");
      else if (
        (token.kind === "RParen" || token.kind === "RBracket" || token.kind === "RBrace") &&
        expected.pop() !== token.kind
      )
        return false;
    }
    return expected.length === 0;
  }

  function checksOmittedDefault(field: FieldSymbol): boolean {
    return !field.list && (field.typeName === "Float" || field.typeName === "Int" || field.typeName === "Decimal");
  }

  function checkOmittedFieldDefault(
    model: ModelSymbol,
    field: FieldSymbol,
    bound: BoundFieldAttributes["default"]
  ): void {
    if (bound === undefined || !checksOmittedDefault(field)) return;
    const label = `Field "${model.name}.${field.name}"`;
    const form = bound.value.form;
    let message: string | undefined;
    if (field.typeName === "Float" && form.kind === "number" && !Number.isFinite(form.value)) {
      message = `${label} has the default ${form.value}, which a contract can't store. Use a finite number.`;
    } else if (field.typeName === "Int" && form.kind === "number" && !isIntNumeralText(form.text)) {
      message = intDefaultMessage(label, form.text);
    } else if (field.typeName === "Decimal" && form.kind === "string") {
      message = `${label} has a quoted Decimal default. Write an unquoted decimal number, such as 12.50.`;
    }
    if (message !== undefined) {
      diagnostics.push({ code: "IDB_INVALID_DEFAULT_VALUE", message, sourceId, span: bound.span });
    }
  }

  /** Reads only the default of an excluded scalar, without binding its other attributes. */
  function checkExcludedFieldDefaults(model: ModelSymbol, field: FieldSymbol): void {
    if (!checksOmittedDefault(field)) return;
    // Attributes the shared scan refused, such as an incomplete argument list, are already reported.
    const refused = refusedFieldAttributes(model, field);
    // Binding keeps the first default it can read, so a later one is never stored.
    for (const attribute of field.attributes) {
      if (attribute.name !== "default" || refused.has(attribute)) continue;
      // A default the spec can't read is another projection's concern, so a failure is not reported here.
      const read = interpretAttribute(attribute.node, defaultFieldSpec, { ...base, selfModel: model, field });
      if (!read.ok) continue;
      checkOmittedFieldDefault(model, field, { value: read.value.value, span: attribute.span });
      return;
    }
  }

  /**
   * The full projection refuses an ignored field that a primary key, an index or
   * `@unique` references. An excluded model is never interpreted, so the same
   * scan runs here and both projections refuse the same schema. Attributes the
   * spec can't read are skipped silently, as for excluded defaults: a binding
   * failure is the other projection's concern.
   *
   * Returns `true` when the full projection would stop at the model's key, so the
   * caller checks nothing else. A conflicting key (`@id` on several fields, or with
   * `@@id`) fails there with its own error, so nothing is reported for it here.
   */
  function checkIgnoredFieldReferences(
    model: ModelSymbol,
    ignoredFields: readonly FieldSymbol[],
    refused: ReadonlySet<AttributeSymbol>
  ): boolean {
    // A relation field in a key or an index fails with its own error: it holds no value.
    const ignoredNames = new Set(
      ignoredFields.filter((field) => !modelNames.has(field.typeName)).map((field) => field.name)
    );
    const reportKey = (name: string, span: PslSpan): void => {
      diagnostics.push({
        code: "IDB_IGNORED_FIELD_REFERENCED",
        message: ignoredReferenceMessages.key(model.name, name),
        sourceId,
        span,
      });
    };
    // The key first, read as the interpreter reads it, then indexes.
    let modelKey: readonly string[] | undefined;
    for (const attribute of model.attributes) {
      if (attribute.name !== "id" || refused.has(attribute)) continue;
      const read = interpretAttribute(attribute.node, idModelSpec, { ...base, selfModel: model });
      if (!read.ok) return true;
      modelKey = read.value.fields;
    }
    // Fields that aren't `@ignore` stay unbound. Their `@id` counts when the
    // full projection would accept it: not refused, and its arguments read.
    const idFields = Object.values(model.fields).filter((field) => {
      if (ignoredNames.has(field.name)) return bindField(model, field).id !== undefined;
      const fieldRefused = refusedFieldAttributes(model, field);
      return field.attributes.some(
        (attribute) =>
          attribute.name === "id" &&
          !fieldRefused.has(attribute) &&
          interpretAttribute(attribute.node, idFieldSpec, { ...base, selfModel: model, field }).ok
      );
    });
    if (idFields.length > 1 || (idFields.length === 1 && modelKey !== undefined)) return true;
    const keyFields = idFields.length === 1 ? [idFields[0]!.name] : (modelKey ?? []);
    const ignoredKeyFields = keyFields.filter((name) => ignoredNames.has(name));
    for (const name of ignoredKeyFields) reportKey(name, model.fields[name]?.span ?? model.span);
    if (ignoredKeyFields.length > 0) return true;
    for (const attribute of model.attributes) {
      const spec =
        attribute.name === "index" ? indexModelSpec : attribute.name === "unique" ? uniqueModelSpec : undefined;
      if (spec === undefined || refused.has(attribute)) continue;
      const read = interpretAttribute(attribute.node, spec, { ...base, selfModel: model });
      if (!read.ok) continue;
      for (const name of read.value.fields) {
        if (!ignoredNames.has(name)) continue;
        diagnostics.push({
          code: "IDB_IGNORED_FIELD_REFERENCED",
          message: ignoredReferenceMessages.index(model.name, name),
          sourceId,
          span: attribute.span,
        });
      }
    }
    for (const field of ignoredFields) {
      if (modelNames.has(field.typeName)) continue;
      const bound = bindField(model, field);
      if (bound.unique !== undefined) {
        diagnostics.push({
          code: "IDB_IGNORED_FIELD_REFERENCED",
          message: ignoredReferenceMessages.unique(model.name, field.name),
          sourceId,
          span: bound.unique,
        });
      }
    }
    return false;
  }

  /**
   * What `@onCreate` and `@onUpdate` are checked against. The binder this file
   * creates doesn't resolve field types, so the field's contributed type is read
   * from the scalar it names; an enum or a model has none, and no generator
   * function applies to it.
   */
  function generatorSpecContext(model: ModelSymbol, field: FieldSymbol): TypeAttributeSpecContext {
    const descriptor = Object.hasOwn(idbScalarTypes, field.typeName)
      ? idbScalarTypes[field.typeName as keyof typeof idbScalarTypes]
      : undefined;
    return {
      symbols: table,
      defaultFunctionRegistry: new Map(),
      generatorFunctions: idbGeneratorFunctionRegistry,
      dataTypes: idbDataTypeSupport,
      subject: { kind: "field", name: `${model.name}.${field.name}` },
      list: field.list,
      typeName: field.typeName,
      typeResolution: undefined,
      contributedType:
        descriptor === undefined
          ? undefined
          : {
              symbol: { kind: "contributedType", name: field.typeName, path: [field.typeName], descriptor },
              call: undefined,
            },
    };
  }

  /** Binds one field's attributes. The owning model is part of the context upstream's specs receive. */
  function bindField(model: ModelSymbol, field: FieldSymbol): BoundFieldAttributes {
    const cached = boundFields.get(field);
    if (cached !== undefined) return cached;

    const ctx: FieldAttributeCtx = { ...base, selfModel: model, field };
    let failed = false;
    let id: PslSpan | undefined;
    let unique: PslSpan | undefined;
    let defaultValue: BoundFieldAttributes["default"];
    const generators: { onCreate?: BoundAttribute<BoundGeneratorCall>; onUpdate?: BoundAttribute<BoundGeneratorCall> } =
      {};
    let relation: BoundFieldAttributes["relation"];
    const refused = refusedFieldAttributes(model, field);
    if (refused.size > 0) failed = true;

    for (const attribute of field.attributes) {
      const span = attribute.span;
      if (refused.has(attribute)) continue;
      switch (attribute.name) {
        case "id":
          if (interpret(idFieldSpec, attribute, ctx) === undefined) failed = true;
          else id ??= span;
          break;
        case "unique":
          if (interpret(uniqueFieldSpec, attribute, ctx) === undefined) failed = true;
          else unique ??= span;
          break;
        case "default": {
          const value = interpret(defaultFieldSpec, attribute, ctx);
          if (value === undefined) failed = true;
          else defaultValue ??= { value: value.value, span };
          break;
        }
        case "onCreate":
        case "onUpdate": {
          const phase: GeneratorPhase = attribute.name;
          const value = interpret(
            typeGeneratorAttributeSpec(phase, generatorSpecContext(model, field)),
            attribute,
            ctx
          );
          if (value === undefined) failed = true;
          else generators[phase] = { value: { ...value.value, text: attribute.args[0]?.value.trim() ?? "" }, span };
          break;
        }
        case "relation": {
          const value = interpret(relationFieldSpec, attribute, ctx);
          if (value === undefined) failed = true;
          else relation ??= { value, span };
          break;
        }
        case IGNORE_ATTR:
          if (interpret(ignoreFieldSpec, attribute, ctx) === undefined) failed = true;
          break;
      }
    }
    const bound = {
      id,
      unique,
      default: defaultValue,
      onCreate: generators.onCreate,
      onUpdate: generators.onUpdate,
      relation,
      failed,
    };
    boundFields.set(field, bound);
    return bound;
  }

  function isFieldIgnored(field: FieldSymbol): boolean {
    return field.attributes.some((attribute) => attribute.name === IGNORE_ATTR);
  }

  function isModelIgnored(model: ModelSymbol): boolean {
    return model.attributes.some((attribute) => attribute.name === IGNORE_ATTR);
  }

  function excludedField(model: ModelSymbol, field: FieldSymbol): ReturnType<IdbAttributeBinder["excludedField"]> {
    refusedFieldAttributes(model, field);
    checkExcludedFieldDefaults(model, field);
    return {
      id: field.attributes.find(({ name }) => name === "id")?.span,
      unique: field.attributes.find(({ name }) => name === "unique")?.span,
    };
  }

  return {
    model: bindModel,
    field: bindField,
    excludedField,
    checkOmittedFieldDefault,
    isModelExcluded: (model) => {
      // An excluded model's attributes go unread, but the schema still fails on the ones IDB refuses.
      const refused = refusedModelAttributes(model);
      for (const field of Object.values(model.fields)) refusedFieldAttributes(model, field);
      const markers = model.attributes.filter(({ name }) => name === IDB_EXCLUDE_ATTR);
      if (markers.length === 0) return false;
      // The single-use scan reports repeats. Bind the first marker even when the model is excluded.
      // `@@ignore` is read too, because the full projection reports a malformed one. The other model
      // attributes are read silently, only to learn whether the full projection would stop at the model.
      let readable = refused.size === 0;
      const ctx: ModelAttributeCtx = { ...base, selfModel: model };
      for (const attribute of model.attributes) {
        if (refused.has(attribute)) continue;
        const spec =
          attribute.name === IDB_EXCLUDE_ATTR
            ? excludeModelSpec
            : attribute.name === IGNORE_ATTR
              ? ignoreModelSpec
              : undefined;
        if (spec !== undefined) {
          if (interpret(spec, attribute, ctx) === undefined) readable = false;
          continue;
        }
        const node = attribute.node;
        const reads =
          attribute.name === "map"
            ? interpretAttribute(node, mapModelSpec, ctx).ok
            : attribute.name === "id"
              ? interpretAttribute(node, idModelSpec, ctx).ok
              : attribute.name === "index"
                ? interpretAttribute(node, indexModelSpec, ctx).ok
                : attribute.name === "unique"
                  ? interpretAttribute(node, uniqueModelSpec, ctx).ok
                  : true;
        if (!reads) readable = false;
      }
      if (!readable) unreadableExcludedModels.add(model);
      // The full projection stops at a model whose attributes failed, so it never checks that model's fields.
      if (!readable) return true;
      const ignoredFields = Object.values(model.fields).filter(isFieldIgnored);
      // Runs even without `@ignore` fields: a conflicting key stops the full projection before the relations.
      if (checkIgnoredFieldReferences(model, ignoredFields, refused)) {
        keyStoppedExcludedModels.add(model);
        return true;
      }
      for (const field of Object.values(model.fields)) {
        // An ignored scalar leaves the contract in every projection, so it is bound as the full projection binds it.
        if (isFieldIgnored(field)) checkOmittedFieldDefault(model, field, bindField(model, field).default);
        else checkExcludedFieldDefaults(model, field);
      }
      return true;
    },
    isExcludedModelReadable: (model) => !unreadableExcludedModels.has(model),
    readExcludedRelation: (model, field) => {
      const keyStopped = keyStoppedExcludedModels.has(model);
      if (isFieldIgnored(field)) {
        const bound = bindField(model, field);
        const relation = bound.relation?.value;
        return relation === undefined ? undefined : { relation, joinsChecked: !keyStopped && !bound.failed };
      }
      const attribute = field.attributes.find(({ name }) => name === "relation");
      if (attribute === undefined) return undefined;
      const read = interpretAttribute(attribute.node, relationFieldSpec, { ...base, selfModel: model, field });
      if (!read.ok) return undefined;
      return { relation: read.value, joinsChecked: !keyStopped && refusedFieldAttributes(model, field).size === 0 };
    },
    isFieldExcluded: (field) => field.attributes.some((attribute) => attribute.name === IDB_EXCLUDE_ATTR),
    isFieldIgnored,
    isModelIgnored,
  };
}
