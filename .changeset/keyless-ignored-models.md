---
"@prisma-idb/family-idb": minor
"@prisma-idb/sync-server": patch
"@prisma-idb/sync-server-sql": patch
---

An `@@ignore` model without `@id` or `@@id` is now accepted, as upstream Prisma accepts it. Its store has no key path, and IndexedDB generates each row's key.

- **PSL.** A model that isn't `@@ignore` still fails with `IDB_MISSING_ID` without `@id` or `@@id`, even with `@unique`. An empty `@@id([])` fails with `IDB_INVALID_ID`, whether or not the model is `@@ignore`.
- **TypeScript.** A model may omit `key` only with `ignored: true`. The `ModelDef` type requires `key` otherwise. An empty `key: []` fails with `IDB_INVALID_ID`.
- **Changing the key.** Adding or removing `@id` on a keyless `@@ignore` model is a `storeKeyChange` conflict in `migration plan`. Removing `@@ignore` from it fails with `IDB_MISSING_ID`.
- **Sync server.** A synced model's ownership path can't run through a keyless `@@ignore` model, because the server checks each parent on the path by its key. With the default `getKeyField`, pushes for that model fail, and so do pull pages that carry its changes. The error names the ignored model and the reason, instead of asking for a `getKeyField` option.
- **SQL sync server.** `sqlGetKeyField` reports a table with no primary key as missing one, instead of calling it a compound key. `createSqlSync` fails at startup with that error when such a model is on a synced model's ownership path.
