---
"@prisma-idb/runtime-idb": patch
"@prisma-idb/client-idb": patch
"@prisma-idb/sync-extension-idb": patch
"@prisma-idb/driver-idb": patch
---

Clients now check the database's contract marker before their first query or transaction, as Prisma 8's SQL runtime does, and warn when it is missing or names another contract.

- A missing marker logs `CONTRACT.MARKER_MISSING`, a marker for another contract logs `CONTRACT.MARKER_MISMATCH`, and a marker the client can't read logs `CONTRACT.MARKER_UNREADABLE`. Warnings go to `console.warn`, and the operation still runs.
- When the driver reconnects after another connection upgraded the database, the next query or transaction checks the marker again. If the driver refuses to reconnect because a contract marker changed or can't be read, the check logs `CONTRACT.MARKER_UNREADABLE` and the operation also fails with the driver's error.
- The check runs before a middleware can answer a query from its cache.
- `createIdbClient` and `createSyncIdbClient` also warn on a database that you migrated without prisma-idb. Auto-migrating clients write the marker first, so they warn only after another tab migrates the database to a different contract. Pass `verifyMarker: false` to `createIdbClient`, `createSyncIdbClient` or `createIdbRuntime` to skip the check.
- The check compares the `"app"` marker. Extension spaces, such as the sync stores, keep their own marker rows and aren't compared.
