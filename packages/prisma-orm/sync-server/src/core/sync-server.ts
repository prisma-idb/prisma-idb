import { domainModelsAtDefaultNamespace } from "@prisma/orm-framework/contract/types";
import { assertRecordValidator, validateRecord, validateKeyFields } from "@prisma-idb/target-idb/runtime";
import type { ValidationCodecLookup } from "@prisma-idb/target-idb/runtime";
import { defaultValidationCodecs } from "./validation-codecs";
import { resolveAuthorizationPaths, resolveParentReferenceChecks } from "./authorization-paths";
import type { ParentReferenceCheck } from "./authorization-paths";
import { buildOwnershipDag } from "./ownership-dag";
import type { SyncRootModelName } from "./contract-names";
import type { OwnershipDag, SyncServerContract } from "./ownership-dag";

/** An outbox event pending push, transport-agnostic (no browser types). */
export interface SyncPushEvent {
  readonly id: string;
  readonly model: string;
  readonly operation: "create" | "update" | "delete";
  /** Native application values used for contract validation. */
  readonly payload: Record<string, unknown>;
  /**
   * The record's primary key in its JSON wire form, as the client sent it.
   * Changelog rows and the ownership check use this form, so
   * `check.key` returns it unchanged. It equals `payload[keyField]` unless the key's
   * native type (`bigint`, `Date`, `Uint8Array`) differs from its wire form.
   */
  readonly wireKey: unknown;
}

/**
 * A changelog row pending pull; `key` is the row's own primary-key value.
 *
 * Expected to already be pre-filtered to the caller — e.g. by a `scopeKey`
 * column the caller stamped on the changelog row at push time (reusing the
 * `scopeKey` that authorized it) and queried flatly (`WHERE scopeKey = ?`).
 * `buildPullQueries` doesn't repeat that filter; it re-derives ownership
 * live, since the stamped value is a push-time snapshot and can go stale if
 * the record's ownership chain changes afterward (e.g. a `Board` handed to
 * a different owner after a `Todo` under it was already pushed).
 */
export interface SyncPullLogEntry {
  readonly changelogId: string;
  readonly model: string;
  readonly key: unknown;
}

/**
 * What the caller must check to authorize a record. Never a query result —
 * `sync-server` never touches a database (ADR 014's transport-agnostic
 * boundary). The caller executes the check against whatever storage it uses.
 */
export type OwnershipCheck =
  | { readonly kind: "unknown-model" }
  | {
      readonly kind: "root";
      readonly keyField: string;
      readonly key: unknown;
      readonly scopeKey: string;
      /** The row *is* the root — no query needed, this is already decided. */
      readonly authorized: boolean;
    }
  | {
      readonly kind: "scoped";
      readonly keyField: string;
      readonly key: unknown;
      readonly rootKeyField: string;
      readonly scopeKey: string;
      /**
       * Every relation-name chain from this model to `rootModel`. The
       * caller is authorized via *any one* resolving to `scopeKey`
       * (ADR 014) — e.g. `findFirst` with an `OR` across paths.
       */
      readonly paths: readonly (readonly string[])[];
    };

/** An ownership check with candidate-parent integrity requirements, or a validation refusal. */
export type PushCheck =
  | Exclude<OwnershipCheck, { kind: "scoped" }>
  | (Extract<OwnershipCheck, { kind: "scoped" }> & {
      /** Additional candidate integrity checks for create/update. Adapters must derive these when absent. */
      readonly parentReferences?: readonly ParentReferenceCheck[];
    })
  | {
      readonly kind: "validation-failure";
      readonly error: "RECORD_VALIDATION_FAILURE" | "KEYPATH_VALIDATION_FAILURE";
      readonly issues: readonly string[];
    };

/** Associates an event with its validation and ownership check. */
export interface PushValidationResult {
  readonly eventId: string;
  readonly model: string;
  readonly check: PushCheck;
}

/** Associates a changelog row with the ownership check its reader must execute. */
export interface PullScopeResult {
  readonly changelogId: string;
  readonly model: string;
  readonly check: OwnershipCheck;
}

