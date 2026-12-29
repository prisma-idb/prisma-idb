import { INT32_RANGE, isIntegerIn } from "@prisma/orm-framework/components/codec";
import { keyPathFields } from "@prisma-idb/target-idb/pack";
import { isDecimalString } from "@prisma-idb/target-idb/runtime";
import type { IdbKeyPath } from "@prisma-idb/target-idb/pack";
import { foreignKeyIndexes } from "./foreign-key-indexes";
import type {
  IdbContractDefinition,
  IdbDefinitionPath,
  IdbFieldNode,
  IdbModelNode,
  IdbRelationNode,
} from "./contract-definition";

/** A surface-independent problem anchored to a named definition coordinate. */
export interface IdbDiagnostic {
  readonly code: `IDB_${string}`;
  readonly message: string;
  readonly at: IdbDefinitionPath;
}

/** Scalar names are reserved for built-in codecs on both authoring surfaces. */
const SCALAR_NAMES = new Set(["String", "Int", "Float", "Boolean", "DateTime", "BigInt", "Decimal", "Json", "Bytes"]);

/** A key path must name at least one distinct, non-empty field. Shared with raw contract validation. */
export function isWellFormedKeyPath(keyPath: unknown): keyPath is IdbKeyPath {
  if (typeof keyPath === "string") return keyPath !== "";
  if (!Array.isArray(keyPath) || keyPath.length === 0) return false;
  return (
    keyPath.every((field) => typeof field === "string" && field !== "") && new Set(keyPath).size === keyPath.length
  );
}

/** IDB's valid-key algorithm excludes booleans, bigints, and arbitrary JSON values. */
export function isValidIdbKeyCodec(codecId: string): boolean {
  return !["idb/bool@1", "idb/bigint@1", "idb/json@1"].includes(codecId);
}

/** Why an `Int` default was refused. */
export function intDefaultMessage(label: string, written: string): string {
  return `${label} default ${written} is not an Int. Write a whole number from ${INT32_RANGE.min} to ${INT32_RANGE.max}.`;
}

/** Why a `Decimal` default was refused. A string default is quoted, so `"abc"` reads as text. */
export function decimalDefaultMessage(label: string, value: string | number | boolean): string {
  const written = typeof value === "string" ? JSON.stringify(value) : String(value);
  return `${label} default ${written} is not a Decimal. Write finite decimal text, such as "12.50".`;
}

/**
 * Whether PSL numeral text names an `Int`: whole-number digits in the int32
 * range. It reads the digits as written, so `2147483647.00000001` is refused
 * instead of rounding to a valid `Int` first.
 */
export function isIntNumeralText(text: string): boolean {
  if (!/^[+-]?\d+$/.test(text)) return false;
  const value = BigInt(text);
  return value >= BigInt(INT32_RANGE.min) && value <= BigInt(INT32_RANGE.max);
}

/** Literal defaults must match the field's stored scalar type. */
export function literalValueMatchesCodec(value: string | number | boolean, codecId: string): boolean {
  switch (codecId) {
    case "idb/string@1":
      return typeof value === "string";
    case "idb/int32@1":
      // An Int default is written as the field's value, so it must pass the int32 check every write applies.
      return isIntegerIn(value, INT32_RANGE);
    case "idb/double@1":
      return typeof value === "number";
    case "idb/decimal@1":
      // A string keeps every digit; a number is exact only up to double precision.
      return typeof value === "string" ? isDecimalString(value) : typeof value === "number" && Number.isFinite(value);
    case "idb/bool@1":
      return typeof value === "boolean";
    default:
      return false;
  }
}

/** A local collector avoids threading mutable diagnostic arrays through each rule. */
type Report = (code: IdbDiagnostic["code"], message: string, at: IdbDefinitionPath) => void;

/** Validate every enum, including enums that a client projection will later discard. */
function validateEnums(definition: IdbContractDefinition, report: Report): void {
  for (const node of definition.enums) {
    const at = ["enums", node.name];
    if (SCALAR_NAMES.has(node.name)) {
      report(
        "IDB_ENUM_SCALAR_NAME_CONFLICT",
        `Enum "${node.name}" conflicts with the built-in scalar type of the same name.`,
        at
      );
    }
    if (node.members.length === 0) {
      report("IDB_ENUM_EMPTY", `Enum "${node.name}" must declare at least one member.`, at);
    }
    const seen = new Set<string>();
    for (const member of node.members) {
      if (seen.has(member.value)) {
        report(
          "IDB_ENUM_DUPLICATE_VALUE",
          `Enum "${node.name}" repeats stored value "${member.value}". Enum values must be unique.`,
          [...at, "members", member.name]
        );
      }
      seen.add(member.value);
    }
  }
}

