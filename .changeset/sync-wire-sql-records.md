---
"@prisma-idb/sync-server-sql": patch
---

`createSqlSync` encodes and revives `BigInt`, `Bytes` and `DateTime` values on its HTTP sync routes, including scalar list elements.

- **PostgreSQL timestamps.** A timestamp without a time zone, represented as a JavaScript `Date`, works like any other date.
- **`Json` and `Jsonb` columns.** The server checks them like client `Json` writes. A row whose value JSON can't represent fails every pull page that includes it with HTTP 500, until you fix the row.
- **Rejected push records.** If encoding or serializing a rejected record fails, the push still reports every applied result. The response leaves that record out and the server logs the error.
- **Pull logs.** A log that fails to encode or serialize returns HTTP 500 and names the changelog entry.
