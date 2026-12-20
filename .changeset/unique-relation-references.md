---
"@prisma-idb/family-idb": patch
---

Contract emission rejects a relation that references parent fields that aren't unique.

A relation must reference the parent's primary key, or fields that one unique index covers exactly, as a Postgres foreign key must. Before, such a contract was accepted, and a referential action applied to every child that matched the old value, including children of another parent with the same value.

- **Breaking.** Emission now fails with `IDB_NON_UNIQUE_RELATION_REFERENCE` on the relation that holds the foreign key, or on a `"1:N"` relation when it has no matching to-one relation. Add `@unique` or `@@unique([...])` in PSL, or `unique: true` on a TypeScript index, or reference the primary key.
- **What counts.** The fields of the unique index can be listed in any order. A wider unique index or a `multiEntry` index doesn't count.
- **Existing data.** A new unique index fails to build in a browser whose store already holds duplicate values, and the client can't open that database. Make the values distinct in an earlier release, or reference the primary key instead.