/** Validate scalar/list shapes, literal defaults, and resolved execution generators. */
function validateField(
  model: IdbModelNode,
  field: IdbFieldNode,
  definition: IdbContractDefinition,
  report: Report
): void {
  const at = ["models", model.modelName, "fields", field.name];
  const label = `Field "${model.modelName}.${field.name}"`;
  if (field.unsupportedType !== undefined) {
    report(
      "IDB_UNSUPPORTED_FIELD_TYPE",
      `${label} has unsupported type "${field.unsupportedType}". Supported types: ${[...SCALAR_NAMES].join(", ")}.`,
      at
    );
    return;
  }
  if (field.list && field.nullable) {
    report("IDB_OPTIONAL_LIST", `${label}: A list field cannot be optional.`, at);
  }
  validateLiteralDefault(model, field, definition, report);
  validateExecutionDefault(model, field, definition, report);
}

/** Validate defaults against enum membership and stored scalar types. */
function validateLiteralDefault(
  model: IdbModelNode,
  field: IdbFieldNode,
  definition: IdbContractDefinition,
  report: Report
): void {
  const at = ["models", model.modelName, "fields", field.name];
  const label = `Field "${model.modelName}.${field.name}"`;
  const literal = field.literalDefault;
  // A contract stores a Float default as JSON, which has no number for NaN or an infinity.
  if (field.codecId === "idb/double@1" && !field.list && typeof literal === "number" && !Number.isFinite(literal)) {
    report(
      "IDB_INVALID_DEFAULT_VALUE",
      `${label} has the default ${literal}, which a contract can't store. Use a finite number.`,
      [...at, "literalDefault"]
    );
    return;
  }
  if (field.literalDefault !== undefined) {
    const defaultAt = [...at, "literalDefault"];
    if (field.list) {
      report(
        "IDB_LIST_DEFAULT_UNSUPPORTED",
        `${label} is a list, and fieldDefaults holds only scalar values. Declare the list's default in defaults instead.`,
        defaultAt
      );
    } else if (field.enumName !== undefined) {
      if (
        !definition.enums
          .find((node) => node.name === field.enumName)
          ?.members.some((member) => member.value === field.literalDefault)
      ) {
        report(
          "IDB_INVALID_ENUM_DEFAULT",
          `${label} default is not a declared value of enum "${field.enumName}".`,
          defaultAt
        );
      }
    } else if (field.codecId === "idb/int32@1" && typeof field.literalDefault === "number") {
      if (!literalValueMatchesCodec(field.literalDefault, field.codecId)) {
        report("IDB_INVALID_DEFAULT_VALUE", intDefaultMessage(label, String(field.literalDefault)), defaultAt);
      }
    } else if (field.codecId === "idb/decimal@1") {
      if (!literalValueMatchesCodec(field.literalDefault, field.codecId)) {
        report("IDB_INVALID_DEFAULT_VALUE", decimalDefaultMessage(label, field.literalDefault), defaultAt);
      }
    } else if (!literalValueMatchesCodec(field.literalDefault, field.codecId)) {
      report(
        "IDB_INVALID_DEFAULT_VALUE",
        `${label} has codec "${field.codecId}" but its default is a ${typeof field.literalDefault} literal. The literal default's JS type must match the field's declared type.`,
        defaultAt
      );
    }
  }
}

/**
 * Describes a default value for an error message. Defaults come from untyped
 * callers too, so this never serializes the value: `JSON.stringify` prints
 * `NaN` and the infinities as `null`, and throws on a bigint or a cycle.
 */
function describeDefaultValue(value: unknown): string {
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "number":
    case "boolean":
      return String(value);
    case "bigint":
      return `${value}n`;
    case "undefined":
      return "undefined";
    case "object":
      return value === null ? "null" : Array.isArray(value) ? "an array" : "an object";
    default:
      return `a ${typeof value}`;
  }
}

/**
 * Checks a list's create default: an array whose elements each pass the rule a
 * scalar default of the element type passes, so `@default(["a", "b"])` on a
 * `String[]` is accepted and `@default([1])` on it is not.
 */
function validateListDefault(
  field: IdbFieldNode,
  definition: IdbContractDefinition,
  label: string,
  value: unknown,
  report: Report,
  at: IdbDefinitionPath
): void {
  if (!Array.isArray(value)) {
    report("IDB_INVALID_DEFAULT_VALUE", `${label} is a list, so its default must be a list.`, at);
    return;
  }
  const members =
    field.enumName === undefined
      ? undefined
      : definition.enums.find((node) => node.name === field.enumName)?.members.map((member) => member.value);
  for (const [index, element] of value.entries()) {
    if (members !== undefined) {
      if (!members.includes(element as string)) {
        report(
          "IDB_INVALID_ENUM_DEFAULT",
          `${label} default element ${index} is not a declared value of enum "${field.enumName}".`,
          at
        );
        return;
      }
    } else if (
      (typeof element !== "string" && typeof element !== "number" && typeof element !== "boolean") ||
      // JSON has no NaN or Infinity, so the emitted contract would store null instead.
      (typeof element === "number" && !Number.isFinite(element)) ||
      !literalValueMatchesCodec(element, field.codecId)
    ) {
      report(
        "IDB_INVALID_DEFAULT_VALUE",
        `${label} has codec "${field.codecId}", and its default element ${index} (${describeDefaultValue(element)}) is not a value of that type.`,
        at
      );
      return;
    }
  }
}

