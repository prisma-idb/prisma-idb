---
"@prisma-idb/client-idb": patch
"@prisma-idb/sync-extension-idb": patch
---

When a referential action changes a child's foreign keys, the client checks each one that changed, as Postgres's foreign-key constraints do.

- **Overlapping keys.** A `Cascade` update or a `SetDefault` that changes a field shared by two compound foreign keys, such as a tenant ID, now fails when the other key points at no row. Before, only the `SetDefault` relation's own key was checked.
- **Unchanged keys.** A foreign key whose values stay the same isn't checked, so a row that already points at a missing parent doesn't block an unrelated action.
- **`SetDefault` with no children.** A delete or update with no matching children no longer fails because the foreign-key field has no default.
- **Pulled deletes.** A pulled delete that fails a check halts the pull and leaves the local rows as they were.
