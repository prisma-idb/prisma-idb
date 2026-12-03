---
"@prisma-idb/target-idb": minor
"@prisma-idb/family-idb": minor
---

`prisma-idb migration plan` now accepts upstream's `--rename`, `--backfill` and `--convert` statements.

- `--rename Model.old:Model.new` moves a renamed field's values (planned as `renameFields`) instead of dropping the field and adding a new one. Repeat it for several renames.
- `--backfill Model.field` and `--convert Model.field` leave a placeholder for you to fill when the model keeps its existing store. Omit `--backfill` for a new required field with a supported literal default, because that default fills existing records.
- Planning refuses a statement that names a missing model or field, a primary-key field, a model that moves to another store, a repeated rename source or destination, or a model rename, namespace, enum value or value object.
- New and changed indexes on a rewritten store are built after the rewrite, so a unique index checks the transformed values.
