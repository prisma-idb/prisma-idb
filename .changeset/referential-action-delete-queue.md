---
"@prisma-idb/client-idb": patch
"@prisma-idb/sync-extension-idb": patch
---

Queue `onDelete` referential actions in Postgres's statement order, treating all rows removed by one delete as deleted together.

- **FIFO cascades.** Rows a cascade reaches have their own actions run after everything already queued, rather than finishing each subtree first.
- **Rows deleted together.** A row that the same delete removes no longer blocks it. `deleteAll()` can delete a self-referencing tree with the default `Restrict`, and rows that reference each other are deleted together. The sync server can't replay the delete of such a cycle one event at a time.
- **Sync order.** Deleted rows leave their stores children first, so the outbox holds a child's delete before its parent's. A child that `SetDefault` resets to a missing row, before a later action of the same delete removes or changes it again, still reaches the outbox as its own update, which the sync server rejects.
- **Child foreign-key checks.** After `SetNull` or `SetDefault` writes a child, the foreign keys whose values changed are checked once earlier queued actions have run. The check uses the child's latest values and is skipped if a later action deletes the child.
- **`SetDefault` (behavior change).** A delete-side `SetDefault` with no child rows no longer builds or checks its default. A default equal to the deleted row's own value now fails with the `Restrict` error.
- **Known differences.** When one delete changes a child twice, Postgres checks all of its foreign keys, and the client checks only the changed ones. `SetNull` and `SetDefault` still don't run the child's own `onUpdate` actions, which Postgres runs when another row references the changed foreign key.
