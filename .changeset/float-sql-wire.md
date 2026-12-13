---
"@prisma-idb/sync-server-sql": patch
---

`createSqlSync` sends non-finite PostgreSQL `Float` values as exact text on the sync wire, and refuses overflowing JSON number literals.

- **Wire form.** Fields, keys and list members use `"Infinity"`, `"-Infinity"` and `"NaN"` for non-finite values. Finite values stay JSON numbers.
- **Refused input.** The server refuses a JSON number literal that overflows to infinity, and numeric strings such as `"5"`, before validation or a changelog write.
- **Upgrade order.** Deploy this server change and upgrade every pulling client to a version that accepts Float infinities before you write them to synced fields. Older clients reject these rows and permanently advance their cursor past them, even though the storage hash matches.
