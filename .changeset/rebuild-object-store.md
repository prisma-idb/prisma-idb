---
"@prisma-idb/target-idb": patch
---

Hand-written migrations can now change a store's key path or auto-increment setting without losing its rows, with `rebuildObjectStoreOp`.

- `rebuildObjectStoreOp("todos", { keyPath: "seq", autoIncrement: true, orderBy: "createdAt" })` copies every row into a store with the new key and keeps the indexes. Rows are numbered in `orderBy` order.
- The upgrade aborts and keeps the old data if a row has no valid value for the new key or for `orderBy`, or if two rows have the same key.
- `migration plan` still refuses a key change. Its error now names this operation and `prisma-idb migration new`, which creates the migration to write it in.
- Don't use it on the store of a synced model. Edits waiting to be sent still use the old key.
