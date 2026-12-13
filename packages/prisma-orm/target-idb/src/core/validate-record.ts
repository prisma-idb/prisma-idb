import type {
  ContractField,
  ContractFieldType,
  ContractValueObjectField,
  ContractWithDomain,
} from "@prisma/orm-framework/contract/types";
import { domainModelsAtDefaultNamespace, valueObjectAt } from "@prisma/orm-framework/contract/types";
import { type, type Type } from "arktype";
import { idbCodecLookup } from "./codecs";
import { isDecimalString } from "./decimal-compare";
import { isJsonCodec, isJsonCompatible } from "./json-value";
import { isValidIdbKey } from "./key-compare";

/** The validation verdict, with diagnostic messages when a record or key is rejected. */
export type ValidationResult = { readonly ok: true } | { readonly ok: false; readonly issues: readonly string[] };

/** Maps a codec id to its JavaScript application types, not SQL storage types or JSON wire types. */
export interface ValidationCodecLookup {
  targetTypesFor(codecId: string): readonly string[] | undefined;
}

/** Selects native codecs and the fields a create or update input may omit. */
export interface RecordValidationOptions {
  readonly codecLookup?: ValidationCodecLookup;
  /** Updates validate only supplied fields; supplied undefined is still invalid. */
  readonly partial?: boolean;
  /** Create inputs may omit fields filled by the server's defaults. */
  readonly optionalFields?: readonly string[];
}

/**
 * Float codecs, on the IDB client and on the SQL server. A Float holds ±Infinity, as upstream's
 * float codecs do, but not NaN: IndexedDB can't index NaN and JS NaN never equals itself, so
 * queries over it would disagree with the server.
 */
const FLOAT_CODEC_IDS: ReadonlySet<string> = new Set([
  "idb/double@1",
  "sql/float@1",
  "pg/float@1",
  "pg/float4@1",
  "pg/float8@1",
]);

const scalarTypes: Record<string, Type> = {
  string: type("string"),
  "string[]": type("string[]"),
  number: type("number").narrow(Number.isFinite),
  boolean: type("boolean"),
  bigint: type("bigint"),
  Date: type.instanceOf(Date).narrow((value) => !Number.isNaN(value.getTime())),
  Uint8Array: type.instanceOf(Uint8Array),
  unknown: type("unknown"),
};

// Contracts and lookup objects are immutable for the lifetime of a runtime.
const validators = new WeakMap<ContractWithDomain, WeakMap<ValidationCodecLookup, Map<string, Type>>>();

/** Builds a native validator and rejects unsupported types with their field's owner. */
function buildType(
  contract: ContractWithDomain,
  fieldType: ContractFieldType,
  lookup: ValidationCodecLookup,
  fieldLabel: string
): Type {
  if (fieldType.kind === "scalar") {
    const names = lookup.targetTypesFor(fieldType.codecId);
    const types = names?.map((name) => scalarTypes[name]);
    if (!types?.length || types.some((validator) => validator === undefined)) {
      throw new Error(`No validator for codec "${fieldType.codecId}"`);
    }
    let validator = types[0]!;
    for (const alternative of types.slice(1)) validator = validator.or(alternative!);
    if (FLOAT_CODEC_IDS.has(fieldType.codecId)) {
      validator = type("number").narrow((value) => !Number.isNaN(value));
    }
    if (fieldType.codecId === "idb/int32@1") {
      validator = type("-2147483648 <= number.integer <= 2147483647");
    }
    if (fieldType.codecId === "idb/decimal@1") {
      validator = type("string").narrow(isDecimalString);
    }
    return validator;
  }
  if (fieldType.kind === "valueObject") {
    const fields = valueObjectAt(contract.storage, fieldType)?.fields;
    if (!fields) throw new Error(`Unknown value object "${fieldType.entityName}"`);
    return buildShape(contract, fields, lookup, `Value object "${fieldType.entityName}"`);
  }
  throw new Error(`${fieldLabel} uses a union type, which prisma-idb does not support`);
}

/**
 * The values an enum allows. A model field names the domain enum; a value
 * object field, which lives in storage, names the storage value set.
 */
