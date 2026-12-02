---
"@prisma-idb/sync-extension-idb": minor
---

The outbox now queues tracked writes in commit order across reloads, tabs and clock changes.

- **Existing events** go first, in timestamp order.
- **Multiple tabs** read the same queue order. Each worker runs one push cycle at a time, and workers in separate tabs can push concurrently.
- **Automatic migrations** add the order store the next time you open the database with `createAutoMigratingSyncIdbClient`.
- **Manual migrations** must include the sync extension's migration before you open `createSyncIdbClient`. If the store is missing, tracked writes and pushes report which store to add and how to apply the migration.
