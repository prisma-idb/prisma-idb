import { computeExecutionHash, computeProfileHash, computeStorageHash } from "@prisma/orm-framework/contract/hashing";
import type {
  ApplicationDomain,
  Contract,
  ContractEnum,
  ContractField,
  CrossReference,
  ExecutionMutationDefault,
} from "@prisma/orm-framework/contract/types";
import { UNBOUND_DOMAIN_NAMESPACE_ID, crossRef } from "@prisma/orm-framework/contract/types";
import type {
  IdbIndexDefinition,
  IdbModelStorage,
  IdbReferentialAction,
  IdbStorage,
  IdbStoreDefinition,
} from "@prisma-idb/target-idb/pack";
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
import { keyPathFields } from "@prisma-idb/target-idb/pack";
import { foreignKeyIndexes } from "./foreign-key-indexes";
import { buildRecordShape } from "./record-shape";
import { validateContract } from "./validate";

/** IDB stores every enum member as a string, so all enums share this codec. */
const ENUM_VALUE_CODEC_ID = "idb/string@1";

/** The domain half of one built model: its fields, join metadata and storage binding. */
type BuiltModel = {
  readonly fields: Record<string, ContractField>;
  readonly relations: Record<
    string,
    {
      readonly to: CrossReference;
      readonly cardinality: "1:1" | "1:N" | "N:1";
      readonly on: { readonly localFields: readonly string[]; readonly targetFields: readonly string[] };
      readonly nullable?: boolean;
    }
  >;
  readonly storage: IdbModelStorage;
};

/** Build the domain enum entries. */
function buildEnums(enums: readonly IdbEnumNode[]): Record<string, ContractEnum> {
  return Object.fromEntries(
    enums.map((node) => [
      node.name,
      {
        codecId: ENUM_VALUE_CODEC_ID,
        members: node.members.map(({ name, value }) => ({ name, value })),
      },
    ])
  );
}

/** Build the domain field for one field node. */
function buildField(node: IdbFieldNode): ContractField {
  return {
    nullable: node.nullable,
    type: { kind: "scalar", codecId: node.codecId },
    ...(node.list ? { many: { elementNullable: false } } : {}),
    ...(node.enumName !== undefined
      ? {
          valueSet: {
            plane: "domain",
            entityKind: "enum",
            namespaceId: UNBOUND_DOMAIN_NAMESPACE_ID,
            entityName: node.enumName,
          },
        }
      : {}),
  };
}

/** Build a model's domain fields in declaration order. */
function buildFields(fields: readonly IdbFieldNode[]): Record<string, ContractField> {
  return Object.fromEntries(fields.map((node) => [node.name, buildField(node)]));
}

/** Referential actions and the client-visibility flag of one relation, as stored in `storage.relations`. */
type RelationStorageEntry = { onDelete?: IdbReferentialAction; onUpdate?: IdbReferentialAction; ignored?: true };

/**
 * Build a model's domain relations. Referential actions are IDB storage
 * metadata, so they go to `storage.relations` and not to the domain relation.
 * A relation the client hides gets `ignored: true` there: its own flag, or one
 * of the two models is ignored. It stays in the domain so its foreign key and
 * referential actions are still enforced.
 */
function buildRelations(
  model: IdbModelNode,
  ignoredModels: ReadonlySet<string>
): {
  relations: BuiltModel["relations"];
  relationActions: Record<string, RelationStorageEntry>;
} {
  const relations: BuiltModel["relations"] = Object.fromEntries(
    model.relations.map((node) => [
      node.name,
      {
        to: crossRef(node.to),
        cardinality: node.cardinality,
        on: { localFields: node.localFields, targetFields: node.targetFields },
        ...(node.nullable !== undefined ? { nullable: node.nullable } : {}),
      },
    ])
  );
  const isHidden = (node: IdbRelationNode) =>
    node.ignored === true || model.ignored === true || ignoredModels.has(node.to);
  const relationActions: Record<string, RelationStorageEntry> = Object.fromEntries(
    model.relations
      .filter((node) => node.onDelete !== undefined || node.onUpdate !== undefined || isHidden(node))
      .map((node) => [
        node.name,
        {
          ...(node.onDelete !== undefined ? { onDelete: node.onDelete } : {}),
          ...(node.onUpdate !== undefined ? { onUpdate: node.onUpdate } : {}),
          ...(isHidden(node) ? { ignored: true as const } : {}),
        },
      ])
  );
  return { relations, relationActions };
}

