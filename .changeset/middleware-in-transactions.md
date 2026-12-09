---
"@prisma-idb/runtime-idb": minor
"@prisma-idb/client-idb": minor
---

Middleware now observes statements inside transactions: `db.transaction()` and the scoped reads and writes of nested, cascading and foreign-key-checked mutations. Before, those statements bypassed middleware, so a cache was never told about a transactional write.

- The transaction is an activity with `ctx.scope === "transaction"`, and each statement is an activity beneath it. Their `activityStarted`, `beforeEncode`, `onRow` and `activityEnded` hooks are called but not awaited, because IndexedDB commits a transaction that waits. An async `beforeEncode` logs one `IDB.MIDDLEWARE_ASYNC_IN_TRANSACTION` warning per client.
- A synchronous throw from `activityStarted` or `beforeEncode` fails the statement and aborts the transaction, as in upstream Prisma. Any other hook error, including a rejected hook promise, is logged to `ctx.log` as `{ event, middleware, error }` and doesn't fail the statement; errors from the transaction's own `activityEnded` hooks are the exception, logging as `{ event, error }` without `middleware`, because the framework reports them together. An error from the transaction's own `activityStarted` rejects before the transaction opens.
- `onRow` runs for statements that return rows, not for writes. `intercept` hooks are skipped, so a cache never answers a read inside a transaction.
- When IndexedDB commits or aborts, every statement and then the transaction get `activityFinalized` with `committed`, `rolled-back` or `unknown`. `commit()` settles after those hooks, also when it rejects. A hook that throws after the commit is logged and doesn't fail `commit()`, where upstream would rethrow.
- Without a `ctx` passed to `createIdbRuntime`, which the client factories never do, `ctx.log.warn` and `ctx.log.error` now write to the console. Before they were silent, so a middleware's existing `warn` and `error` calls now print.
- `createAutoMigratingIdbClient` accepts `middleware`, like `createIdbClient`.
