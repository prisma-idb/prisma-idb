---
"@prisma-idb/client-idb": patch
---

A referential action now writes the changed parent row before the children it rewrites, so a sync push never sends a child that points at a key the server doesn't have yet.

- **Updates:** `update()`, nested updates and bulk updates write the row first, then run `onUpdate` `Cascade`, `SetNull` and `SetDefault` on its children.
- **Deletes:** `SetNull` and `SetDefault` write each child before running that child's own `onUpdate` actions.
- **Checks:** `Restrict` and uniqueness checks still run before the row is written, so a rejected change leaves every row untouched.
- **Sync:** before, the server could reject the child event and reconcile the child back to a key that no longer existed.
