import { domainModelsAtDefaultNamespace } from "@prisma/orm-framework/contract/types";
import { resolveAuthorizationPaths, resolveParentReferenceChecks } from "@prisma-idb/sync-server";
import { assertNoParentDefaults, assertParentJoinsTargetKeys } from "./authorization";
import type { GetKeyField, OwnershipCheck, PushCheck, SyncServer, SyncServerContract } from "@prisma-idb/sync-server";
import type { ApplyPushInput, ApplyPushOutcome } from "./apply-push";
import type { PullInput, PullOutcome } from "./pull";
import type { SqlPushEvent, SqlPushResult } from "./push";
import type { ContractCheck } from "./contract-check-gate";
import { findContractMismatch } from "./contract-check-gate";
import { sqlGetKeyField } from "./get-key-field";
import { applyPushEvent as applyPushEventImpl, toSyncPushPayload } from "./push";
import { resolvePullRecord as resolvePullRecordImpl } from "./resolve-pull-record";
import { applyPush as applyPushImpl } from "./apply-push";
import { pull as pullImpl } from "./pull";
import { inReadSnapshot } from "./read-snapshot";
import type { ModelWritePolicies } from "./write-policy";
import { violatesWritePolicy } from "./write-policy";

/** Binds SQL execution to its contract, ownership server, and contract-check policy. */
export interface CreateSqlSyncAdapterOptions<
  TContract extends SyncServerContract = SyncServerContract,
  TClientContract extends SyncServerContract = TContract,
> {
  readonly contract: TContract;
  /** @default sqlGetKeyField */
  readonly getKeyField?: GetKeyField;
  /**
   * The `createSyncServer` result for the same contract. Required by the
   * `applyPush`, `pull` and `resolvePullRecord` methods, which authorize
   * records and project returned rows to client-contract fields.
   */
  readonly syncServer?: SyncServer<TClientContract>;
  /**
   * Whether `applyPush` and `pull` require the client's storage hash
   * to match the server's (ADR 015). Pass `"off"` only if your deploys already
   * keep clients and server on the same contract.
   * @default "required"
   */
  readonly contractCheck?: ContractCheck;
  /**
   * Rejects a whole push batch if any event violates its model's policy.
   * Model and field names come from the client contract of `syncServer`, or
   * from `contract` when there is no `syncServer`.
   */
  readonly writePolicies?: NoInfer<ModelWritePolicies<TClientContract>>;
}

/** SQL push and pull operations bound to one contract and ownership configuration. */
export interface SqlSyncAdapter {
  getKeyField(model: string): string;
  toSyncPushPayload(operation: string, payload: unknown, keyField: string): Record<string, unknown>;
  applyPushEvent(
    db: unknown,
    event: SqlPushEvent,
    model: string,
    check: PushCheck,
    scopeKey: string
  ): Promise<SqlPushResult>;
  /**
   * Reads the authorized row and its ownership in one snapshot. Requires `syncServer`
   * and a top-level client that accepts `{ isolationLevel: "RepeatableRead" }`.
   *
   * Returns `null` for an `"unknown-model"` check. A custom pull must not send
   * that as `record: null`, because the client deletes its row. Send the entry
   * with `validationError: "UNKNOWN_MODEL"` and no `record`, as `pull` does.
   */
  resolvePullRecord(
    db: unknown,
    model: string,
    check: OwnershipCheck,
    keyPath: unknown,
    operation: "create" | "update" | "delete"
  ): Promise<Record<string, unknown> | null>;
  /**
   * The whole push route: preflights write policies, validates ownership,
   * and applies events in order. Requires `syncServer`.
   */
  applyPush(db: unknown, input: ApplyPushInput): Promise<ApplyPushOutcome>;
  /**
   * The whole pull route in one call: the next page of `scopeKey`'s
   * changelog after `lastChangelogId`, each row re-authorized and resolved
   * to its current record. Requires `syncServer` and a top-level client that accepts
   * `{ isolationLevel: "RepeatableRead" }`.
   */
  pull(db: unknown, input: PullInput): Promise<PullOutcome>;
}

