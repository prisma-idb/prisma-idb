---
"@prisma-idb/sync-server": patch
---

The server validators accept PostgreSQL timestamps stored without a time zone and represented as JavaScript `Date` values, including list elements.
