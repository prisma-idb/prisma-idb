---
"@prisma-idb/sync-server": minor
"@prisma-idb/sync-server-sql": minor
---

A repeated push now succeeds only when it repeats the write recorded for its event id, and reusing an id for a different write fails as non-retryable.

- A retry must match the recorded scope, model, key, operation and payload. On create, an explicit `null` and an omitted field count as different payloads, and so do the Decimal strings `"1.0"` and `"1.00"`.
- An outbox transform that changes the write between attempts, such as a model rename, a field rename or a literal backfill, makes the retry non-retryable. This holds even when the original push committed and its response was lost. Filling a newly added nullable field with `null` counts as such a change.
- A concurrent retry of a scoped delete succeeds after the original delete commits.
- **Existing changelog rows:** They have a null `payloadHash`. A retry against one matches on scope, model, key and operation only, so a different payload is not rejected for those rows.
- **Upgrade:** Regenerate the PostgreSQL contract and apply a migration that adds the nullable text column `Changelog.payloadHash` before you deploy. The adapter refuses a contract without that field.
