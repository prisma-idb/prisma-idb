---
"@prisma-idb/client-idb": patch
---

Referential actions and nested `disconnect()` leave child rows alone when the parent's referenced key contains a null field.
