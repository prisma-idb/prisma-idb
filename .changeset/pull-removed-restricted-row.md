---
"@prisma-idb/client-idb": patch
"@prisma-idb/sync-extension-idb": patch
---

A pull no longer gets stuck on a row that the server changed and then deleted while a local child still blocks its removal.

- Before, a `Restrict` or `NoAction` child, or a `SetNull` or `SetDefault` that couldn't be applied, blocked the removal, so the pull halted before it reached the change that deletes the child. Every later pull halted at the same row.
- The same happened when the user lost access to a parent row. The parent is now removed, and a child that blocked it stays with its foreign key.
- A pulled `delete` still halts when a local `Restrict` or `NoAction` child references the row.
