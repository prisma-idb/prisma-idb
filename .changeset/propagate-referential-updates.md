---
"@prisma-idb/client-idb": patch
"@prisma-idb/sync-extension-idb": patch
---

`SetNull` and `SetDefault` now run the children's own `onUpdate` actions, as Postgres does.

When the foreign key an action resets is part of a key other rows reference, those rows cascade, reset or restrict in turn. Before, the chain stopped at the reset child, and a grandchild kept pointing at the old value.

- **Order.** The child's actions run after the actions already queued, like those of a row a cascade updates.
- **Restrictions.** A `Restrict` or `NoAction` further down the chain rejects the whole delete or update, and the error names the child row that would change.
- **Pulled deletes.** A pulled delete runs the same actions and stops the pull when one of them is rejected.
