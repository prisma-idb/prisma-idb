---
"@prisma-idb/family-idb": minor
---

PSL `@ignore` and `@@ignore` hide declarations from the IndexedDB client in every projection.

- **Scalars.** An `@ignore` scalar leaves the contract. A key, index, or relation that needs it fails with `IDB_IGNORED_FIELD_REFERENCED`, including a hidden relation. The same `Int`, `Float`, and `Decimal` literal default checks apply to ignored and excluded declarations.
- **Models.** An `@@ignore` model keeps its store, rows, foreign keys and referential actions. The client has no accessor for it, and its relations are hidden. Without `@id` or `@@id`, IndexedDB generates each row's key. Its fields are checked like any other model's, so a type IndexedDB can't store, such as `Unsupported(...)`, fails unless that field is `@ignore`.
- **Relations.** Hidden relations still enforce their foreign keys and referential actions. Ignoring an owner also hides its matching backrelation. Ignoring only a backrelation leaves the owner accessible. A singular backrelation is accepted when its field, its owner, or either model is ignored. When it pairs with an owning relation, it stays in the contract as a hidden relation, so delete enforcement applies the owning relation's action.
- **Server-only models.** The client projection accepts an `@ignore` field in a key, index or relation of an `@@idb.exclude` model. It also drops a to-one backrelation to an excluded model, with a warning, instead of failing.
- **Migration.** Changing only the visibility of a stored model or relation leaves its store unchanged and plans no migration operation.
- **TypeScript.** Use `ignored: true` on a model or relation. Set it on both directions of a relation when you want both hidden.
- **Shared SQL schemas.** SQL keeps ignored scalars, models and owning relations and rejects `@ignore` on list backrelations. Make ignored scalars optional or give them defaults so the server can insert rows the browser creates.
