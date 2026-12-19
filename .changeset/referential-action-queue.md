---
"@prisma-idb/client-idb": patch
---

Referential actions run in the order Postgres runs them for one statement, so a delete or update that Postgres accepts or rejects does the same on the client.

- **Order.** A row's actions run by child table name, then in the order the child's relations are declared. The rows a cascade reaches have their own actions run after everything already queued. Before, each cascade finished its whole subtree first, which could reject a delete that Postgres accepts.
- **Rows deleted together.** A row that the same delete removes no longer blocks it. `deleteAll()` can delete a whole self-referencing tree with the default `Restrict`, and rows that reference each other are deleted together.
- **Sync order.** Deleted rows are removed children first, so the outbox holds a child's delete before its parent's. An update now writes the changed row before the child rows its `Cascade`, `SetNull` or `SetDefault` changes, and `updateAll()` writes every row before it runs any action. `SetNull`, `SetDefault` and `Cascade` updates write each child row on its own, so sync fires one `outboxwrite` notification per child row.
- **`SetDefault` (behavior change).** An action with no child rows no longer checks its default, as in Postgres. The default is checked after the actions queued before it, and leaves out rows the same delete removes.
- **Returned rows.** An update returns the row it wrote, as Postgres's `RETURNING` does. A cascade that changes the same row again, through a self-relation, shows in the store but not in the returned row.
- **Errors.** A primary key change on a row that other rows reference now fails with the primary-key error instead of the `Restrict` error.
