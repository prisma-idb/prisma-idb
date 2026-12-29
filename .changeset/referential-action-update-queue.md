---
"@prisma-idb/client-idb": patch
---

Queue `onUpdate` referential actions after an update writes its rows, following Postgres's statement order.

- **Write order.** An update writes the changed row before the child rows its `Cascade`, `SetNull` or `SetDefault` changes, and `updateAll()` writes every row before it runs any action. Each child row is written on its own.
- **Child foreign-key checks.** A child that an update's action writes has its changed foreign keys checked as on delete: once earlier queued actions have run, against its latest values.
- **Returned rows.** An update returns the row it wrote, as Postgres's `RETURNING` does. A self-referencing cascade shows in the store but not in the returned row; nested child writes still see the cascaded values.
- **`SetDefault` (behavior change).** An update-side `SetDefault` with no child rows no longer builds or checks its default. A default equal to the old referenced value now fails with the `Restrict` error, unless another row now holds that value.
- **`NoAction` (the default).** An update no longer fails when an earlier action of the same update gave another row the values the children reference, as Postgres's `NO ACTION` check allows. `Restrict` still fails.
- **Errors.** A primary-key change on a row that other rows reference now fails with the primary-key error instead of the `Restrict` error. The `Restrict` error on update now says that child records still reference the old values.
- **Known difference.** `SetNull` and `SetDefault` don't run the child's own `onUpdate` actions.
- **Sync limitation.** A child that `SetDefault` resets to a missing row, before a later action of the same update changes it again, still reaches the outbox as its own update, which the sync server rejects.
