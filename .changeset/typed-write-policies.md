---
"@prisma-idb/sync-server-sql": minor
---

`createSqlSync` and `createSqlSyncAdapter` now check `rootModel` and `writePolicies` against the contract types, so a wrong model or field name is a type error.

- With emitted contract types, each `writePolicies` key must be a model in the client contract, and each `writableFields` entry must be a field of that model. A misspelled name, or a model that exists only on the server, no longer compiles.
- `createSqlSync` also requires `rootModel` to name a model in both contracts.
- `createSqlSyncAdapter` reads the client contract type from `syncServer`. Without `syncServer`, policies use the server contract's names.
- Contracts typed as the plain `SyncServerContract` still accept any string, and adapter construction still throws when a policy names a model absent from the server contract.
- `ModelWritePolicies` and `ModelWritePolicy` take optional type parameters for the client contract and the field names.
