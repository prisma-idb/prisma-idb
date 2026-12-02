---
"@prisma-idb/sync-extension-idb": patch
---

Pulls now respect unsent local edits on rows whose primary key is or contains `Bytes`.

- **Pending status.** Local writes and pulls use the same base64 key representation to find the row's sync metadata.
- **Breaking upgrade.** A pull can miss pending edits stored under the old metadata ID and overwrite the local row. Push pending changes before upgrading, or clear the local database if you can discard its contents.
