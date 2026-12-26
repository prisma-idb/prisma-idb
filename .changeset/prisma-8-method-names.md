---
"@prisma-idb/client-idb": patch
---

Query methods have the names Prisma 8 uses in its SQL and MongoDB clients. The old names are gone, so rename each call:

| Before               | Now                     |
| -------------------- | ----------------------- |
| `take(n)`            | `limit(n)`              |
| `skip(n)`            | `offset(n)`             |
| `update(patch)`      | `updateFirst(patch)`    |
| `createCount(rows)`  | `createAndCount(rows)`  |
| `updateCount(patch)` | `updateAndCount(patch)` |
| `deleteCount()`      | `deleteAndCount()`      |

- `limit()` and `offset()` also replace `take()` and `skip()` inside `include()` callbacks.
- `IdbBulkWriteError` and `IdbRelationUpdateError` have `offset` and `limit` properties in place of `skip` and `take`.
- The `method` property of `IdbBulkWriteError` holds the new names, so compare it with `"deleteAndCount"` instead of `"deleteCount"`.
- Middleware is unaffected. The query and plan objects it receives keep `skip` and `take`.
