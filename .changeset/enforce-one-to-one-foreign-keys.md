---
"@prisma-idb/client-idb": patch
---

The client checks and enforces foreign keys owned by one-to-one relations, including when the parent omits the inverse.

- **Ownership.** A one-to-one relation can own the key when it pairs with a reciprocal one-to-many relation or points at the parent's primary key.
- **Nested writes.** You can set or clear the foreign key through nested `connect()` or `disconnect()`.
- **Compound keys.** The client recognizes the parent side of a shared-primary-key one-to-one even if the relation lists the primary-key fields in a different order.
