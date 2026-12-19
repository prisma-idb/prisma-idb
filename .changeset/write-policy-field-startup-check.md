---
"@prisma-idb/sync-server-sql": patch
---

`createSqlSyncAdapter` and `createSqlSync` now throw at construction when a write policy's `writableFields` lists a name that is not a field of its model in the server contract.

A misspelled field used to fail closed without any signal: writes to the intended field were rejected with `write-policy-violation`. Apps with a stale or misspelled field name in a policy will now fail to start until it is fixed.
