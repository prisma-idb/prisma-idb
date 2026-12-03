---
"@prisma-idb/sync-server-sql": patch
---

A retried push no longer reports a failure for a write that its first request applied.

- Each push now takes a PostgreSQL advisory lock on its event id before it checks whether the event already applied. A retry that arrives while the first request is still running waits for it to finish, then returns `success: true` if the first request committed.
- Before, a retried delete or ownership change could find its row already gone or moved and return a non-retryable `SCOPE_VIOLATION`, so the client undid a write the server kept.
