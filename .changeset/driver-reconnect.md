---
"@prisma-idb/driver-idb": patch
"@prisma-idb/target-idb": patch
---

A client whose connection another upgrade closed now reconnects, and a migration's blocked timeout no longer rejects a running upgrade or lets a timed-out one apply later.

- When another connection upgrades the database, the driver opens a new connection on its next query or transaction if the contract markers it last verified are unchanged. This covers two clients opened at once, where the second adds a sync space. Before, every later query failed with `IdbExecuteError: IDB store "..." not found`.
- If a verified marker changed, the `app` marker appeared, or a marker can't be read, the query rejects with `contract markers changed or can't be read. Create a client with the current contract.` The driver stays rejected, so create the client again.
- If the new connection fails to open for an ordinary IndexedDB reason, that query rejects and the next one tries again.
- A closed driver stays closed.
- If the driver sees its database deleted, while it is connected or while it reconnects, every later query rejects with `was deleted while the driver was disconnected`. The driver doesn't recreate an empty database. Before, a query after such a deletion failed with `IDB store "..." not found`.
- A deletion the driver can't see isn't detected. If another client deletes and recreates the database while this driver has no open connection, and the contract markers match, the driver reconnects to the new database.
- The 30-second blocked timeout stops once the upgrade starts. Before, a slow upgrade could still reject with "blocked" while it committed, so creating the auto-migrating client threw although the database had migrated. An upgrade whose blocked timeout already rejected no longer runs when it is unblocked later.
