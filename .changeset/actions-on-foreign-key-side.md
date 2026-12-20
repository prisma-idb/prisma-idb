---
"@prisma-idb/client-idb": patch
"@prisma-idb/family-idb": patch
"@prisma-idb/target-idb": patch
---

Only the relation that holds the foreign key can declare referential actions, as in Prisma.

- **TypeScript (breaking).** `onDelete` and `onUpdate` are allowed only on a `"N:1"` relation. The `RelationDef` type rejects them on `"1:N"` and `"1:1"`, and contract validation reports `IDB_RELATION_ACTION_NOT_ON_FOREIGN_KEY`. Move each action to the child's `"N:1"` relation, and add that relation if it is missing. For a one-to-one relation, declare the side that holds the foreign key as `"N:1"`.
- **PSL back-relation lists (breaking).** `posts Post[] @relation(onDelete: Cascade)` fails with `IDB_RELATION_ACTION_NOT_ON_FOREIGN_KEY`, and `fields` or `references` on a list fails with `IDB_INVALID_RELATION`. Before, they were dropped without a warning.
- **Removed diagnostic.** `IDB_CONFLICTING_RELATION_ACTIONS` is gone, because only one side can declare an action.
- **Contract format (breaking).** Model storage lists every `"N:1"` relation and its actions in `storage.foreignKeys`, in declaration order. It replaces the `storage.relations` map, and `IdbForeignKeyStorage` replaces `IdbRelationStorage`. Re-emit contracts: the client ignores actions in a `contract.json` emitted by an older version and applies `Restrict`.
