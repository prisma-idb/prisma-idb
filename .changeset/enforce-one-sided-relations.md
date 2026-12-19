---
"@prisma-idb/client-idb": patch
---

The client enforces referential actions on every many-to-one foreign key, including ones whose parent model omits the inverse relation, as Postgres does.

- **One-sided relations (behavior change).** Before, deleting a parent or changing a field its children reference succeeded when the parent declared no inverse, and left the children's foreign keys dangling. In PSL this covers every one-to-one relation, which is declared only on the side that holds the foreign key, and every back-relation removed with `@ignore`. Now the default `Restrict` action rejects the change while children reference the row. Remove or update those children first, or declare `onDelete`/`onUpdate` as `Cascade`, `SetNull` or `SetDefault`.
- **Error names.** An error names the parent's relation when the parent declares it, and `Child.relation` when it doesn't.
- **Compound inverses and aliases.** A parent relation that lists a compound join's field pairs in another order still counts as the inverse. Every parent relation that describes the same join takes the foreign key's action.
- **One-to-one relations in TypeScript.** Only an `"N:1"` relation holds a foreign key. A `"1:1"` relation declared on the child alone isn't enforced; declare it as `"N:1"` instead.