/**
 * Resolves a model's primary-key field name from the contract. Storage
 * shape is the one thing that genuinely varies by family (IDB: a flat
 * `model.storage.keyPath` string; SQL: a possibly-compound
 * `contract.storage.namespaces[ns].entries.table[table].primaryKey.columns`
 * array; Mongo, whatever Mongo does) — so this is the sole extension point
 * `createSyncServer` exposes (`CreateSyncServerOptions.getKeyField`) rather
 * than something the DAG tries to introspect generically.
 */
export type GetKeyField = (contract: SyncServerContract, modelName: string) => string;

/**
 * Default resolver: duck-types `model.storage.keyPath` as a string. This
 * happens to be exactly IDB's storage shape, but nothing here imports an
 * IDB type to know that — a family whose storage shape doesn't expose a
 * flat `keyPath` (SQL's compound-capable `primaryKey.columns`, for one)
 * simply won't match, and `createSyncServer` throws asking for an explicit
 * `getKeyField` instead of silently misresolving.
 */
export const defaultGetKeyField: GetKeyField = (contract, modelName) => {
  const model = domainModelsAtDefaultNamespace(contract.domain)[modelName];
  const storage = model?.storage as { readonly keyPath?: unknown; readonly ignored?: unknown } | undefined;
  const keyPath = storage?.keyPath;
  if (keyPath === undefined && storage?.ignored === true) {
    throw new Error(
      `Model "${modelName}" is marked @@ignore and has no primary key, so it can't be on a synced model's ownership path. ` +
        "The server checks each parent on that path by the parent's key. " +
        "Give the model @id or @@id, or remove the relation that puts it on that path."
    );
  }
  if (typeof keyPath !== "string") {
    const hint = Array.isArray(keyPath)
      ? "This model has a compound primary key (an array keyPath), which sync-server doesn't support yet. " +
        "Exclude the model from the client contract. The sync root model must stay in the client contract, " +
        "so give the root model a single-field primary key instead."
      : "This contract's storage shape isn't IDB's — pass a getKeyField option to createSyncServer.";
    throw new Error(`Model "${modelName}" has no single string storage.keyPath in the contract. ${hint}`);
  }
  return keyPath;
};

/**
 * Whether a root key, in wire form, names the authenticated scope. The scope is
 * always a string, while an `Int` or `Float` root key arrives as a JSON number,
 * so a number matches the scope that spells it the way `String(number)` does:
 * `-0` is `"0"`, and a float past 1e21 is `"1e+21"`. A `BigInt` key is already
 * a digit string on the wire, and a native `bigint` is accepted the same way.
 * `NaN` and the infinities never match.
 */
export function sameScopeKey(key: unknown, scopeKey: string): boolean {
  if (key === scopeKey) return true;
  if (typeof key === "bigint") return String(key) === scopeKey;
  return typeof key === "number" && Number.isFinite(key) && String(key) === scopeKey;
}

/**
 * Builds a root decision or the relation paths needed to authorize a scoped row, with the
 * candidate parents derived from those paths.
 */
function buildOwnershipCheckWithParents(
  dag: OwnershipDag,
  contract: SyncServerContract,
  getKeyField: GetKeyField,
  modelName: string,
  keyField: string,
  key: unknown,
  scopeKey: string
): { readonly check: OwnershipCheck; readonly parents: readonly ParentReferenceCheck[] } {
  if (modelName === dag.rootModel) {
    return { check: { kind: "root", keyField, key, scopeKey, authorized: sameScopeKey(key, scopeKey) }, parents: [] };
  }
  const paths = resolveAuthorizationPaths(contract, dag.rootModel, modelName);
  // The ownership walk reads each parent by its key. A join to any other column would
  // authorize against the wrong row, for every operation and for pulls, so refuse it here.
  const parents = resolveParentReferenceChecks(contract, getKeyField, modelName, paths);
  return {
    check: { kind: "scoped", keyField, key, rootKeyField: getKeyField(contract, dag.rootModel), scopeKey, paths },
    parents,
  };
}

