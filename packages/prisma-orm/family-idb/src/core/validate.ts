import type { Contract, ContractFieldType } from "@prisma/orm-framework/contract/types";
import { domainModelsAtDefaultNamespace, valueObjectsWithCoordinates } from "@prisma/orm-framework/contract/types";
import { ContractValidationError } from "@prisma/orm-framework/contract/contract-validation-error";
import { validateContractDomain } from "@prisma/orm-framework/contract/validate-domain";
import type { IdbModelStorage, IdbStorage } from "@prisma-idb/target-idb/pack";
import { isWellFormedKeyPath } from "./validate-definition";

/** Fully-typed IDB contract after validation. */
export type IdbContract = Contract<IdbStorage>;

/**
 * Validates the IDB-specific storage block of a contract.
 *
 * Runs after the framework's {@link validateContractDomain} (structural +
 * domain validation). Checks:
 *
 * 1. `storage.stores` is present and is an object.
 * 2. Every store has a well-formed `keyPath` (a non-empty field name, or a
 *    non-empty array of distinct field names for a compound key), or no
 *    `keyPath` and `autoIncrement: true` (generated out-of-line keys).
 * 3. Every model's `storage.storeName` references an existing store, and
 *    only an ignored model has no `keyPath`. A store without a `keyPath`
 *    belongs to such a model.
 * 4. No root names an ignored model, so the client has no accessor for one.
 *
 * @throws {@link ContractValidationError} with phase `'storage'` on failure.
 */
function validateIdbStorage(contract: Contract): void {
  const storage = contract.storage as unknown as Partial<IdbStorage> | undefined;

  if (!storage || typeof storage.stores !== "object" || storage.stores === null) {
    throw new ContractValidationError("IDB contract must have storage.stores (an object)", "storage");
  }

  // Validate each store has a well-formed keyPath (a non-empty string, or a
  // non-empty array of distinct non-empty field names for a compound key).
  const keylessStores = new Set<string>();
  for (const [storeName, store] of Object.entries(storage.stores)) {
    // A store without a key path must generate its keys, or no record could be written.
    if (store?.keyPath === undefined && store?.autoIncrement === true) {
      keylessStores.add(storeName);
      continue;
    }
    if (!store || !isWellFormedKeyPath(store.keyPath)) {
      throw new ContractValidationError(
        `Store "${storeName}" is missing a required keyPath (a non-empty field name, or a non-empty array of ` +
          "distinct field names for a compound key). Only a store with autoIncrement: true may omit it.",
        "storage"
      );
    }
  }

  // Validate model → store references. Models live under
  // `domain.namespaces.<ns>.models`; resolved via `domainModelsAtDefaultNamespace`.
  const storeNames = new Set(Object.keys(storage.stores));
  const models = domainModelsAtDefaultNamespace(contract.domain) as Record<
    string,
    { storage?: Partial<IdbModelStorage> }
  >;

  for (const [modelName, model] of Object.entries(models)) {
    const storeName = model.storage?.storeName;
    if (!storeName) {
      throw new ContractValidationError(`Model "${modelName}" is missing storage.storeName`, "storage");
    }
    if (!storeNames.has(storeName)) {
      throw new ContractValidationError(`Model "${modelName}" references non-existent store "${storeName}"`, "storage");
    }
    // The client reads and writes rows by primary key, so only a model it has
    // no accessor for may leave the key out.
    if (model.storage?.keyPath === undefined && model.storage?.ignored !== true) {
      throw new ContractValidationError(
        `Model "${modelName}" has no storage.keyPath. Only an ignored model may omit it.`,
        "storage"
      );
    }
    if ((model.storage?.keyPath === undefined) !== (storage.stores[storeName]?.keyPath === undefined)) {
      throw new ContractValidationError(
        `Model "${modelName}" and its store "${storeName}" disagree on whether the store has a keyPath.`,
        "storage"
      );
    }
    keylessStores.delete(storeName);
  }
  const [unusedKeylessStore] = keylessStores;
  if (unusedKeylessStore !== undefined) {
    throw new ContractValidationError(
      `Store "${unusedKeylessStore}" has no keyPath, but no model uses it. Only an ignored model's store may omit it.`,
      "storage"
    );
  }

  // The client builds one accessor per root and reads rows by primary key, so
  // a root for an ignored model would expose it, or crash on one without a key.
  for (const [rootName, root] of Object.entries(contract.roots ?? {})) {
    const model = Object.hasOwn(models, root.model) ? models[root.model] : undefined;
    if (model?.storage?.ignored === true) {
      throw new ContractValidationError(
        `Root "${rootName}" names model "${root.model}", which is ignored. An ignored model has no root.`,
        "storage"
      );
    }
  }
}

/** Rejects field types that the IDB authoring surfaces and codecs do not support. */
function validateSupportedFieldTypes(contract: Contract): void {
  const entities: ReadonlyArray<
    readonly [owner: string, name: string, fields: Readonly<Record<string, { readonly type: ContractFieldType }>>]
  > = [
    ...Object.values(contract.domain.namespaces).flatMap((namespace) =>
      Object.entries(namespace.models).map(([name, model]) => ["Model", name, model.fields] as const)
    ),
    ...valueObjectsWithCoordinates({ namespaces: contract.storage?.namespaces ?? {} }).map(
      ({ coordinate, valueObject }) => ["Value object", coordinate.entityName, valueObject.fields] as const
    ),
  ];
  for (const [owner, name, fields] of entities) {
    for (const [fieldName, field] of Object.entries(fields)) {
      if (field.type.kind === "union") {
        throw new ContractValidationError(
          `${owner} "${name}" field "${fieldName}" uses a union type, which prisma-idb does not support`,
          "domain"
        );
      }
    }
  }
}

/**
 * Parses and validates a raw contract value against the IDB contract schema.
 *
 * Runs framework domain validation, IDB field-type validation and IDB-specific
 * storage validation. Throws a {@link ContractValidationError} describing the
 * first failure found.
 *
 * @param value - Raw contract value (e.g. parsed from `contract.json`).
 * @returns The validated, fully-typed {@link IdbContract}.
 */
export function validateContract(value: unknown): IdbContract {
  // The framework supplies a structurally parsed contract. Domain validation
  // checks roots, models, value objects, and relations.
  const contract = value as Contract;
  validateContractDomain(contract);
  validateSupportedFieldTypes(contract);
  validateIdbStorage(contract);
  return contract as IdbContract;
}
