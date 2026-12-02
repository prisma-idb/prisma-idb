---
"@prisma-idb/client-idb": patch
"@prisma-idb/sync-extension-idb": patch
---

After a delete or update lands, the client checks every foreign key its referential actions changed, and rolls back the whole write if one points at no row.

- Overlapping compound foreign keys, such as two keys that share a tenant ID, are checked too.
- A pulled delete that fails the check halts the pull and leaves the local rows as they were.