function valueSetValues(
  contract: ContractWithDomain,
  ref: NonNullable<(ContractField | ContractValueObjectField)["valueSet"]>
): readonly unknown[] | undefined {
  if (ref.plane === "domain" && ref.entityKind === "enum") {
    return contract.domain.namespaces[ref.namespaceId]?.enum?.[ref.entityName]?.members.map((m) => m.value);
  }
  if (ref.plane === "storage" && ref.entityKind === "valueSet") {
    const namespace = Object.hasOwn(contract.storage.namespaces, ref.namespaceId)
      ? contract.storage.namespaces[ref.namespaceId]
      : undefined;
    const valueSet: unknown = namespace?.entries?.["valueSet"]?.[ref.entityName];
    const values: unknown = valueSet && typeof valueSet === "object" ? Reflect.get(valueSet, "values") : undefined;
    return Array.isArray(values) ? values : undefined;
  }
  throw new Error(`Unsupported value set "${ref.entityName}"`);
}

/** Builds a field validator, including its container, enum and nullability constraints. */
function buildField(
  contract: ContractWithDomain,
  field: ContractField | ContractValueObjectField,
  lookup: ValidationCodecLookup,
  fieldLabel: string
): Type {
  let validator = buildType(contract, field.type, lookup, fieldLabel);
  const ref = field.valueSet;
  if (ref) {
    if (ref.spaceId !== undefined) throw new Error(`Unsupported value set "${ref.entityName}"`);
    const values = valueSetValues(contract, ref);
    if (!values?.length) throw new Error(`Unknown or empty enum "${ref.entityName}"`);
    validator = validator.narrow((value) => values.some((allowed) => Object.is(allowed, value)));
  }
  const jsonScalar = field.type.kind === "scalar" && isJsonCodec(field.type.codecId);
  // Nullable applies to the container. List elements are nullable only when the field says so.
  if (field.many) {
    const elementNullable = field.many.elementNullable;
    if (elementNullable) validator = validator.or("null");
    // A JSON codec's `unknown` type needs an explicit predicate: excluding a union
    // member cannot narrow unknown and would still accept null list elements.
    validator = validator.narrow((value) => value !== undefined && (elementNullable || value !== null)).array();
  }
  if (field.dict) validator = type({ "[string]": validator });
  if (jsonScalar) {
    // Inspect descriptors before the native shape's list or dictionary traversal reads any values.
    // JSON null is a scalar value, independent of database nullability.
    const nativeShape = field.nullable ? validator.or("null") : validator;
    return type("unknown").narrow(
      (value, context) =>
        (isJsonCompatible(value) && nativeShape.allows(value)) ||
        context.reject({ expected: "a JSON-compatible value", actual: "invalid JSON data" })
    );
  }
  return field.nullable ? validator.or("null") : validator.exclude("null | undefined");
}

/** Builds a strict shape for a model or value object. */
function buildShape(
  contract: ContractWithDomain,
  fields: Record<string, ContractField | ContractValueObjectField>,
  lookup: ValidationCodecLookup,
  owner: string,
  options: RecordValidationOptions = {}
): Type {
  const shape: Record<string, Type | "reject"> = { "+": "reject" };
  for (const [name, field] of Object.entries(fields)) {
    const optional = options.partial || options.optionalFields?.includes(name);
    shape[optional ? `${name}?` : name] = buildField(contract, field, lookup, `${owner} field "${name}"`);
  }
  const validator = type(shape);
  const fieldNames = Object.keys(fields);
  const hasPrototypeField = fieldNames.some((name) => Object.hasOwn(Object.prototype, name));
  // ArkType reads inherited properties. A predicate can validate a shallow own-property copy
  // without a morph deep-cloning native field values, such as a Date subclass.
  return type("object").narrow((record, context) => {
    const prototype: unknown = Object.getPrototypeOf(record);
    let input = record;
    if (prototype !== null && (prototype !== Object.prototype || hasPrototypeField)) {
      const ownFields = Object.assign(Object.create(null) as Record<string, unknown>, record);
      // Non-enumerable declared fields are still supplied and must be validated.
      for (const name of fieldNames) {
        if (!Object.hasOwn(ownFields, name) && Object.hasOwn(record, name)) {
          ownFields[name] = (record as Record<string, unknown>)[name];
        }
      }
      input = ownFields;
    }
    const result = validator(input);
    if (!(result instanceof type.errors)) return true;
    context.errors.merge(result);
    return false;
  });
}

