---
"@prisma-idb/client-idb": patch
---

A predicate on an unknown field throws `Model "<Model>" has no field "<field>"` in `where()`, a unique `upsert()` lookup, and criteria used by nested relation writes. The query builder copies callback filter nodes so later edits to the original nodes cannot change which fields it tests.

**Breaking:** Nested writes require a non-empty filter for each criterion they use. For N:1 relations, `disconnect()` ignores the criteria in a non-empty list and clears the foreign key, while `connect()` uses and validates only the first criterion. For 1:N relations, `disconnect()` without an argument detaches all related rows.
