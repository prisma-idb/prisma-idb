---
"@prisma-idb/sync-server-sql": patch
---

A retried push now waits for its first request, so it no longer reports a failure for a write that request applied, as long as every server takes the new event lock.

- Each push now takes a PostgreSQL advisory lock on its event id before it checks whether the event already applied. A retry that arrives while the first request is still running waits for it to finish, then returns `success: true` if the first request committed.
- Before, a retried delete or ownership change could find its row already gone or moved and return a non-retryable `SCOPE_VIOLATION`, so the client marked a write the server kept as failed.
- The lock covers only servers that take it. During a rolling deploy from an older version, that race can still happen.
- A push in a REPEATABLE READ or SERIALIZABLE transaction now fails when it takes the event lock, before it checks the changelog.
