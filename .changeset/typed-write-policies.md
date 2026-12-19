---
"@prisma-idb/sync-server-sql": minor
---

`createSqlSync` and `createSqlSyncAdapter` now check `writePolicies` against the contract types, and `createSqlSync` also checks `rootModel`.

- With emitted contract types, each `writePolicies` key must be a model in the client contract, and each `writableFields` entry must be a field of that model. In an inline object, a misspelled name no longer compiles. A model that exists only on the server also fails in `createSqlSync`, and in `createSqlSyncAdapter` when you pass a typed client `syncServer`.
- `createSqlSync` requires `rootModel` to name a model in both contracts.
- `createSqlSyncAdapter` reads the client contract type from `syncServer`. Without `syncServer`, policies use the server contract's names.
- If you declare policies in a separate variable, add `satisfies ModelWritePolicies<typeof clientContract>` to the declaration. TypeScript doesn't check extra keys on a separate variable otherwise. A policy annotated as `ModelWritePolicy` now fails to compile against a typed contract, because its fields widen to `string`; use `satisfies` instead of the annotation.
- Contracts typed as the plain `SyncServerContract` still accept any string. Adapter construction still throws when a policy names a model absent from the server contract, or lists a `writableFields` entry that is not a field of its model.
