# `@prisma-idb/sync-extension-idb`

The browser side of Prisma 8 IDB sync. It records writes to tracked models in an outbox, in the same IndexedDB transaction as the write, and runs a worker that pushes those changes to your server and pulls the server's changes back. Writes made offline wait until the connection returns.

```bash
npm install @prisma-idb/sync-extension-idb
```

```ts
import { createManagedAutoSyncIdbClient, createSyncFetchHandlers } from "@prisma-idb/sync-extension-idb/client";
import { idbSyncExtension } from "@prisma-idb/sync-extension-idb/control";
import { contractSpace } from "./prisma/contract-space.generated";

const managedDb = createManagedAutoSyncIdbClient({ contractSpace, dbName: "my-app", extensions: [idbSyncExtension] });

const db = await managedDb.get();
const worker = db.createSyncWorker(
  createSyncFetchHandlers({
    pushUrl: "/api/sync/push",
    pullUrl: "/api/sync/pull",
  })
);
worker.on("error", (error) => {
  console.error("Sync failed:", error.message);
});
worker.start();
```

`createSyncFetchHandlers` sends the storage hash and throws `ContractMismatchError` automatically on HTTP 409. It supports custom `fetch`, `headers` and `credentials` options.

Custom handlers also receive `context.storageHash`. Send it to the server, which refuses a client on a different contract; throw `ContractMismatchError` from the handler on HTTP 409. See [Contract check](https://prisma-idb.dev/docs/prisma-8/sync/server#contract-check).

A custom transport that sends JSON must call `toWireEvent(context.contract, event)` for each event before it serializes the event. Handle encoding and serialization failures per event: return a permanent failure for that event and send the rest of the batch. If the event has a `groupId`, return the failure for every event with that `groupId` and send none of them. Otherwise the server applies only part of a local transaction. `createSyncFetchHandlers` with a custom `fetch` does all of this for you.

`trackedModels` defaults to `"*"`; pass model names to keep other writes local. Tracked models need keys that are unique across devices, such as `uuid()` or `cuid()`. Auto-incremented keys are rejected for tracked stores.

`db.on("outboxwrite", callback)` fires after commit, once per tracked IndexedDB write call. Bulk calls can report several entries. Nested or cascading ORM writes can produce several notifications. Rolled-back writes produce none.

`db.outbox.hasPending()` returns `Promise<boolean>`. `db.outbox.pendingCount()` returns `Promise<number>`. Pending events are unsynced and retryable, including those waiting for backoff. Synced events and permanent rejections are excluded.

`db.on("outboxchange", callback)` has no payload. Use it to refresh pending status after tracked appends or push successes and failures, including thrown requests and timeouts. It fires once after each tracked write or transaction commits; a bulk write or push-result batch emits once. Reads and rollbacks emit nothing. Low-level `markSynced` and `markFailed` calls also notify when used inside this client's `withTransaction` or `rawClient.withTransaction`. If IndexedDB has already committed a status change when the callback throws, the client still notifies subscribers and rethrows the callback error. Direct raw writes to the outbox store do not notify. Notifications belong to this client instance.

Contract mismatches emit only `worker.on("contractmismatch", callback)`, with `{ during: "push" | "pull" }`. They still set status to `"error"`, retry with backoff, and reject `forceSync()` with `ContractMismatchError`. They do not emit the `error` event.

`worker.status` and `statuschange` use lowercase values: `"idle"`, `"pushing"`, `"pulling"`, `"error"`, and `"stopped"`. The legacy generated worker uses uppercase statuses and a different status object. Keep lowercase comparisons when migrating to this package.

`worker.on("error", callback)` receives the thrown `Error` after the status becomes `"error"`. This includes push, pull, timeout, and cursor persistence failures, except contract mismatches. Error subclasses, stacks, and causes are preserved. A thrown value that is not an `Error` is wrapped with `String(value)` as its message and the original value as its `cause`. If string conversion throws, the message is `"Sync cycle failed"`. Listener exceptions are ignored so other subscribers still receive notifications and sync failures keep their original rejection. Each failed cycle emits once, including when concurrent callers share it. Failures that settle after `stop()` do not emit an error event.

Set `syncOnReconnect: true` to sync when the browser fires `online` or the page becomes visible. It defaults to `false`. Listeners attach on `start()` and detach on `stop()`. The `online` event also triggers sync while the page is hidden. Overlapping events share the active cycle. Outside a browser, this option has no effect.

`forceSync(options?: ForceSyncOptions)` starts a cycle immediately, skipping the scheduled loop wait. It respects pending events' retry delays by default. Set `overrideBackoff: true` to bypass those delays for the cycle it starts. `ForceSyncOptions` is exported from `@prisma-idb/sync-extension-idb/client`.

```ts
await worker.forceSync(); // Respect event retry delays (the default).
await worker.forceSync({ overrideBackoff: false }); // Same behavior.
await worker.forceSync({ overrideBackoff: true }); // Retry pending events now.
```

Concurrent calls join the active cycle without changing its options or starting another cycle. The override preserves event order, attempt counts and the `stalled` signal. It does not resend permanent rejections. Another retryable failure ends the push phase, and pulls stay blocked until pending events clear. Later cycles use the configured backoff again.

`forceSync()` reports failures through `error` or `contractmismatch` and sets status to `"error"`. Its promise still rejects with the original thrown value, so callers must handle that rejection. Successful cycles return the status to `"idle"`. Per-event server rejections are reported through `pushcompleted` and outbox errors; they do not emit a cycle error unless the cycle throws.

The worker automatically keeps the newest 100 successfully acknowledged outbox events per database, ordered by `createdAt` descending and event id descending for ties. It prunes before each cycle's first push, including idle cycles, and after each push-result batch in the same transaction as the results. Unsent and failed events keep their full payload and error, including permanent rejections. Version metadata is preserved. This cleanup applies only to the worker; direct calls to low-level outbox helpers such as `markSynced` do not prune history.

The server side uses [`@prisma-idb/sync-server`](https://www.npmjs.com/package/@prisma-idb/sync-server).

## Entry points

| Import                                   | Contains                                                                                                                                                                                              |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@prisma-idb/sync-extension-idb/client`  | `createSyncIdbClient`, `createAutoMigratingSyncIdbClient`, `createManagedAutoSyncIdbClient`, `createSyncWorker`, `createSyncFetchHandlers`, `ContractMismatchError`, `applyPull`, and outbox helpers. |
| `@prisma-idb/sync-extension-idb/control` | `idbSyncExtension`: the sync stores and their migrations, passed to `extensions`.                                                                                                                     |
| `@prisma-idb/sync-extension-idb/schemas` | Zod schemas for the push and pull wire formats. Safe to import on a server.                                                                                                                           |

`applyPull` validates decoded records and keys before opening a write transaction. Both its result and the worker's `pullcompleted` event include `validationFailed`, a subset of `skipped`, for corrupt records, keys or wire values. Valid rows still apply, and corrupt rows advance the pull cursor without changing their per-record version metadata. Extra fields and undeclared enum values are rejected; a newer server shape can require updating the client contract.

The `pullcompleted` event and `applyPull` result also include `changes: PullChange[]`: one `{ model, key, op }` per committed changelog entry, in page order. Keys are native IndexedDB values; compound keys follow the contract's field order. The operation matches the changelog, except revoked ownership is reported as `delete`. Skipped and rolled-back entries are excluded. A delete can cascade to related rows or set their foreign keys to null. Those side effects are not separate entries, so consumers should also invalidate queries for related models. Each page gets its own list, including an empty list when nothing applies. `PullChange` is exported from `/client`.

The pull cursor is persisted in `_idb_sync_meta` in the same IndexedDB database as application data. The `getCursor` and `setCursor` worker options have been removed. On sign-out, await `worker.stop()` before your managed client's `reset()`. Stopping waits for the active cycle to settle and suppresses subsequent cycle notifications. Resetting clears the cursor with the data.

**Breaking change:** the sync migration history is replaced by one baseline. Recreate existing browser databases before using this version. Resetting discards queued local edits, so sync them before upgrading when possible.

## Documentation

- [Sync tutorial](https://prisma-idb.dev/docs/prisma-8/sync)
- [Sync client reference](https://prisma-idb.dev/docs/prisma-8/sync/client)

## License

MIT

## Schema enums

Managed sync handles expose `managedDb.enums` synchronously, without opening IndexedDB. Its type and values match the opened client's `db.enums`, so enum access also works during server rendering.

Sync clients expose Prisma 8 runtime enum accessors through `db.enums`, shared with `db.rawClient.enums`. For the default PSL namespace, use `db.enums.unbound.Role.members.ADMIN` or `db.enums.unbound.Role.values`. Membership checks such as `Role.has(value)` narrow to the declared value union. Existing field types and string literals keep working.
