---
"@prisma-idb/client-idb": patch
"@prisma-idb/sync-extension-idb": patch
---

`SetDefault` now checks the resulting foreign key after the triggering write, so a default that the write itself makes valid no longer fails.

- Updating a parent's key to the child's default value works.
- A write with no matching children no longer fails because the foreign-key field has no default.
- A default that points at no row rolls back an ORM write or a pulled delete.
