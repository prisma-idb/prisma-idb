---
"@prisma-idb/client-idb": patch
---

Order a row's referential actions by child table name and foreign-key declaration order, matching Postgres's constraint creation order.

- A `@@map` that only lowercases the model name's first letter (such as `@@map("comment")` on `Comment`) orders as the model name, because the client only knows the store name.
