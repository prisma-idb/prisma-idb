---
"@prisma-idb/target-idb": minor
"@prisma-idb/driver-idb": minor
"@prisma-idb/client-idb": minor
"@prisma-idb/sync-extension-idb": patch
---

An `@@ignore` model without `@id` or `@@id` now keeps its rows in a store with generated out-of-line keys.

- **Contract.** `keyPath` is optional on a store and on a model's `storage`. A store without one has `autoIncrement: true`, and migrations create it.
- **Migration.** Adding or removing `@id` on such a model changes its store's key, which IndexedDB can't alter. `migration plan` reports a `storeKeyChange` conflict instead of throwing, so write a migration that drops and re-creates the store.
- **Client.** Foreign-key checks and `onDelete` and `onUpdate` actions reach the rows of such a model. `getKeyPath` returns `undefined` for it.
- **Driver.** A row read from a store without a key path carries its key under the exported `OUT_OF_LINE_KEY` symbol, which IndexedDB never stores.
- **Sync.** Sync never sends these rows. It refuses pulled data and rejected events for such a model.
