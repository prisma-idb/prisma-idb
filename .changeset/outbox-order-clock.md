---
"@prisma-idb/driver-idb": patch
"@prisma-idb/sync-extension-idb": patch
---

Queued edits are pushed in the order they were written, even if the device clock moves back.

- Before, a clock that moved back between page loads or tabs could send an edit ahead of the one it depends on, such as a todo before its board. The server then rejected it for good.
- Each tracked write now does one extra indexed read of the outbox. Existing databases need no migration.