/** Collect the literal defaults that back the `setDefault` referential action. */
function buildFieldDefaults(fields: readonly IdbFieldNode[]): Record<string, string | number | boolean> {
  return Object.fromEntries(
    fields.flatMap((node) =>
      node.literalDefault !== undefined ? [[node.name, storedLiteral(node, node.literalDefault)]] : []
    )
  );
}

/**
 * A `Decimal` field stores its value as a decimal string, so a literal default
 * written as a number is stored in that form too.
 */
function storedLiteral<T>(field: IdbFieldNode, value: T): T | string {
  return field.codecId === "idb/decimal@1" && typeof value === "number" ? String(value) : value;
}

/** `false` for an `@@ignore` model declared without `@id` or `@@id`. */
function hasKey(model: IdbModelNode): boolean {
  return keyPathFields(model.key).length > 0;
}

/** Build a model's domain entry from its node. */
function buildModel(model: IdbModelNode, ignoredModels: ReadonlySet<string>): BuiltModel {
  const { relations, relationActions } = buildRelations(model, ignoredModels);
  const fieldDefaults = buildFieldDefaults(model.fields);
  return {
    fields: buildFields(model.fields),
    relations,
    storage: {
      storeName: model.storeName,
      ...(hasKey(model) ? { keyPath: model.key } : {}),
      ...(Object.keys(relationActions).length > 0 ? { relations: relationActions } : {}),
      ...(Object.keys(fieldDefaults).length > 0 ? { fieldDefaults } : {}),
      ...(model.ignored === true ? { ignored: true as const } : {}),
    },
  };
}

/** Build the object-store index definitions for one model. */
function buildIndexes(indexes: readonly IdbIndexNode[]): Record<string, IdbIndexDefinition> {
  return Object.fromEntries(
    indexes.map((node) => [
      node.name,
      {
        keyPath: node.keyPath,
        unique: node.unique,
        ...(node.multiEntry !== undefined ? { multiEntry: node.multiEntry } : {}),
      },
    ])
  );
}

/** Build one object store, including the canonical record shape that feeds the storage hash. */
function buildStore(model: IdbModelNode, built: BuiltModel, enums: Record<string, ContractEnum>): IdbStoreDefinition {
  const indexes = buildIndexes([...model.indexes, ...foreignKeyIndexes(model)]);
  return {
    record: buildRecordShape(model.modelName, built.fields, { enum: enums }),
    // An `@@ignore` model without `@id` or `@@id` keeps its rows in a store
    // whose keys IndexedDB generates out of line.
    ...(hasKey(model) ? { keyPath: model.key } : {}),
    ...(model.autoIncrement || !hasKey(model) ? { autoIncrement: true } : {}),
    ...(Object.keys(indexes).length > 0 ? { indexes } : {}),
  };
}

/** Wrap a generator node in the contract's generator shape. */
function buildGenerator(node: IdbGeneratorNode) {
  return { kind: "generator" as const, id: node.id, ...(node.params !== undefined ? { params: node.params } : {}) };
}

/** Build the execution-plane default for one field. */
function buildExecutionDefault(
  model: IdbModelNode,
  fieldName: string,
  node: IdbExecutionDefaultNode
): ExecutionMutationDefault {
  return {
    ref: { namespace: UNBOUND_DOMAIN_NAMESPACE_ID, entry: model.storeName, field: fieldName },
    ...(node.onCreate ? { onCreate: buildGenerator(node.onCreate) } : {}),
    ...(node.onUpdate ? { onUpdate: buildGenerator(node.onUpdate) } : {}),
  };
}

