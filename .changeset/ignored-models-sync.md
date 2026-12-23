---
"@prisma-idb/sync-extension-idb": minor
"@prisma-idb/sync-server": minor
"@prisma-idb/sync-server-sql": minor
---

Rows from `@@ignore` models stay in IndexedDB.

- **Browser.** The outbox skips new writes to ignored rows, including when `trackedModels` lists them or a cascade changes them. Events queued before a model became `@@ignore` are still pushed, and the server rejects them as unknown. The browser keeps its local row when that happens, instead of replacing it with the server's answer.
- **Server.** Pushes for ignored models fail as unknown, and an ignored root fails at startup.
- **SQL sync server.** `applyPush` and `applyPushEvent` reject an event for a model that doesn't sync as unknown before they check write policies or read the payload. A policy left on that model or a malformed payload no longer replaces that reason, and the rest of an `applyPush` batch still applies. The `createSqlSync` startup key check skips models that never sync, such as server-only and `@@ignore` models.
- **Ownership.** An ignored owning relation can still provide an ownership path when the server contract retains it. A client model whose only path to the root runs through an ignored model's rows fails at startup, because those rows never sync, so the browser can't push the parent rows that authorize it. A synced model can still reference an ignored model, but the parent row must exist on the server for creates and updates to pass.
- **Pull.** `pull` marks a change to a model the client doesn't sync with `validationError: "UNKNOWN_MODEL"` and omits `record`, instead of sending `record: null`. `applyPull` skips it, so a browser still running a contract where the model wasn't ignored keeps its rows. Older `sync-extension-idb` versions reject pages that carry the marker, so update clients before the server.
- **Rows already synced.** Adding `@@ignore` to a synced model leaves its rows on each device, and pulls no longer delete them when the user loses access. Use `@@idb.exclude` to remove the data.
- **Inherited names.** `applyPull` skips a change whose model or store name matches an inherited object property, such as `toString`, instead of treating it as a model it can apply.
- **`isSyncedModel`.** `SyncServer` has a new `isSyncedModel(model)` method. It returns whether the model is in the client contract and isn't `@@ignore`.