/** Reuses validators and converts construction errors into fail-closed validation issues. */
function validate(
  contract: ContractWithDomain,
  cacheKey: string,
  input: unknown,
  options: RecordValidationOptions,
  build: (lookup: ValidationCodecLookup) => Type
): ValidationResult {
  const lookup = options.codecLookup ?? idbCodecLookup;
  let byLookup = validators.get(contract);
  if (!byLookup) validators.set(contract, (byLookup = new WeakMap()));
  let cached = byLookup.get(lookup);
  if (!cached) byLookup.set(lookup, (cached = new Map()));
  try {
    let validator = cached.get(cacheKey);
    if (!validator) {
      validator = build(lookup);
      cached.set(cacheKey, validator);
    }
    const result = validator(input);
    return result instanceof type.errors ? { ok: false, issues: [result.summary] } : { ok: true };
  } catch (error) {
    return { ok: false, issues: [error instanceof Error ? error.message : "Unable to validate record"] };
  }
}

/** Throws on unsupported contract validators before a runtime accepts records. */
export function assertRecordValidator(
  contract: ContractWithDomain,
  modelName: string,
  options: RecordValidationOptions = {}
): void {
  const model = domainModelsAtDefaultNamespace(contract.domain)[modelName];
  if (!model) throw new Error(`Unknown model "${modelName}"`);
  buildShape(contract, model.fields, options.codecLookup ?? idbCodecLookup, `Model "${modelName}"`, options);
}

/** Validates native records without stripping extra fields or mutating the input. */
export function validateRecord(
  contract: ContractWithDomain,
  modelName: string,
  record: unknown,
  options: RecordValidationOptions = {}
): ValidationResult {
  const cacheKey = JSON.stringify(["record", modelName, options.partial ?? false, options.optionalFields ?? []]);
  return validate(contract, cacheKey, record, options, (lookup) => {
    const model = domainModelsAtDefaultNamespace(contract.domain)[modelName];
    if (!model) throw new Error(`Unknown model "${modelName}"`);
    return buildShape(contract, model.fields, lookup, `Model "${modelName}"`, options);
  });
}

/** Validates a key-only record, including every member of a compound key. */
export function validateKeyFields(
  contract: ContractWithDomain,
  modelName: string,
  record: unknown,
  keyFields: readonly string[],
  options: Pick<RecordValidationOptions, "codecLookup"> = {}
): ValidationResult {
  return validate(contract, JSON.stringify(["key", modelName, keyFields]), record, options, (lookup) => {
    const model = domainModelsAtDefaultNamespace(contract.domain)[modelName];
    if (!model) throw new Error(`Unknown model "${modelName}"`);
    if (!keyFields.length) throw new Error("Key must contain at least one field");
    const fields = Object.fromEntries(
      keyFields.map((name) => {
        const field = model.fields[name];
        if (!field) throw new Error(`Unknown key field "${modelName}.${name}"`);
        return [name, { ...field, nullable: false }];
      })
    );
    return buildShape(contract, fields, lookup, `Model "${modelName}"`);
  });
}

/** Validates an IndexedDB key value against the model's storage.keyPath. */
export function validateKeyPath(contract: ContractWithDomain, modelName: string, key: unknown): ValidationResult {
  const model = domainModelsAtDefaultNamespace(contract.domain)[modelName];
  const keyPath = model?.storage["keyPath"];
  if (!isValidIdbKey(key)) return { ok: false, issues: ["Invalid IndexedDB key"] };
  if (typeof keyPath === "string") return validateKeyFields(contract, modelName, { [keyPath]: key }, [keyPath]);
  if (Array.isArray(keyPath) && keyPath.every((name) => typeof name === "string")) {
    if (!Array.isArray(key) || key.length !== keyPath.length) {
      return { ok: false, issues: ["Compound key must match storage.keyPath length"] };
    }
    return validateKeyFields(
      contract,
      modelName,
      Object.fromEntries(keyPath.map((name, i) => [name, key[i]])),
      keyPath
    );
  }
  return { ok: false, issues: [`Unknown keyPath for model "${modelName}"`] };
}
