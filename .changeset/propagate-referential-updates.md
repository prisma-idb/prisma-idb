---
"@prisma-idb/client-idb": patch
"@prisma-idb/sync-extension-idb": patch
---

`SetNull` and `SetDefault` now run the children's own `onUpdate` actions, as Postgres does.

When the foreign key an action resets is part of a key other rows reference, those rows cascade, reset or restrict in turn. Before, the chain stopped at the reset child, and a grandchild kept pointing at the old value.

- **Order.** The child's actions run after the actions already queued, like those of a row a cascade updates. Each written child's actions are queued before its foreign-key check, one child at a time, so the first failing row is the one reported.
- **Restrictions (behavior change).** A `Restrict` or `NoAction` further down the chain rejects the whole delete or update, and the error names the child row that would change. Because `NoAction` is the default, a write that used to leave a grandchild on the old value now fails unless the grandchild's relation declares `onUpdate` as `Cascade`, `SetNull` or `SetDefault`.
- **Unique values.** A cascade that runs inside a delete can take a unique value that a row removed by the same delete holds, as a `SetDefault` already could. The sync server can't replay such a delete: its database cascades the parent's update before the outbox removes the row that holds the value.
- **Pulled deletes.** A pulled delete runs the same actions and stops the pull when one of them is rejected.
