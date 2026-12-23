---
"@prisma-idb/sync-extension-idb": patch
---

Rows of `@@ignore` models sync like any other model's.

- **Pull.** `applyPull` applies changes to `@@ignore` models, although the client has no accessor for them.
- **Models that shouldn't sync.** Add `@@idb.exclude` to keep a model off the browser. `@@ignore` only hides it from the client API.
