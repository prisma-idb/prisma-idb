---
"@prisma-idb/sync-extension-idb": minor
"@prisma-idb/sync-server": minor
---

Rows from `@@ignore` models stay in IndexedDB.

- **Browser.** The outbox skips ignored rows, including when `trackedModels` lists them or a cascade changes them.
- **Server.** Pushes for ignored models fail as unknown, and an ignored root fails at startup.
- **Ownership.** An ignored owning relation can still provide an ownership path when the server contract retains it.