/**
 * Ties the pieces in this package together against one contract, the same
 * shape `createSyncServer` (`@prisma-idb/sync-server`) already uses —
 * built once per app, not per request.
 */
export function createSqlSyncAdapter<
  TContract extends SyncServerContract = SyncServerContract,
  TClientContract extends SyncServerContract = TContract,
>(options: CreateSqlSyncAdapterOptions<TContract, TClientContract>): SqlSyncAdapter {
  const { contract, getKeyField = sqlGetKeyField, contractCheck = "required" } = options;
  // The runtime works on model and field names as plain strings.
  const syncServer: SyncServer | undefined = options.syncServer;
  // Default only an omitted option, so a null policy map still throws below.
  const { writePolicies = {} }: { readonly writePolicies?: ModelWritePolicies } = options;
  // Model access assumes PostgreSQL's `public` schema and its codecs. Other SQL targets
  // are refused here rather than failing later, on the first push or pull.
  if (contract.target !== "postgres") {
    throw new Error(
      `createSqlSyncAdapter: only PostgreSQL contracts are supported, but this contract targets "${String(contract.target)}".`
    );
  }
  const domainModels = domainModelsAtDefaultNamespace(contract.domain);
  const models = new Set(Object.keys(domainModels));
  for (const [model, policy] of Object.entries(writePolicies)) {
    if (!models.has(model)) {
      throw new Error(`createSqlSyncAdapter: write policy model "${model}" is not in the contract.`);
    }
    if (policy === undefined) continue;
    // A misspelled field would otherwise reject every write to the intended field at request time.
    const modelFields = domainModels[model]!.fields;
    for (const field of policy.writableFields) {
      if (!Object.hasOwn(modelFields, field)) {
        throw new Error(
          `createSqlSyncAdapter: write policy for model "${model}" lists "${field}", which is not a field of that model in the contract.`
        );
      }
    }
  }
  if (syncServer) {
    // Only rows of synced models are pushed, so only their parents need a single-column key.
    for (const model of models) {
      if (!syncServer.isSyncedModel(model)) continue;
      const paths = resolveAuthorizationPaths(contract, syncServer.rootModel, model);
      assertNoParentDefaults(contract, model, resolveParentReferenceChecks(contract, getKeyField, model, paths));
    }
  }
  /** Rejects methods that need ownership validation when no server was configured. */
  const requireSyncServer = (method: string): SyncServer => {
    if (!syncServer) throw new Error(`createSqlSyncAdapter: ${method} needs the \`syncServer\` option.`);
    return syncServer;
  };

  return {
    getKeyField: (model) => getKeyField(contract, model),
    toSyncPushPayload,
    applyPushEvent: async (db, event, model, check, scopeKey) => {
      // An unknown model fails as unknown, even when a write policy is left on it.
      if (check.kind !== "unknown-model" && violatesWritePolicy(writePolicies, model, event)) {
        return { id: event.id, success: false, error: "WRITE_POLICY_VIOLATION", retryable: false };
      }
      return applyPushEventImpl(db, contract, getKeyField, event, model, check, scopeKey);
    },
    resolvePullRecord: async (db, model, check, keyPath, operation) => {
      const server = requireSyncServer("resolvePullRecord");
      // `check` comes from the caller, so validate its joins before the ownership walk reads parents by key.
      if (check.kind === "scoped") assertParentJoinsTargetKeys(contract, getKeyField, model, check);
      return inReadSnapshot(db, contract.target, (tx) =>
        resolvePullRecordImpl(tx, server, contract, getKeyField, model, check, keyPath, operation)
      );
    },
    applyPush: async (db, input) => {
      const server = requireSyncServer("applyPush");
      const mismatch = findContractMismatch(server, contractCheck, input.clientStorageHash);
      return mismatch ?? applyPushImpl(db, server, contract, getKeyField, input, writePolicies);
    },
    pull: async (db, input) => {
      const server = requireSyncServer("pull");
      const mismatch = findContractMismatch(server, contractCheck, input.clientStorageHash);
      return mismatch ?? pullImpl(db, server, contract, getKeyField, input);
    },
  };
}
