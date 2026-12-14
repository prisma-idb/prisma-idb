---
"@prisma-idb/client-idb": patch
---

Nested `disconnect()` no longer touches child rows when the parent's referenced key contains a null field. Before, a null key component matched children carrying the same null, and `disconnect()` set their foreign keys to null, detaching rows that were never attached to the parent.
