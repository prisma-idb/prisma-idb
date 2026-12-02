---
"@prisma-idb/sync-extension-idb": patch
---

A pulled delete or ownership revocation now discards unsent edits for rows it deletes by cascade in the same transaction.

- **Pending status.** Discarded edits stop counting as pending. The client emits `outboxchange` after commit.
- **Local moves.** If an unsent update moved a row onto the deleted parent, all the row's edits stay queued so a later push can reconcile the row. This also works with unique, compound and Decimal references.
- **Repeated keys.** Tracked updates record previous foreign-key values when the patch includes them. The client uses those values to tell a move from a patch that repeats the current key.
- **Decimal primary keys.** A cascading pull delete scans version metadata once when it needs to match Decimal keys.
- **Recovery.** You can inspect, recover or delete the discarded events. The worker keeps them for you.
