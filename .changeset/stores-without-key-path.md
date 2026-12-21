---
"@prisma-idb/target-idb": minor
"@prisma-idb/driver-idb": minor
"@prisma-idb/family-idb": minor
"@prisma-idb/client-idb": minor
"@prisma-idb/sync-extension-idb": patch
---

The runtime supports an ignored model whose store has no key path and generates its keys out of line.

- **Contract.** `keyPath` is optional on a store and on a model's `storage`. Validation accepts a store without one only with `autoIncrement: true`, and only for an ignored model. Migrations create such a store, and schema verification and `migration preflight` compare it.
- **Emitted types.** The emitted store type and model storage type have no `keyPath` for such a model.
- **Migration.** IndexedDB can't change a store's key path or `autoIncrement` flag. `migration plan` now reports a `storeKeyChange` conflict for any store whose key changes, instead of throwing. Write a migration that drops and re-creates the store.
- **Driver.** A row read from a store without a key path carries its key under the exported `OUT_OF_LINE_KEY` symbol, which IndexedDB never stores.
- **Client.** `getKeyPath` returns `undefined` for such a model, and `extractKeyFromRow` reads the row's `OUT_OF_LINE_KEY`, so foreign-key checks and referential actions reach its rows.
- **Sync.** Sync never sends these rows, and it skips pulled changes for such a model as for any ignored model.