/** Validate generated defaults without depending on either surface's syntax. */
function validateExecutionDefault(
  model: IdbModelNode,
  field: IdbFieldNode,
  definition: IdbContractDefinition,
  report: Report
): void {
  const at = ["models", model.modelName, "fields", field.name];
  const label = `Field "${model.modelName}.${field.name}"`;
  const execution = field.executionDefault;
  if (!execution) return;
  if (field.list && field.literalDefault === undefined && execution.onCreate?.id === "literal") {
    validateListDefault(field, definition, label, execution.onCreate.params?.["value"], report, [
      ...at,
      "literalDefault",
    ]);
  }
  if (!field.list && execution.onCreate?.id === "literal" && Array.isArray(execution.onCreate.params?.["value"])) {
    report("IDB_INVALID_DEFAULT_VALUE", `${label}: A scalar field cannot have a list default.`, [
      ...at,
      "literalDefault",
    ]);
  }

  // A primary key never changes, so no generator may rewrite one on update.
  if (execution.onUpdate !== undefined && keyPathFields(model.key).includes(field.name)) {
    report(
      "IDB_ON_UPDATE_ON_KEY_FIELD",
      `${label} is part of the model's primary key and cannot generate a value on update. Primary keys never change.`,
      at
    );
  }
  // Generator functions and tagged literals are checked against the field's codec
  // when they are read. `now()` in PSL `@default(now())` and the TypeScript `now()`
  // helper fills a field without a generator function, so it is checked here.
  if (
    execution.onCreate?.id === "timestampNow" &&
    (field.codecId !== "idb/date@1" || field.enumName !== undefined || field.list)
  ) {
    report("IDB_INVALID_DEFAULT_VALUE", `${label} uses now(), which requires a DateTime field.`, [
      ...at,
      "executionDefault",
      "onCreate",
    ]);
  }
}

/** Each model needs its own store: the contract keys stores and roots by store name, so a second model would replace the first. */
function validateStoreNames(definition: IdbContractDefinition, report: Report): void {
  const owners = new Map<string, string>();
  for (const model of definition.models) {
    const owner = owners.get(model.storeName);
    if (owner === undefined) {
      owners.set(model.storeName, model.modelName);
      continue;
    }
    report(
      "IDB_DUPLICATE_STORE_NAME",
      `Models "${owner}" and "${model.modelName}" both use store "${model.storeName}". Give one of them another store name.`,
      ["models", model.modelName, "storeName"]
    );
  }
}

/** Validate the primary key against the fields that survive projection. */
function validateKeys(model: IdbModelNode, report: Report): void {
  const at = ["models", model.modelName];
  const fields = new Map(model.fields.map((field) => [field.name, field]));
  const excluded = new Set(model.exclusions?.fields);
  const keys = keyPathFields(model.key);
  if (keys.length === 0) {
    report(
      "IDB_MISSING_ID",
      `Model "${model.modelName}" has no @id field. Add @id to exactly one scalar field, or @@id([...]) for a compound key.`,
      [...at, "key"]
    );
  } else if (!isWellFormedKeyPath(model.key)) {
    report("IDB_INVALID_ID", `Model "${model.modelName}" key has an empty field name or repeats a field name.`, [
      ...at,
      "key",
    ]);
  }
  for (const name of keys) {
    const field = fields.get(name);
    if (excluded.has(name)) {
      report(
        "IDB_CANNOT_EXCLUDE_KEY_FIELD",
        `Model "${model.modelName}" excludes its own key field "${name}". The client contract needs a primary key for every included model.`,
        [...at, "key"]
      );
    } else if (!field) {
      report("IDB_INVALID_ID", `Model "${model.modelName}" key field "${name}" is not declared in "fields".`, [
        ...at,
        "key",
      ]);
    } else {
      if (field.list)
        report("IDB_LIST_ID", `Field "${model.modelName}.${name}" is a list and cannot be part of a primary key.`, [
          ...at,
          "fields",
          name,
        ]);
      if (field.nullable)
        report("IDB_NULLABLE_ID", `Field "${model.modelName}.${name}" is a key field and cannot be nullable.`, [
          ...at,
          "fields",
          name,
        ]);
      if (!isValidIdbKeyCodec(field.codecId))
        report(
          "IDB_INVALID_KEY_TYPE",
          `Model "${model.modelName}" @id field "${name}" has type "${field.codecId}", which IndexedDB cannot use as a key. Every write would throw (DataError extracting the primary key). Use String, Int, Float, DateTime, or Bytes instead.`,
          [...at, "fields", name]
        );
      else if (isDecimal(field))
        reportDecimalKey(`"${model.modelName}.${name}" in a primary key`, [...at, "fields", name], report);
    }
  }
}

/** Whether a field stores a `Decimal`. */
function isDecimal(field: IdbFieldNode | undefined): boolean {
  return field?.codecId === "idb/decimal@1";
}

