---
"@prisma-idb/client-idb": patch
---

`SetDefault` now sets a nullable foreign key without a default to `null`, as Postgres does.

- Before, deleting or updating the parent failed with "no default is registered for that field".
- A required foreign key still needs a literal default.
