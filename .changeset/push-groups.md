---
"@prisma-idb/sync-extension-idb": patch
"@prisma-idb/sync-server-sql": patch
---

The server now applies all the rows one local transaction changed, or none of them.

- Before, if the server rejected a delete that cascaded on the client, the children stayed deleted and only the parent came back. Children changed by `SetNull` or `SetDefault` lost their reference the same way.
- **Behavior change:** one rejected row in a `createAll()`, a nested write or a `db.transaction()` now rejects all of its rows, as in PostgreSQL. The other events fail with `GROUP_REJECTED`.
- **What to do:** upgrade the server and the client packages. If you wrote your own `pushHandler`, send each event's `groupId`. If you lowered `maxBatchSize` on the server, set the worker's new `maxBatchSize` option to the same number.
- The sync extension has a new migration without operations. Edits that were queued before the upgrade are still applied one by one.