/**
 * Refuse a `Decimal` field where two rows are matched by key. IndexedDB compares the stored text, so
 * `"1.0"` and `"1.00"` would be two keys for one number.
 */
function reportDecimalKey(use: string, at: IdbDefinitionPath, report: Report): void {
  report(
    "IDB_DECIMAL_KEY",
    `Can't use Decimal field ${use}. IndexedDB compares the stored text, so "1.0" and "1.00" would be different keys for one number. Use a String or Int field instead.`,
    at
  );
}

/** Validate secondary indexes, including the IndexedDB multiEntry restriction. */
function validateIndexes(model: IdbModelNode, report: Report): void {
  const at = ["models", model.modelName];
  const fields = new Map(model.fields.map((field) => [field.name, field]));
  const excluded = new Set(model.exclusions?.fields);
  // The builder indexes foreign keys, so the validator checks those indexes too.
  const seen = new Set<string>();
  for (const index of [...model.indexes, ...foreignKeyIndexes(model)]) {
    const indexAt = [...at, "indexes", index.name];
    if (seen.has(index.name)) {
      report(
        "IDB_INVALID_INDEX",
        `Model "${model.modelName}" index name "${index.name}" is declared more than once. An index named for a foreign-key field must index that field alone.`,
        indexAt
      );
    }
    seen.add(index.name);
    const names = keyPathFields(index.keyPath);
    if (!isWellFormedKeyPath(index.keyPath)) {
      report(
        "IDB_INVALID_INDEX",
        `Model "${model.modelName}" index "${index.name}" keyPath is empty or repeats a field name.`,
        indexAt
      );
    }
    if (index.multiEntry && names.length > 1) {
      report(
        "IDB_INVALID_INDEX",
        `Model "${model.modelName}" index "${index.name}" combines multiEntry with a compound keyPath. IndexedDB rejects this combination.`,
        indexAt
      );
    }
    for (const name of names) {
      const field = fields.get(name);
      if (excluded.has(name))
        report(
          "IDB_INDEX_ON_EXCLUDED_FIELD",
          `Model "${model.modelName}" index "${index.name}" references excluded field "${name}". Remove the index or the exclusion.`,
          indexAt
        );
      else if (!field)
        report(
          "IDB_INVALID_INDEX",
          `Model "${model.modelName}" index "${index.name}" references field "${name}", which is not declared in "fields".`,
          indexAt
        );
      else if (field.list)
        report(
          "IDB_LIST_INDEX",
          `Model "${model.modelName}" index "${index.name}" references list field "${name}". Indexes on list fields are not supported.`,
          indexAt
        );
      else if (!index.multiEntry && !isValidIdbKeyCodec(field.codecId)) {
        report(
          "IDB_INVALID_INDEX_KEY_TYPE",
          `Model "${model.modelName}" index "${index.name}" is keyed on "${name}" (type "${field.codecId}"), which IndexedDB cannot use as an index key. Records are silently omitted from the index on write, and any query against it throws at runtime. Use String, Int, Float, DateTime, ${index.unique ? "" : "Decimal, "}or Bytes instead.`,
          [...at, "fields", name]
        );
      } else if (index.unique && isDecimal(field)) {
        reportDecimalKey(`"${model.modelName}.${name}" in unique index "${index.name}"`, indexAt, report);
      }
    }
  }
}

/** Validate requests for IndexedDB's storage-level key generator. */
function validateAutoIncrement(model: IdbModelNode, report: Report): void {
  const keys = keyPathFields(model.key);
  for (const name of model.autoIncrementFields ?? []) {
    const at = ["models", model.modelName, "fields", name, "literalDefault"];
    const label = `Field "${model.modelName}.${name}"`;
    if (!keys.includes(name)) {
      report(
        "IDB_AUTOINCREMENT_NOT_ON_KEY_FIELD",
        `${label} requests autoincrement but is not the model's primary key. IndexedDB only generates primary keys.`,
        at
      );
    } else if (keys.length > 1) {
      report(
        "IDB_AUTOINCREMENT_ON_COMPOUND_KEY",
        `${label} requests autoincrement on a compound primary key. IndexedDB requires a single-field key for autoincrement.`,
        at
      );
    } else if (model.fields.find((field) => field.name === name)?.codecId !== "idb/int32@1") {
      report(
        "IDB_AUTOINCREMENT_NOT_INT",
        `${label} requests autoincrement but is not Int. IndexedDB key generators only produce numbers.`,
        at
      );
    }
  }
}

/** Compare reciprocal join coordinates in the same way as runtime referential-action enforcement. */
function sameFields(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((name, index) => name === b[index]);
}

