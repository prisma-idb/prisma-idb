# ADR 014: Sync ownership graph

- **Status:** Accepted, with a known limitation (see Consequences)
- **Date:** 2026-08-09
- **Area:** Sync (server side)

## Summary

Creates and updates must keep every populated tenant parent in the caller's scope.
Existing-row access, pull and delete require only one matching path to that scope.

The sync server follows relations from each record to a root model, such as `User`.
These paths form the ownership graph. The server builds it from the contract at startup. A many-to-one relation carries ownership. A SQL one-to-one carries ownership from the table that declares the foreign key. See how Prisma derives the owning side from the SQL contract's foreign keys in [Prisma SQL relation storage](https://github.com/prisma/orm/blob/17385f2d86eefa3783e86d94534168a224806c0a/packages/2-sql-family/1-core/contract/src/relation-storage.ts).

`@prisma-idb/sync-server` describes the checks and queries. The app executes them against its database.
The package runs only on the server.

### Terms

| Term          | Meaning                                                                                  |
| ------------- | ---------------------------------------------------------------------------------------- |
| Scope         | The caller's root record, such as Alice's `User` row. `scopeKey` identifies this record. |
| Tenant parent | A row referenced by an outgoing foreign key whose relation has a path to the root model. |
| Candidate row | The proposed row: the create payload, or the stored row merged with an update patch.     |

## Context

The outbox in `sync-extension-idb` makes local writes durable and retryable. It says nothing about whether the client is allowed to make them. A buggy or malicious client can put anything in its outbox, for example an update to someone else's comment. Without a check, the server would apply it. Pull has the matching problem: it must return only the rows this client may see, not every row that exists.

The old generator (`packages/generator`) solved both with one mechanism:

- A `rootModel`, such as `User`, set in the generator config.
- An ownership graph built from every model's relations back to that root.
- For each model, every path back to the root, not just the shortest one.

Existing-row access and pull accepted any matching ownership path. The later generator also checked every populated path in write payloads.
Commit `5ffaa780` added this check as `emitMultiPathPayloadOwnershipCheck`.
The SQL adapter now preserves that distinction between access and writes. Each tenant parent can use any of its paths to the root.

Two points shaped where this logic lives:

- **The framework's `model.owner` is a different concept.** Upstream ADR 177 uses `owner` for storage: this model's data is stored inside its owner's, for example as an embedded document. The sync root is about authorization: this row may only be seen or changed by whoever owns the root record it leads to. The two often point at different models. A `Comment` might not be stored inside its `Post`, but still be visible only to the post's author. Reusing `owner` would mix up "stored inside" with "access controlled by".
- **This must run on the server.** The client can't decide what it may see or write. So none of this belongs in `sync-extension-idb`, which is bundled for the browser.

## Decision

### A separate, transport-agnostic package

`@prisma-idb/sync-server` doesn't depend on any HTTP framework or database client:

```ts
const syncServer = createSyncServer({
  contract, // the full server contract (ADR 012), used for the relation graph
  clientContract, // the client contract (ADR 012), defines which models are synced
  rootModel: "User",
});

// Push: check each event, returning what the app must verify and write.
const results = syncServer.validatePush(events, { scopeKey });

// Pull: for each changelog row, return the ownership check the app must run.
const scopedQueries = syncServer.buildPullQueries(logs, { scopeKey });
```

Both functions return descriptions, not results. The app runs them against its own database, with Prisma, SQL or anything else.

### The graph is built from the contract at startup

There is no generated file. `buildOwnershipDag` walks every model's relations once, when `createSyncServer` runs. It checks two things, and throws if either fails:

- **Every synced model can reach the root.** Every model in `clientContract` must have a path of owning relations to `rootModel`. Server-only models can appear partway along a path, but don't need their own path to the root. For example, the kanban example's `AuditLog` has no relations and is marked `@@idb.exclude`, so it is fine. A synced model with no path is almost always a missing `@@idb.exclude`, so it fails at startup rather than on its first push.
- **The graph has no cycles.**

A broken graph is a configuration error, so it fails when the server starts, not on a request.

### Push

The app must authorize the candidate row and every populated tenant parent before a create or update.
A matching path through one tenant parent cannot authorize another tenant parent outside the caller's scope.

For each outbox event, the server and adapter follow this sequence:

1. Reject models outside `clientContract` as `unknown-model`.
2. Validate the payload against the client contract, as described in [ADR 015](ADR%20015%20-%20Contract-Derived%20Validation.md).
3. Find every path from the event's model to the root.
4. For updates and deletes, authorize the stored row through any path to the caller's scope.
5. For creates and updates, build the candidate row. Merge the stored row with the update patch, retaining omitted foreign keys.
6. Require at least one candidate row path to the caller's scope.
7. Check every populated tenant parent. Each parent must reach the caller's scope through at least one of its paths.
8. Reject resolved violations with non-retryable `SCOPE_VIOLATION`, before writing the record or changelog entry.

Null optional tenant parents need no check. A populated foreign key that references a missing tenant parent fails.

The adapter must run the authorization checks, record write and changelog write in one transaction.
On PostgreSQL, it first takes an advisory lock on the event id and checks the changelog for that id.
It then locks an update or delete target with `FOR UPDATE`.
It then locks each ownership hop and populated tenant parent with `FOR SHARE`, from child to root.
Updates also lock the candidate row's parents, including a new parent after reassignment.
Each lock precedes a fresh ORM read at READ COMMITTED and stays held until commit.
A missing row after a lock wait breaks the ownership chain and returns `SCOPE_VIOLATION`.
The scope advisory lock comes last, before the changelog id is allocated.
Shared parent locks let pushes to different children proceed together.
Pull and rejected-record reads take no row locks.
**Updated (2026-11-23).** The SQL adapter requires PostgreSQL for row and advisory locks. `createSqlSyncAdapter` rejects contracts for other targets at startup.

**Updated (2026-12-03).** A push takes the event-id advisory lock before the target lock. A retry of the same event waits for its first request instead of finding its target already deleted or moved and returning `SCOPE_VIOLATION`.
