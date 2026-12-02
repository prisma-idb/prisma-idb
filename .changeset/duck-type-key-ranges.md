---
"@prisma-idb/sync-extension-idb": patch
---

Sync now recognizes injected key ranges even when the environment has no global `IDBKeyRange`.

- **Affected operations.** The check applies to pulled cascades, tracked deletes and foreign-key reads before tracked updates.
- **Single keys.** Arrays and buffer views remain single keys even when they carry range-like properties. The same applies to `Date` and `ArrayBuffer` instances from the current realm.
