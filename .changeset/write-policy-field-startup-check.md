---
"@prisma-idb/sync-server-sql": patch
---

`createSqlSyncAdapter` and `createSqlSync` now throw at construction when a write policy's `writableFields` lists a name that is not a field of its model in the server contract.

- Before, a misspelled field let the server start, and every push that wrote the intended field returned `write-policy-violation`. Now the server fails to start.
- Apps with a stale or misspelled field name in a policy fail to start after upgrading. Correct or remove the name in `writableFields` before you upgrade.
