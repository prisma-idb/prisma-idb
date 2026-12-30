export { createSyncIdbClient } from "../core/sync-client";
export type { SyncIdbClient, SyncIdbClientOptions, SyncClientEventMap, SyncOutbox } from "../core/sync-client";

export { createAutoMigratingSyncIdbClient } from "../core/auto-migrate-sync";
export type { AutoMigratingSyncIdbClientOptions } from "../core/auto-migrate-sync";

export { createManagedAutoSyncIdbClient } from "../core/managed-auto-migrate-sync";

export { createSyncWorker } from "../core/sync-worker";
export type {
  SyncWorker,
  SyncWorkerOptions,
  ForceSyncOptions,
  SyncWorkerStatus,
  PushCompletedEvent,
  PullCompletedEvent,
  ContractMismatchEvent,
  SyncPushContext,
  SyncRequestContext,
} from "../core/sync-worker";

export { ContractMismatchError } from "../core/contract-mismatch-error";

export { applyPull } from "../core/apply-pull";
export { getNextBatch, readForPush, markSynced, markFailed } from "../core/outbox-store";

export type {
  OutboxEvent,
  OutboxWriteEntry,
  LogWithRecord,
  PullPage,
  PushResult,
  ApplyPullResult,
  PullChange,
  VersionMetaRecord,
} from "../types";

export { createSyncFetchHandlers } from "../core/fetch-handlers";
export { toWireEvent, WireEncodeError } from "../core/wire-event";
export type { SyncFetchHandlersOptions, SyncFetchHandlers } from "../core/fetch-handlers";