/** Validate excluded source fields before checking relations that depend on them. */
function validateExcludedFields(model: IdbModelNode, report: Report): void {
  const at = ["models", model.modelName];
  for (const name of model.exclusions?.fields ?? []) {
    if (model.exclusions?.relationFields.includes(name)) {
      report(
        "IDB_EXCLUDE_ON_RELATION_FIELD_UNSUPPORTED",
        `Field "${model.modelName}.${name}" is a relation field and cannot be marked @idb.exclude directly. Exclude the target model with @@idb.exclude to drop the relation, or exclude a plain scalar field.`,
        [...at, "fields", name]
      );
    } else if (!model.exclusions?.declaredFields.includes(name)) {
      report("IDB_UNKNOWN_EXCLUDED_FIELD", `Model "${model.modelName}" excludes unknown field "${name}".`, [
        ...at,
        "fields",
        name,
      ]);
    }
  }
}

/** An excluded owning relation cannot supply the join for a backrelation. */
function relationHasExclusion(
  model: IdbModelNode,
  relation: IdbRelationNode,
  definition: IdbContractDefinition
): boolean {
  const target = definition.models.find((node) => node.modelName === relation.to);
  return (
    model.exclusions?.fields.includes(relation.name) === true ||
    relation.localFields.some((name) => model.exclusions?.fields.includes(name)) ||
    relation.targetFields.some((name) => target?.exclusions?.fields.includes(name))
  );
}

/** Find a backrelation's declared owning side by its join coordinates. */
function excludedInverse(model: IdbModelNode, relation: IdbRelationNode, definition: IdbContractDefinition): boolean {
  if (relation.cardinality === "N:1") return false;
  const target = definition.models.find((node) => node.modelName === relation.to);
  return (
    target?.relations.some(
      (inverse) =>
        inverse.cardinality !== "1:N" &&
        inverse.to === model.modelName &&
        sameFields(inverse.localFields, relation.targetFields) &&
        sameFields(inverse.targetFields, relation.localFields) &&
        relationHasExclusion(target, inverse, definition)
    ) === true
  );
}

/**
 * A `"1:1"` or `"1:N"` relation is the referenced side. The foreign key it pairs with
 * must be a `"N:1"` relation on the other model that points back over the same fields.
 * Without it nothing holds or checks the foreign key, so the relation is refused.
 */
function unpairedBackrelation(
  model: IdbModelNode,
  relation: IdbRelationNode,
  definition: IdbContractDefinition
): boolean {
  if (relation.cardinality === "N:1" || relation.unresolvedBackrelation) return false;
  const target = definition.models.find((node) => node.modelName === relation.to);
  // A malformed join, or one naming an undeclared field, is reported by the relation checks.
  if (
    !target ||
    relation.localFields.length === 0 ||
    relation.localFields.length !== relation.targetFields.length ||
    relation.localFields.some((name) => !model.fields.some((field) => field.name === name)) ||
    relation.targetFields.some((name) => !target.fields.some((field) => field.name === name))
  ) {
    return false;
  }
  return !target.relations.some(
    (inverse) =>
      inverse.cardinality === "N:1" &&
      inverse.to === model.modelName &&
      sameFieldPairs(inverse.localFields, inverse.targetFields, relation.targetFields, relation.localFields)
  );
}

/** Whether two tuples contain the same distinct fields, regardless of their order. */
function sameFieldSet(a: readonly string[], b: readonly string[]): boolean {
  const fields = new Set(a);
  return (
    a.length === b.length &&
    fields.size === a.length &&
    new Set(b).size === b.length &&
    b.every((field) => fields.has(field))
  );
}