/** Builds a root decision or the relation paths needed to authorize a scoped row. */
function buildOwnershipCheck(
  dag: OwnershipDag,
  contract: SyncServerContract,
  getKeyField: GetKeyField,
  modelName: string,
  keyField: string,
  key: unknown,
  scopeKey: string
): OwnershipCheck {
  return buildOwnershipCheckWithParents(dag, contract, getKeyField, modelName, keyField, key, scopeKey).check;
}

/** Validates native payloads and keys before deriving ownership and candidate-parent checks. */
export function validatePush(
  dag: OwnershipDag,
  contract: SyncServerContract,
  clientContract: SyncServerContract,
  getKeyField: GetKeyField,
  events: readonly SyncPushEvent[],
  options: { readonly scopeKey: string; readonly codecLookup?: ValidationCodecLookup }
): readonly PushValidationResult[] {
  const models = domainModelsAtDefaultNamespace(contract.domain);
  const clientModels = domainModelsAtDefaultNamespace(clientContract.domain);
  const codecLookup = options.codecLookup ?? defaultValidationCodecs;

  /** Rejects unknown models and invalid fields before walking an event’s ownership paths (ADR 015). */
  function checkEvent(event: SyncPushEvent): PushCheck {
    if (!dag.clientModels.has(event.model) || !models[event.model] || !clientModels[event.model]) {
      return { kind: "unknown-model" };
    }
    const keyField = getKeyField(contract, event.model);
    const keyValue = event.payload?.[keyField];
    const keyResult = validateKeyFields(contract, event.model, { [keyField]: keyValue }, [keyField], { codecLookup });
    if (!keyResult.ok) {
      return { kind: "validation-failure", error: "KEYPATH_VALIDATION_FAILURE", issues: keyResult.issues };
    }
    if (event.operation !== "delete") {
      // SQL creates may omit nullable fields; patches validate only supplied fields.
      const optionalFields = Object.entries(clientModels[event.model]!.fields)
        .filter(([, field]) => field.nullable)
        .map(([name]) => name);
      const result = validateRecord(clientContract, event.model, event.payload, {
        codecLookup,
        partial: event.operation === "update",
        optionalFields,
      });
      if (!result.ok) {
        return { kind: "validation-failure", error: "RECORD_VALIDATION_FAILURE", issues: result.issues };
      }
    }
    const { check, parents } = buildOwnershipCheckWithParents(
      dag,
      contract,
      getKeyField,
      event.model,
      keyField,
      event.wireKey,
      options.scopeKey
    );
    return check.kind === "scoped" && event.operation !== "delete" ? { ...check, parentReferences: parents } : check;
  }

  return events.map((event) => ({ eventId: event.id, model: event.model, check: checkEvent(event) }));
}

/** Builds live ownership checks for the supplied changelog rows. */
export function buildPullQueries(
  dag: OwnershipDag,
  contract: SyncServerContract,
  getKeyField: GetKeyField,
  logs: readonly SyncPullLogEntry[],
  options: { readonly scopeKey: string }
): readonly PullScopeResult[] {
  const models = domainModelsAtDefaultNamespace(contract.domain);

  return logs.map((log) => {
    if (!dag.clientModels.has(log.model) || !models[log.model]) {
      return { changelogId: log.changelogId, model: log.model, check: { kind: "unknown-model" } };
    }
    const keyField = getKeyField(contract, log.model);
    const check = buildOwnershipCheck(dag, contract, getKeyField, log.model, keyField, log.key, options.scopeKey);
    return { changelogId: log.changelogId, model: log.model, check };
  });
}

/** Binds full and projected contracts to an authenticated ownership root. */
export interface CreateSyncServerOptions<
  TContract extends SyncServerContract = SyncServerContract,
  TClientContract extends SyncServerContract = SyncServerContract,
> {
  /** The full server-side contract (ADR 012) — includes client-excluded models. Any family. */
  readonly contract: TContract;
  /** The client-projected contract (ADR 012) — defines the synced models and fields to validate. Any family. */
  readonly clientContract: TClientContract;
  /**
   * The model that owns every synced record. It must name a model in both
   * contracts. With emitted contract types, any other name is a type error;
   * untyped contracts accept any string and the check happens at startup.
   * An `@@ignore` root fails at startup, because its rows never sync.
   */
  readonly rootModel: NoInfer<SyncRootModelName<TContract, TClientContract>>;
  /** @default defaultGetKeyField (IDB-shaped storage.keyPath) */
  readonly getKeyField?: GetKeyField;
  /** Native application types; unsupported validators throw at construction. */
  readonly codecLookup?: ValidationCodecLookup;
}