/** A literal `onCreate` value in its stored form, element by element for a list; generator defaults are unchanged. */
function decimalLiteralDefault(field: IdbFieldNode, node: IdbExecutionDefaultNode): IdbExecutionDefaultNode {
  const onCreate = node.onCreate;
  if (onCreate?.id !== "literal" || onCreate.params === undefined) return node;
  const value: unknown = onCreate.params["value"];
  const stored = Array.isArray(value)
    ? value.map((element: unknown) => storedLiteral(field, element))
    : storedLiteral(field, value);
  return { ...node, onCreate: { ...onCreate, params: { ...onCreate.params, value: stored } } };
}

/** Collect the execution-plane defaults of every model, in model then field order. */
function buildExecutionDefaults(models: readonly IdbModelNode[]): ExecutionMutationDefault[] {
  return models.flatMap((model) =>
    model.fields.flatMap((field) =>
      field.executionDefault !== undefined
        ? [buildExecutionDefault(model, field.name, decimalLiteralDefault(field, field.executionDefault))]
        : []
    )
  );
}

/**
 * Assembles an IDB contract from a definition and computes its storage,
 * profile and execution hashes.
 *
 * This is the only place in the definition pipeline that builds the contract's
 * storage, models, roots and enums, and that hashes. `defineContract` goes
 * through it, as does the PSL interpreter, so equivalent definitions produce
 * the same hashes. Mirrors upstream's `buildSqlContractFromDefinition`.
 *
 * @throws When the assembled contract fails `validateContract`.
 */
export function buildIdbContractFromDefinition(definition: IdbContractDefinition): Contract<IdbStorage> {
  const ns = UNBOUND_DOMAIN_NAMESPACE_ID;
  const enums = buildEnums(definition.enums);
  const ignoredModels = new Set(definition.models.filter((model) => model.ignored === true).map((m) => m.modelName));
  const builtModels = definition.models.map((model) => [model, buildModel(model, ignoredModels)] as const);

  const stores: Record<string, IdbStoreDefinition> = Object.fromEntries(
    builtModels.map(([model, built]) => [model.storeName, buildStore(model, built, enums)])
  );
  // An ignored model has no root, so the client has no accessor for it, as an
  // upstream `@@ignore` model has none.
  const roots: Record<string, CrossReference> = Object.fromEntries(
    builtModels
      .filter(([model]) => model.ignored !== true)
      .map(([model]) => [model.storeName, crossRef(model.modelName)])
  );
  const domainModels: Record<string, BuiltModel> = Object.fromEntries(
    builtModels.map(([model, built]) => [model.modelName, built])
  );

  // Mirrors the capability surface that `prisma contract emit` writes into the
  // JSON contract, so every authoring path agrees on the capabilities block.
  const capabilities = { idb: { ddlOnlyInUpgrade: true, transactionalDDL: true } };

  // IDB has no namespaces, so everything lives under the single unbound one.
  const storageBlock = { stores, namespaces: { [ns]: { id: ns, entries: {} } } };

  const storageHash = computeStorageHash({ target: "idb", targetFamily: "idb", storage: storageBlock });
  const profileHash = computeProfileHash({ target: "idb", targetFamily: "idb", capabilities });

  const executionDefaults = buildExecutionDefaults(definition.models);
  const execution =
    executionDefaults.length > 0
      ? {
          executionHash: computeExecutionHash({
            target: "idb",
            targetFamily: "idb",
            execution: { mutations: { defaults: executionDefaults } },
          }),
          mutations: { defaults: executionDefaults },
        }
      : undefined;

  // Models live under `domain.namespaces.<ns>.models`, next to the enums.
  const domain = {
    namespaces: {
      [ns]: {
        models: domainModels,
        ...(Object.keys(enums).length > 0 ? { enum: enums } : {}),
      },
    },
  } as unknown as ApplicationDomain;

  const contract: Contract<IdbStorage> = {
    target: "idb",
    targetFamily: "idb",
    roots,
    domain,
    storage: { ...storageBlock, storageHash },
    capabilities,
    extensions: {},
    meta: {},
    profileHash,
    ...(execution ? { execution } : {}),
  };

  validateContract(contract);
  return contract;
}
