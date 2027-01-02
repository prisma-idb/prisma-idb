---
"@prisma-idb/client-idb": patch
---

`select()` and `include()` now shape the rows that writes return, as in Prisma 8.

- Before, `create`, `createAll`, `updateFirst`, `updateAll`, `upsert`, `delete` and `deleteAll` ignored both calls and returned whole rows without relations. The return types now match too.
- The relations are read in the write's own transaction, so a failed read also undoes the write.
- If you call `select()` before a write and use other fields of the returned row, add those fields to `select()` or remove the call.
