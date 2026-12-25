---
"@prisma-idb/adapter-idb": patch
"@prisma-idb/client-idb": patch
---

A filter value of `undefined` no longer widens a query, and a write with no filter condition no longer changes every row.

- `where()` throws `IdbUndefinedFilterValueError` when a value is `undefined`. Before, it left the condition out, so `where({ id: undefined }).deleteAll()` deleted every row. If a filter is optional, call `where()` only when the value is set. To match rows that have no value, pass `null`.
- The same rule applies to operators such as `eq()` and `in()`, to `upsert()` filters, and to the `connect()` and `disconnect()` criteria that a nested write uses. When the row you write holds the foreign key, `connect()` uses only the first criterion, and `disconnect()` clears the key without checking its criteria.
- `where()` also throws a `TypeError` for an argument that is not a filter, such as `false`, a list or a promise. Before, it added no condition.
- `updateFirst()`, `updateAll()`, `updateAndCount()`, `deleteAll()` and `deleteAndCount()` throw `IdbMissingFilterError` when the filter has no condition, such as after `where({})`. `updateFirst()` without `where()` is now a type error, as the bulk writes already were.
- To change every row on purpose, replace `where({})` with `where(all())`. Import `all` from `@prisma-idb/client-idb/orm`.
- In a nested write, `disconnect([])` unlinks no row, and `disconnect(undefined)` throws. Before, both unlinked every related row. To unlink every related row, call `disconnect()` without an argument.
- `shorthandToFilterExpr()` in `@prisma-idb/adapter-idb/runtime` keeps `undefined` values instead of dropping them.
