---
"@prisma-idb/client-idb": patch
"@prisma-idb/sync-extension-idb": patch
---

The client enforces referential actions on every many-to-one foreign key, including ones whose parent model omits the inverse relation, as Postgres does.

- **One-sided relations (behavior change).** Before, deleting a parent or changing a field its children reference succeeded when the parent declared no inverse, and left the children's foreign keys dangling. In PSL this covers a one-to-one relation declared only on the side that holds the foreign key. Now the default `NoAction` rejects the change while children reference the row. Remove or update those children first, or declare `onDelete`/`onUpdate` as `Cascade`, `SetNull` or `SetDefault`.
- **Error names.** An error names the parent's relation when the parent declares it, and `Child.relation` when it doesn't.
- **Compound inverses and aliases.** A parent relation that lists a compound join's field pairs in another order still counts as the inverse. Every parent relation that describes the same join takes the foreign key's action.
- **One-to-one relations in TypeScript.** Actions come from the `"N:1"` relation that holds the foreign key. Declare that side of a one-to-one as `"N:1"`; the parent's `"1:1"` relation only names the errors.
- **Nested connect and disconnect through a one-to-one.** Connecting or disconnecting a child through the parent's `"1:1"` relation runs the child's own `onUpdate` actions, also inside a `db.transaction()` that opens only the parent. Before, it could fail with "store not found" when the relation joined on a unique field other than the parent's primary key.
- **Nested writes to a relation the row itself holds.** Updating a row with `connect()`, `create()` or `disconnect()` on its own foreign key runs the `onUpdate` actions of rows that reference that foreign key. Before, the update failed with "store not found".
- **Nested writes inside `db.transaction()`.** A nested write to a child that has another parent no longer fails when the callback opens only the first parent. For example, `db.transaction(["users"], …)` can connect a post that also belongs to a category.
- **Pulled deletes.** A pulled delete runs the referential actions of one-sided foreign keys too, and stops the pull when the default `NoAction` rejects it.
