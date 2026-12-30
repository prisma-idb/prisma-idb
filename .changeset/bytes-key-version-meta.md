---
"@prisma-idb/sync-extension-idb": patch
---

A pull no longer overwrites an unsent edit on a row whose primary key is or contains `Bytes`.

- Before, a local write and a pull recorded the row's sync state under two different ids, so the pull never saw that an edit was waiting.
- Edits of these rows that were already queued before you upgrade stay unprotected until they are pushed.
