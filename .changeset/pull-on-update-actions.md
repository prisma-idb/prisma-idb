---
"@prisma-idb/client-idb": patch
"@prisma-idb/sync-extension-idb": patch
---

A pulled update now runs the `onUpdate` actions of the foreign keys that reference the row.

- Before, if another device changed a unique field that other rows reference, those rows kept the old value on every other device and pointed at no row.
- The server has already accepted the change, so a local row that still references the old value never blocks the pull.

A device can still miss the change to a child row in these cases:

- It syncs the child but not its parent.
- The field was changed and changed back before the device pulled.
- An action conflicts with a local row whose own change comes later in the same pull. None of the actions for that update run.

An edit queued before the pull still sends the old value. If it creates a child or sets its foreign key, the server rejects it, as it did before.