/** Whether a relation's `(local, target)` field pairs match an inverse's reversed pairs in any order. */
function sameFieldPairs(
  aLocal: readonly string[],
  aTarget: readonly string[],
  bLocal: readonly string[],
  bTarget: readonly string[]
): boolean {
  if (aLocal.length !== bLocal.length || aLocal.length !== aTarget.length || bLocal.length !== bTarget.length) {
    return false;
  }
  const pairKey = (local: string, target: string) => JSON.stringify([local, target]);
  const counts = new Map<string, number>();
  for (let i = 0; i < aLocal.length; i++) {
    const key = pairKey(aLocal[i]!, aTarget[i]!);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (let i = 0; i < bLocal.length; i++) {
    const key = pairKey(bLocal[i]!, bTarget[i]!);
    const count = counts.get(key);
    if (!count) return false;
    counts.set(key, count - 1);
  }
  return true;
}

/**
 * The parent fields a relation's foreign key points at. Only an `N:1` relation holds a
 * foreign key, so it references the related model. A `1:N` relation, and a `1:1` relation,
 * which is the referenced side of a one-to-one, reference their own fields.
 */
function referencedFields(
  model: IdbModelNode,
  relation: IdbRelationNode,
  target: IdbModelNode
): { readonly model: IdbModelNode; readonly fields: readonly string[] } {
  if (relation.cardinality === "N:1") return { model: target, fields: relation.targetFields };
  return { model, fields: relation.localFields };
}

/**
 * Whether `fields` identify at most one row of `model`, as Postgres requires of the columns
 * a foreign key references. Only the primary key or a unique index on exactly these
 * fields qualifies, in any order. A `multiEntry` index is unique per array element, not per row.
 */
function isUniqueFieldSet(model: IdbModelNode, fields: readonly string[]): boolean {
  return (
    sameFieldSet(keyPathFields(model.key), fields) ||
    model.indexes.some(
      (index) => index.unique && !index.multiEntry && sameFieldSet(keyPathFields(index.keyPath), fields)
    )
  );
}

/**
 * Report a non-unique reference once, on the foreign-key side. A `1:1` or `1:N` relation has
 * that side, unless its join names a field the other model doesn't declare.
 */
function reportsReference(model: IdbModelNode, relation: IdbRelationNode, target: IdbModelNode): boolean {
  if (relation.cardinality === "N:1") return true;
  return !target.relations.some(
    (inverse) =>
      inverse.cardinality === "N:1" &&
      inverse.to === model.modelName &&
      sameFieldPairs(inverse.localFields, inverse.targetFields, relation.targetFields, relation.localFields)
  );
}

/** Report referential actions declared on a relation that does not hold the foreign key. */
export function validateRelationActionPlacement(
  modelName: string,
  relation: {
    readonly name: string;
    readonly to: string;
    readonly cardinality: "1:1" | "1:N" | "N:1";
    readonly onDelete?: string | undefined;
    readonly onUpdate?: string | undefined;
  },
  report: Report
): void {
  const relationAt = ["models", modelName, "fields", relation.name];
  for (const kind of ["onDelete", "onUpdate"] as const) {
    if (relation[kind] === undefined || relation.cardinality === "N:1") continue;
    // A one-to-one's "N:1" can be on either model, so name it by role rather than by direction.
    const fix =
      relation.cardinality === "1:1"
        ? `Declare "${kind}" on the "N:1" relation that holds this one-to-one's foreign key instead.`
        : `Declare "${kind}" on the "N:1" relation from "${relation.to}" to "${modelName}" instead, and add that relation if it is missing.`;
    report(
      "IDB_RELATION_ACTION_NOT_ON_FOREIGN_KEY",
      `Relation "${modelName}.${relation.name}" declares "${kind}", but only a "N:1" relation, which holds the foreign key, can declare referential actions. ${fix}`,
      relationAt
    );
  }
}

/** The `nullable` flag of each of `model`'s `fields`, `undefined` for a field it doesn't declare. */
function fieldNullability(model: IdbModelNode | undefined, fields: readonly string[]): Array<boolean | undefined> {
  return fields.map((name) => model?.fields.find((field) => field.name === name)?.nullable);
}

/**
 * Check a relation's nullability, `SetNull` and `SetDefault` actions, and join against the
 * side that holds its foreign key, as upstream Prisma does:
 *
 * - An `N:1` relation holds the foreign key. It is optional exactly when one of its
 *   foreign-key fields is optional.
 * - `SetNull` writes `null` into every foreign-key field, so each must be optional.
 * - `SetDefault` writes each foreign-key field's literal default, so a required field needs one.
 * - A `1:1` relation is the referenced side of a one-to-one. It must be optional, because
 *   nothing in storage guarantees that a row points back, and the foreign key on the other
 *   model must be unique, or several rows could point at one parent.
 * - A `1:1` or `1:N` relation must name declared fields of the other model.
 */
function validateRelationForeignKey(
  model: IdbModelNode,
  relation: IdbRelationNode,
  target: IdbModelNode | undefined,
  at: IdbDefinitionPath,
  report: Report
): void {
  const label = `Relation "${model.modelName}.${relation.name}"`;
  if (relation.cardinality === "N:1") {
    const foreignKey = fieldNullability(model, relation.localFields);
    if (relation.nullable === false && foreignKey.some((nullable) => nullable === true)) {
      report(
        "IDB_INVALID_RELATION",
        `${label} is required, but a foreign-key field it joins on is optional. Make the relation optional, or make every foreign-key field required.`,
        at
      );
    }
    if (relation.nullable === true && foreignKey.length > 0 && foreignKey.every((nullable) => nullable === false)) {
      report(
        "IDB_INVALID_RELATION",
        `${label} is optional, but every foreign-key field is required. Make the relation required, or make a foreign-key field optional.`,
        at
      );
    }
    for (const kind of ["onDelete", "onUpdate"] as const) {
      if (relation[kind] !== "setNull" || !foreignKey.some((nullable) => nullable === false)) continue;
      report(
        "IDB_INVALID_RELATION",
        `${label} declares ${kind}: SetNull, but its foreign key has a required field, which can't be set to null. Make the foreign-key fields optional, or choose another action.`,
        at
      );
    }
    const withoutDefault = relation.localFields.filter((name) => {
      const field = model.fields.find((node) => node.name === name);
      return field?.nullable === false && field.literalDefault === undefined;
    });
    for (const kind of ["onDelete", "onUpdate"] as const) {
      if (relation[kind] !== "setDefault" || withoutDefault.length === 0) continue;
      const names = withoutDefault.map((name) => `"${name}"`).join(", ");
      report(
        "IDB_INVALID_RELATION",
        `${label} declares ${kind}: SetDefault, but its foreign key has a required field without a literal default to reset to (${names}). Add a literal default to each, or choose another action.`,
        at
      );
    }
    return;
  }
  if (relation.cardinality === "1:1" && relation.nullable === false) {
    report(
      "IDB_INVALID_RELATION",
      `${label} is required, but it is the side of a one-to-one without the foreign key, so nothing in storage guarantees that a "${relation.to}" row exists. Make the relation optional.`,
      at
    );
  }
  // A malformed join, or one that uses an excluded field, is reported by the relation checks.
  if (
    !target ||
    relation.targetFields.length === 0 ||
    relation.localFields.length !== relation.targetFields.length ||
    relation.targetFields.some((name) => target.exclusions?.fields.includes(name))
  ) {
    return;
  }
  const missing = relation.targetFields.filter((name) => !target.fields.some((field) => field.name === name));
  if (missing.length > 0) {
    report(
      "IDB_INVALID_RELATION",
      `${label} pairs with ${missing.length === 1 ? `field "${missing[0]}"` : `fields (${missing.join(", ")})`} on "${relation.to}", which ${missing.length === 1 ? "is" : "are"} not declared.`,
      at
    );
    return;
  }
  if (relation.cardinality === "1:1" && !isUniqueFieldSet(target, relation.targetFields)) {
    report(
      "IDB_INVALID_RELATION",
      `${label} is one-to-one, but the foreign key on "${relation.to}" (${relation.targetFields.map((name) => `"${name}"`).join(", ")}) isn't unique, so several "${relation.to}" rows could point at one "${model.modelName}". Add a unique index on the foreign-key fields, or make the relation a list.`,
      at
    );
  }
}

/** Validate relation field exclusions, referenced-field uniqueness and where referential actions are declared. */
function validateRelations(model: IdbModelNode, definition: IdbContractDefinition, report: Report): void {
  const at = ["models", model.modelName];
  for (const relation of model.relations) {
    const target = definition.models.find((node) => node.modelName === relation.to);
    const relationAt = [...at, "fields", relation.name];
    // Run before projection-related skips so client builds reject invalid action placement too.
    validateRelationActionPlacement(model.modelName, relation, report);
    if (
      relation.unresolvedBackrelation ||
      excludedInverse(model, relation, definition) ||
      unpairedBackrelation(model, relation, definition)
    ) {
      continue;
    }
    if (relation.localFields.some((name) => model.exclusions?.fields.includes(name))) {
      report(
        "IDB_CANNOT_EXCLUDE_RELATION_FIELD",
        `Relation "${model.modelName}.${relation.name}" uses a local field that cannot be excluded independently. Remove the exclusion or exclude the whole model.`,
        relationAt
      );
    }
    if (relation.targetFields.some((name) => target?.exclusions?.fields.includes(name))) {
      report(
        "IDB_CANNOT_EXCLUDE_RELATION_FIELD",
        `Relation "${model.modelName}.${relation.name}" references excluded field on "${relation.to}". Remove the exclusion or exclude the whole model.`,
        relationAt
      );
    }
    if (relation.localFields.length === 0 || relation.localFields.length !== relation.targetFields.length) {
      report(
        "IDB_INVALID_RELATION",
        `Relation "${model.modelName}.${relation.name}" must declare the same non-zero number of local and target fields.`,
        relationAt
      );
    } else if (target) {
      const reference = referencedFields(model, relation, target);
      const excludedFields = new Set(reference.model.exclusions?.fields);
      const hasExcludedReference = reference.fields.some((name) => excludedFields.has(name));
      const declaredFields = new Set(reference.model.fields.map((field) => field.name));
      const missingFields = reference.fields.filter((name) => !declaredFields.has(name) && !excludedFields.has(name));
      if (missingFields.length > 0) {
        if (reportsReference(model, relation, target)) {
          report(
            "IDB_INVALID_RELATION",
            `Relation "${model.modelName}.${relation.name}" references ${missingFields.length === 1 ? `field "${missingFields[0]}"` : `fields (${missingFields.join(", ")})`}, which ${missingFields.length === 1 ? "is" : "are"} not declared on "${reference.model.modelName}".`,
            relationAt
          );
        }
      } else if (
        !hasExcludedReference &&
        !isUniqueFieldSet(reference.model, reference.fields) &&
        reportsReference(model, relation, target)
      ) {
        report(
          "IDB_NON_UNIQUE_RELATION_REFERENCE",
          `Relation "${model.modelName}.${relation.name}" references fields (${reference.fields.join(", ")}) of "${reference.model.modelName}" that are not unique. Reference the primary key of "${reference.model.modelName}", or add a unique index on exactly those fields (@unique or @@unique([...]) in PSL, or unique: true on a TypeScript index).`,
          relationAt
        );
      }
    }
    validateRelationForeignKey(model, relation, target, relationAt, report);
    // The inverse of this relation joins on the same fields, so only the foreign-key side reports them.
    if (relation.cardinality === "N:1") {
      for (const [owner, names] of [
        [model, relation.localFields],
        [target, relation.targetFields],
      ] as const) {
        for (const name of names) {
          if (!isDecimal(owner?.fields.find((field) => field.name === name))) continue;
          reportDecimalKey(
            `"${owner!.modelName}.${name}" to join relation "${model.modelName}.${relation.name}"`,
            relationAt,
            report
          );
        }
      }
    }
  }
}

/** Preserve actionable backrelation errors when projection invalidates their owning relation. */
function validateBackrelations(model: IdbModelNode, definition: IdbContractDefinition, report: Report): void {
  for (const relation of model.relations) {
    const unpaired = unpairedBackrelation(model, relation, definition);
    if (!relation.unresolvedBackrelation && !excludedInverse(model, relation, definition) && !unpaired) continue;
    // Either model of a one-to-one can hold the foreign key; a list's foreign key is on the related model.
    const fix =
      relation.cardinality === "1:1"
        ? `Declare the foreign key on one side, with cardinality "N:1" in TypeScript or @relation(fields: [...], references: [...]) in PSL: on "${relation.to}", pointing to "${model.modelName}", or on "${model.modelName}" in place of this field.`
        : `Add @relation(fields: [...], references: [...]) to the FK field in "${relation.to}", or a relation with cardinality "N:1" in TypeScript.`;
    report(
      "IDB_UNRESOLVED_BACKRELATION",
      `Backrelation field "${model.modelName}.${relation.name}" (${relation.cardinality === "1:N" ? "list of " : ""}${relation.to}) has no matching foreign key in "${relation.to}" pointing to "${model.modelName}". ${fix}`,
      ["models", model.modelName, "fields", relation.name]
    );
  }
}

/**
 * Why `name` can't be a key in the emitted contract, if it can't. JavaScript
 * reads `__proto__` as an object's prototype rather than as a key, and
 * contract canonicalization drops every key named `_generated`, so a model,
 * field, relation, store, index or enum with either name would vanish from
 * the contract.
 */
function reservedNameReason(name: string): string | undefined {
  if (name === "__proto__") return "JavaScript reads it as an object's prototype rather than as a key";
  if (name === "_generated") return "contract emission drops every key with that name";
  return undefined;
}

/** The store the client always creates to hold the contract marker, so no model can use its name. */
const MARKER_STORE_NAME = "_prisma_next_marker";

/** Refuse names the emitted contract can't keep as keys, and the store name the client keeps for its marker. */
function validateReservedNames(definition: IdbContractDefinition, report: Report): void {
  const check = (label: string, name: string, at: IdbDefinitionPath) => {
    const reason = reservedNameReason(name);
    if (reason !== undefined)
      report("IDB_RESERVED_NAME", `${label} "${name}" can't be used: ${reason}. Rename it.`, at);
  };
  for (const node of definition.enums) {
    check("Enum name", node.name, ["enums", node.name]);
    for (const member of node.members) {
      check(`Enum "${node.name}" member name`, member.name, ["enums", node.name, "members", member.name]);
    }
  }
  for (const model of definition.models) {
    const at = ["models", model.modelName];
    check("Model name", model.modelName, at);
    check(`Model "${model.modelName}" store name`, model.storeName, [...at, "storeName"]);
    if (model.storeName === MARKER_STORE_NAME) {
      report(
        "IDB_RESERVED_NAME",
        `Model "${model.modelName}" store name "${model.storeName}" can't be used: the client keeps its contract marker in a store with that name. Rename it.`,
        [...at, "storeName"]
      );
    }
    // Client projection removes excluded scalar fields but keeps their declared names.
    const fieldNames = new Set(model.fields.map((field) => field.name));
    if (model.exclusions) {
      const excludedFields = new Set(model.exclusions.fields);
      for (const name of model.exclusions.relationFields) excludedFields.delete(name);
      for (const name of model.exclusions.declaredFields) {
        if (excludedFields.has(name)) fieldNames.add(name);
      }
    }
    for (const name of fieldNames) check(`Model "${model.modelName}" field name`, name, [...at, "fields", name]);
    for (const relation of model.relations) {
      check(`Model "${model.modelName}" relation name`, relation.name, [...at, "relations", relation.name]);
    }
    for (const index of model.indexes)
      check(`Model "${model.modelName}" index name`, index.name, [...at, "indexes", index.name]);
  }
}

/** Check shared IDB authoring rules without assembling a contract or stopping at the first error. */
export function validateIdbContractDefinition(definition: IdbContractDefinition): IdbDiagnostic[] {
  const diagnostics: IdbDiagnostic[] = [];
  const report: Report = (code, message, at) => diagnostics.push({ code, message, at });
  validateReservedNames(definition, report);
  validateEnums(definition, report);
  for (const model of definition.models) {
    validateKeys(model, report);
    validateIndexes(model, report);
    validateAutoIncrement(model, report);
    for (const field of model.fields) validateField(model, field, definition, report);
    validateExcludedFields(model, report);
    validateRelations(model, definition, report);
  }
  for (const model of definition.models) validateBackrelations(model, definition, report);
  validateStoreNames(definition, report);
  return diagnostics;
}
