---
"@prisma-idb/client-idb": patch
"@prisma-idb/sync-extension-idb": patch
---

`SetNull` and `SetDefault` trigger the child's own `onUpdate` actions for the fields they change.

- **Restrictions.** If a downstream `Restrict` blocks the change, the error names the delete or update you called.
