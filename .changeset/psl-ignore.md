---
"@prisma-idb/family-idb": minor
---

PSL `@ignore` and `@@ignore` hide declarations from the IndexedDB client in every projection.

- **Scalars.** An `@ignore` scalar leaves the contract. A key, index, or relation that needs it fails with `IDB_IGNORED_FIELD_REFERENCED`, including a hidden relation. The same `Int`, `Float`, and `Decimal` literal default checks apply to ignored and excluded declarations.
- **Models.** An `@@ignore` model keeps its store, rows, foreign keys and referential actions. The client has no accessor for it, and its relations are hidden.
- **Primary key.** An `@@ignore` model doesn't need `@id` or `@@id`. Without one, IndexedDB generates each row's key. Every other model still needs `@id` or `@@id` and fails with `IDB_MISSING_ID` without one, even with `@unique`.
- **Relations.** Hidden relations still enforce their foreign keys and referential actions. Ignoring an owner also hides its matching backrelation. Ignoring only a backrelation leaves the owner accessible. A singular backrelation is left out when its field, its owner, or either model is ignored; a hidden parent-side entry keeps delete enforcement applying the owning relation's action.
- **Migration.** Changing only the visibility of a stored model or relation leaves its store unchanged and plans no migration operation.
- **TypeScript.** Use `ignored: true` on a model or relation. Set it on both directions of a relation when you want both hidden.
- **Shared SQL schemas.** SQL keeps ignored scalars, models and owning relations and rejects `@ignore` on list backrelations. Make ignored scalars optional or give them defaults so the server can insert rows the browser creates.
