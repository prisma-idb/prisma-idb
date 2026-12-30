---
"@prisma-idb/sync-extension-idb": patch
---

A sync client created with its own `keyRange` can now track deletes when there is no global `IDBKeyRange`.

- Before, a tracked delete failed with `IDBKeyRange is not defined`, for example in Node with an injected IndexedDB.
