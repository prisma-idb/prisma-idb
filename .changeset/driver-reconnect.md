---
"@prisma-idb/driver-idb": patch
"@prisma-idb/target-idb": patch
---

A client whose connection another upgrade closed now reconnects, and a blocked migration no longer fails or applies late.

- When another connection upgrades the database, the driver opens a new connection on its next query or transaction if the contract markers it last verified are unchanged. This covers two clients opened at once, where the second adds a sync space. Before, every later query failed with `IdbExecuteError: IDB store "..." not found`.
- If a marker changed, the next query rejects with `contract markers changed. Create a client with the current contract.` Create the client again with the current contract.
- A closed driver stays closed, and a driver whose database was deleted rejects instead of recreating an empty database.
- The 30-second blocked timeout stops once the upgrade starts. Before, a slow upgrade could still reject with "blocked" while it committed, so creating the auto-migrating client threw although the database had migrated.
- An upgrade whose blocked timeout already rejected no longer runs when it is unblocked later.
