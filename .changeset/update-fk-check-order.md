---
"@prisma-idb/client-idb": patch
---

An update now checks the foreign keys it sets when Postgres does: only for the rows it changes, and after the `onUpdate` actions queued before the check.

- An update that matches no row returns `null`, `[]` or `0`, even if the data names a missing parent. Before, it failed with "FK violation".
- An update in a cycle of foreign keys succeeds when a cascade gives the other row the value it needs.
- When a `Restrict` or `NoAction` and the row's own foreign key would both reject an update, the error is now the one about the children.
