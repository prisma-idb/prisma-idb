/**
 * Zod schemas for sync's wire shapes, for validating untrusted network input
 * server-side (a push endpoint's request body). Deliberately its own module
 * with no dependency on anything else in this package — server code can
 * import it via the `/schemas` subpath without pulling in IDB-only code.
 *
 * These describe the HTTP wire shapes, not `SyncPushEvent`/`SyncPullLogEntry`
 * from `@prisma-idb/sync-server` — that package builds its normalized
 * shapes (`entityType` -> `model`, payload decoded per operation) from these,
 * it doesn't consume them directly. See the Sync docs for the full picture.
 */
import { z } from "zod";

/** One entry of a push request body's `events[]` — the fields a server actually needs out of a client `OutboxEvent` to authorize and apply it. */
export const pushEventSchema = z.object({
  id: z.string(),
  entityType: z.string(),
  operation: z.enum(["create", "update", "delete"]),
  payload: z.unknown(),
});
/** The validated wire shape of one pushed event. */
export type PushEventBody = z.infer<typeof pushEventSchema>;

/** A push endpoint's full request body, as sent by `SyncWorkerOptions.pushHandler` (`{ storageHash, events }`). */
export const pushRequestBodySchema = z.object({
  storageHash: z.string(),
  events: z.array(pushEventSchema),
});
/** The validated wire shape of a push batch. */
export type PushRequestBody = z.infer<typeof pushRequestBodySchema>;

/** Query parameters accepted by the GET pull endpoint. */
export const pullRequestQuerySchema = z.object({
  storageHash: z.string(),
  since: z.string().optional(),
});
/** The validated query parameters of a pull request. */
export type PullRequestQuery = z.infer<typeof pullRequestQuerySchema>;

/** Per-event push result — what a push endpoint must respond with. */
export const pushResultSchema = z.object({
  id: z.string(),
  success: z.boolean(),
  error: z.string().optional(),
  retryable: z.boolean().optional(),
  /**
   * On a non-retryable failure: the row's current state on the server, or
   * `null` if it is deleted or not the caller's. The client replaces its
   * rejected local write with it.
   */
  record: z.record(z.string(), z.unknown()).nullable().optional(),
});
/** The validated wire result for one pushed event. */
export type PushResultBody = z.infer<typeof pushResultSchema>;

const pullLogIdentitySchema = z.object({
  changelogId: z.string(),
  model: z.string(),
  operation: z.enum(["create", "update", "delete"]),
  keyPath: z.unknown(),
});

/**
 * Shared pull wire contract. Ordinary logs retain their record (null means
 * delete/revocation). A log with a `validationError` marker omits record and
 * is consumed without changing local rows:
 *
 * - `KEYPATH_VALIDATION_FAILURE`: the server could not decode the key. The
 *   client counts it as corruption.
 * - `UNKNOWN_MODEL`: the model doesn't sync, for example an `@@ignore` model.
 */
export const logWithRecordSchema = z.union([
  pullLogIdentitySchema.extend({
    record: z.record(z.string(), z.unknown()).nullable(),
    validationError: z.never().optional(),
  }),
  pullLogIdentitySchema.extend({
    validationError: z.enum(["KEYPATH_VALIDATION_FAILURE", "UNKNOWN_MODEL"]),
    record: z.never().optional(),
  }),
]);
/** A pulled record, or a marker for a change the client consumes without applying. */
export type LogWithRecordBody = z.infer<typeof logWithRecordSchema>;

/**
 * A pull endpoint's response: one page of changes, oldest first. `hasMore`
 * is true if more changes follow the page, so the client pulls again from
 * the page's last `changelogId` without waiting for its next sync cycle.
 */
export const pullResponseSchema = z.object({
  logs: z.array(logWithRecordSchema),
  hasMore: z.boolean(),
});
/** The validated wire shape of one pull page. */
export type PullResponseBody = z.infer<typeof pullResponseSchema>;
