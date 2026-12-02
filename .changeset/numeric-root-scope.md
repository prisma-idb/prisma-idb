---
"@prisma-idb/sync-server": patch
"@prisma-idb/sync-server-sql": patch
---

Numeric tenant keys match their string scope keys, and a PostgreSQL `float4` key keeps the exact value the client stores.

- **Scope keys.** A numeric root key matches the scope string that spells it, so key `7` matches scope `"7"`.
- **Pull.** The server restores numeric keys from changelog text before it reads records, and sends numbers so IndexedDB can apply creates, updates and deletes. A `float4` primary key and the foreign keys that reference it carry the same exact value in pulled and rejected-push records.
- **Push.** The server rejects a `float4` primary key that PostgreSQL would round. For a finite key that would round to another `float4` value, a rejected push returns `record: null`. The client then removes its rejected local key, and the server doesn't read or change the rounded row.
- **Upgrade: changelog keys.** Existing entries work when they use the canonical string for the stored key. Pull skips a legacy `float4` entry whose recorded key would round, such as `"0.1"`, and advances the cursor. Before you upgrade, reconcile these keys against PostgreSQL and correct the stored scope keys of affected `float4` roots.
- **Upgrade: clients already past them.** Reconcile the affected IndexedDB rows and foreign keys from current server data, or rebuild those clients from a corrected history.
- **PostgreSQL setting.** Keep `extra_float_digits` at 1 or higher.
