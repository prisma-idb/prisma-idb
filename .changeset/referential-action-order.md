---
"@prisma-idb/client-idb": patch
---

Order a row's referential actions by child table name and foreign-key declaration order, matching Postgres's constraint creation order, and skip them when the row's referenced fields contain null.

- A `@@map` that only lowercases the model name's first letter (such as `@@map("comment")` on `Comment`) orders as the model name, because the client only knows the store name.
- Deleting or updating a row whose referenced fields contain null, such as an optional `@unique` field, no longer runs actions on children whose foreign key is also null. Before, a `Cascade` deleted every such child, `SetNull` and `SetDefault` rewrote them, and `Restrict` rejected the change. Postgres treats a null in the key as matching nothing (`MATCH SIMPLE`).
