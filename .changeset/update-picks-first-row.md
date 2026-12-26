---
"@prisma-idb/client-idb": patch
---

`updateFirst()` now changes the row that `first()` would return for the same chain. Before, it ignored `orderBy()`, `offset()` and `limit()` and changed the first row in key order.

- `orderBy()` and `offset()` choose the row. For example, `orderBy({ serial: "desc" }).updateFirst(...)` changes the row with the highest `serial`.
- `orderBy()` rejects unknown fields and directions other than `"asc"` and `"desc"`.
- After `limit(0)`, no row changes and `updateFirst()` returns `null`. Before, it changed a row. It still validates the data and throws `IdbRecordValidationError` for an invalid patch. Foreign-key and `onUpdate` checks run only when a row is picked.
- `limit(0).updateFirst()` rejects if you use a transaction accessor after its callback ends.
- An update with a relation callback, such as `posts: (p) => p.connect(...)`, finds its row by the filter alone. It now throws `IdbRelationUpdateError` if the chain has `orderBy()`, `offset()` or `limit()`. To fix the error, remove those calls, even when the filter matches one row. To change a specific row, filter to it instead, such as by `id`.
- On a chain with `orderBy()` or `offset()`, foreign keys are checked on the row the update picks, so a missing parent throws only when that row is written. A plain update still checks the foreign keys in its data first, so it can throw when no row matches.
- `orderBy({})` sorts by nothing and counts as no order for every kind of update.
- An update with a relation callback on a chain that matches every row now changes the first row in key order. Before, it returned `null` and changed nothing.
