---
"@prisma-idb/sync-extension-idb": patch
---

The sync worker reuses one outbox scan to check for other pending edits while recording a batch of push results.

- **Manual status updates.** When `markSynced` or `markFailed` checks whether a row is still pending, it reads the current outbox. If you queue an edit between two calls, that edit keeps the row pending.
