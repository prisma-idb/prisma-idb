---
"@prisma-idb/sync-server": minor
---

`createSyncServer` now checks `rootModel` against the contract types, so a wrong root model is a type error instead of a startup error.

- With emitted contract types, `rootModel` must name a model in both the server contract and the client contract. A misspelled name, or a model that exists only on the server, no longer compiles.
- Contracts typed as the plain `Contract` or `SyncServerContract` still accept any string, and the startup check still throws for an unknown root model.
- `SyncServer` now takes the client contract type as an optional type parameter, so code that receives a sync server can read its client model names.
- New exported types `SyncModelName`, `SyncFieldName`, `SyncRootModelName` and `SyncModelsOf` give the model and field names of a contract type.
