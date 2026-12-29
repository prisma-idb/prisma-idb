---
"@prisma-idb/client-idb": patch
"@prisma-idb/driver-idb": patch
"@prisma-idb/target-idb": patch
---

A delete-side `SetDefault` can take a unique value that another row removed by the same delete holds, as in Postgres.

- **Freed values.** The holding row leaves its store early, after the rows that reference it, so the child's update doesn't fail with a `ConstraintError`. Removing a node from a linked list whose unique `prevId` resets to a default works. Decimal values match by number, so a row holding `"1.00"` frees the value `1`. `-0` and `0` also count as the same value.
- **Known difference.** When a row still references the holding row, or a deleted row below it, through an action that hasn't run yet, the delete fails with an error that names the row whose references you need to change or delete first. Postgres accepts some of these deletes, for example when a `SetNull` action or a `Cascade` handles that reference.
- **Rollback under `fake-indexeddb`.** When a write inside a transaction scope fails after an earlier write, `fake-indexeddb` no longer throws a second, unhandled `ConstraintError` while it undoes the transaction. Browsers roll back as before.
