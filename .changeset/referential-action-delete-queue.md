---
"@prisma-idb/client-idb": patch
---

Queue `onDelete` referential actions in Postgres's statement order, treating all rows removed by one delete as deleted together.

- **FIFO cascades.** Rows a cascade reaches have their own actions run after everything already queued, rather than finishing each subtree first.
- **Rows deleted together.** A row that the same delete removes no longer blocks it. `deleteAll()` can delete a self-referencing tree with the default `Restrict`, and rows that reference each other are deleted together.
- **Sync order.** Deleted rows leave their stores children first, so the outbox holds a child's delete before its parent's. `SetNull` and `SetDefault` write each child row on its own, and don't run the child's own `onUpdate` actions.
- **`SetDefault` (behavior change).** A delete-side `SetDefault` with no child rows no longer builds or checks its default, and leaves out rows the same delete removes.