/**
 * Type-only key that carries a sync server's client contract type. It has no
 * runtime value, so `SyncServer` objects never hold this property.
 */
declare const syncServerClientContract: unique symbol;

/** Pure validation, ownership checks, and projection bound to one client contract. */
export interface SyncServer<TClientContract extends SyncServerContract = SyncServerContract> {
  /** Type-only: lets other packages infer the client contract type. Never set at runtime. */
  readonly [syncServerClientContract]?: TClientContract;
  readonly rootModel: string;
  /** The storage hash of the emitted client contract, including extension stores (ADR 015). */
  readonly clientStorageHash: string;
  /** Whether rows of `model` sync: it is in the client contract and isn't `@@ignore`. */
  isSyncedModel(model: string): boolean;
  /** Copies only top-level client-contract fields. Throws for an unknown client model. */
  projectRecord(model: string, row: Readonly<Record<string, unknown>>): Record<string, unknown>;
  /** Resolve every event's ownership check. Pure — never touches a database. */
  validatePush(
    events: readonly SyncPushEvent[],
    options: { readonly scopeKey: string }
  ): readonly PushValidationResult[];
  /** Resolve every changelog row's pull-scope check. Pure — never touches a database. */
  buildPullQueries(
    logs: readonly SyncPullLogEntry[],
    options: { readonly scopeKey: string }
  ): readonly PullScopeResult[];
}

/**
 * Builds the ownership DAG once (throws on a broken schema — see
 * `buildOwnershipDag`) and returns a `SyncServer` bound to it.
 */
export function createSyncServer<
  TContract extends SyncServerContract = SyncServerContract,
  TClientContract extends SyncServerContract = SyncServerContract,
>(options: CreateSyncServerOptions<TContract, TClientContract>): SyncServer<TClientContract> {
  const dag = buildOwnershipDag(options.contract, options.clientContract, options.rootModel);
  const clientFields = new Map(
    Object.entries(domainModelsAtDefaultNamespace(options.clientContract.domain)).map(([name, model]) => [
      name,
      new Set(Object.keys(model.fields)),
    ])
  );
  const getKeyField = options.getKeyField ?? defaultGetKeyField;
  const codecLookup = options.codecLookup ?? defaultValidationCodecs;
  const models = domainModelsAtDefaultNamespace(options.contract.domain);
  for (const model of dag.clientModels) {
    const keyField = getKeyField(options.contract, model);
    if (typeof keyField !== "string" || !Object.hasOwn(models[model]!.fields, keyField)) {
      throw new Error(`createSyncServer: getKeyField must return the name of an existing field on model "${model}".`);
    }
    try {
      assertRecordValidator(options.clientContract, model, { codecLookup });
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Unable to build record validator";
      throw new Error(
        `createSyncServer: cannot validate model "${model}": ${reason}. ` +
          "Provide a codecLookup with supported application types or select a Date/string codec. " +
          "Temporal and interval objects have no default validator.",
        { cause: error }
      );
    }
  }

  return {
    rootModel: dag.rootModel,
    clientStorageHash: options.clientContract.storage.storageHash,
    isSyncedModel: (model) => dag.clientModels.has(model) && Object.hasOwn(models, model),
    projectRecord: (model, row) => {
      const fields = clientFields.get(model);
      if (!fields) throw new Error(`projectRecord: model "${model}" is not defined in the client contract.`);
      return Object.fromEntries(Object.entries(row).filter(([name]) => fields.has(name)));
    },
    validatePush: (events, pushOptions) =>
      validatePush(dag, options.contract, options.clientContract, getKeyField, events, {
        ...pushOptions,
        codecLookup,
      }),
    buildPullQueries: (logs, pullOptions) => buildPullQueries(dag, options.contract, getKeyField, logs, pullOptions),
  };
}
