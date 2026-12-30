# ADR 030: A local transaction is pushed as one unit

- **Status:** Accepted
- **Date:** 2026-12-30
- **Area:** Sync

Every outbox event queued by one IndexedDB transaction carries the same `groupId`. The client sends a group in one request, and the SQL server applies it in one database transaction. Either every event of the group applies, or none does. When the server rejects a group, it returns the current row for each of its events, and the client restores all of them ([ADR 022](ADR%20022%20-%20Rejected%20Pushes%20Reconcile%20to%20the%20Server%20Row.md)).

## Why

One write on the client can change many rows. Deleting a user also deletes their boards and todos, and queues one event per row, children first. The server used to apply each event in its own transaction. If it rejected the user's delete, for example because a server-only table still referenced the user, the boards and todos were already gone. The client then restored only the user. In PostgreSQL the same `DELETE` would have failed as a whole.

The same problem affects children that `SetNull` or `SetDefault` changes, nested writes, `createAll()` and `db.transaction()`. Each of them commits as one on the client, so the group covers any transaction that queues more than one event.

## Rules

- **A failed event rejects its group.** It keeps its own error. The other events fail with `GROUP_REJECTED` and the same `retryable` value, so a group is retried or given up as a whole.
- **A row the user can't reach doesn't reject the group.** Another device may already have deleted a child of the parent this device deletes. The server skips an update or delete whose row is gone or belongs to someone else, as a database with row-level security would. That event is rejected on its own, and the client removes its local row. Both cases get the same answer, so a client can't use a group to find out whether another user's row exists.
- **A skipped event is logged.** A retry then skips it as already handled. Otherwise a retry could delete a row that a later event of the group had recreated. If the first answer is lost, the retry reports the skipped event as applied. The rows still match, because the logged entry makes the next pull remove the client's copy.
- **A group is never split between requests.** A batch can exceed `batchSize` when one group does.
- **A group too large for one request is broken up.** The server refuses more than `maxBatchSize` events, 1000 by default. The client removes the group id from the events of a larger group and sends them one by one. The alternative is an outbox that never drains.
- **All local rows are removed before any is restored.** A rejected transaction can have moved a unique value from one row to another, so restoring them one at a time could break the unique index.
- **A restored row never blocks sync.** A local row with a newer unsent edit isn't restored, and it can hold a unique value that a restored row needs. That row then keeps its rejected values and counts as `unreconciled`.
- **Changelog rows are written last.** The lock that orders a user's changelog stays the last lock a push takes.

## Consequences

- One bad row in a `createAll()` or a `db.transaction()` now rejects all of its rows, as it does in PostgreSQL. Before, the other rows were kept.
- The outbox contract gains a nullable `groupId`, with a migration that has no operations. Events queued before the upgrade have no group and are applied one by one.
- The wire event gains an optional `groupId`. An older server ignores it, and an older client doesn't send it. In both cases events are applied one by one, as before. A custom `pushHandler` must send `groupId`.
- An app that lowers `maxBatchSize` on the server must set the same number on the client's sync worker.
- A group holds its row locks until every event is applied, so a large group blocks other writes to those rows for longer.

## Alternatives considered

- **Send only the parent's delete and let the database cascade.** The browser contract and the database can declare different actions, and the changelog would miss the rows the database changed.
- **Undo the applied events when a later one fails.** Other devices could pull the half-applied state first, and an undo can fail too.
- **Group only the events of referential actions.** `db.transaction()` and nested writes would still apply in part, and the outbox would have to record why each row was written.
