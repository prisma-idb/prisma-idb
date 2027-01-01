---
"@prisma-idb/sync-server": patch
"@prisma-idb/sync-server-sql": patch
"@prisma-idb/sync-extension-idb": patch
"@prisma-idb/driver-idb": patch
---

The server now rejects an old offline edit when another device has changed the row since.

- Before, a device that came back after a month overwrote everything other devices had written to the same row. Now its edit fails with `STALE_WRITE`, and the client takes the server's row.
- Rows are compared as a whole. Two devices that change different fields of one row also conflict.
- **What to do:** the server contract has a new `SyncRowVersion` table. Emit the server contract again and migrate the database before you deploy the new server package.
- If you wrote your own push route, pass the request's `deviceId` and each event's `baseVersion` to `applyPush`. If you wrote your own `pushHandler`, send `context.deviceId` and each event's `baseVersion`, and return each result's `version`.
- Older clients still work, without this protection. The sync extension has a new migration without operations.
- `driver-idb`: `add` and `put` plans take `copyFrom`, which fills fields from another record in the same transaction.
