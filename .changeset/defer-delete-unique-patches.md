---
"@prisma-idb/client-idb": patch
"@prisma-idb/driver-idb": patch
---

Defer delete-side child patches whose unique-index entries are held by rows removed or patched in the same statement.

- **Unique-index release on `SetDefault`.** A row removed or updated by the same delete statement no longer causes a false `ConstraintError` when a surviving child resets to its unique value.
- **Rollback under `fake-indexeddb`.** When a write inside a transaction scope fails, `fake-indexeddb` no longer throws a second `ConstraintError` while it undoes a delete. Browsers roll back as before.
