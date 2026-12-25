---
"@prisma-idb/client-idb": patch
---

Nested `disconnect()` no longer touches child rows when the parent's referenced key contains a null field.

A null key field matches no child, as in SQL. Before, a null component matched children that carried the same null, and `disconnect()` set their foreign keys to null, detaching rows that were never attached to the parent.
