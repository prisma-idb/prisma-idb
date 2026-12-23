---
"@prisma-idb/family-idb": minor
---

PSL `@ignore` and `@@ignore` omit fields and models from every IndexedDB contract projection.

- **Literal defaults.** The same `Int`, `Float`, and `Decimal` checks apply to ignored and excluded declarations.
- **Relations to ignored models.** The relation is omitted automatically and its foreign-key scalars stay.
- **Ignored relation owners.** The owner and its matching backrelation are omitted. The foreign-key scalars stay as plain fields.
- **Ignored backrelations.** The owning relation and its foreign-key checks stay.
- **Keys, indexes and retained relations.** A reference to an ignored field fails with `IDB_IGNORED_FIELD_REFERENCED`.
- **Shared SQL schemas.** The SQL family keeps ignored scalars and models and rejects `@ignore` on list backrelations. Make each ignored scalar optional or give it a default so the server can insert rows the browser creates.
