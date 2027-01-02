# ADR 031: Rebuild a store to change its key

- **Status:** Accepted.
- **Date:** 2026-12-30
- **Area:** Migrations

The migration operation `rebuildObjectStore` changes a store's `keyPath` or `autoIncrement` and keeps its rows and indexes. It is plain data in `ops.json`, like every other operation, and runs inside the upgrade transaction. The author writes it by hand, and the planner still refuses a key change.

## Why

IndexedDB fixes a store's key path and auto-increment setting when it creates the store. Before this operation, a migration could only drop the store and create an empty one, which deleted data that may exist nowhere else.

The planner can't emit the operation by itself, because only the author knows the order to number rows in. A wrong guess would be permanent.

## How it works

1. Rename the old store to a temporary name, and create the new store under the original name.
2. Walk the old rows with a cursor and add each one to the new store.
3. Recreate the old store's indexes on the new store, then delete the old store.

Rows are copied one at a time, so memory use doesn't grow with the store.

`orderBy` sorts the rows through a temporary index on the old store. The browser then orders the values by its own key rules, and the old key breaks ties. An index leaves out rows without a valid value, so the operation compares the counts first and aborts when they differ. Without this check, those rows would be lost.

Any failure aborts the upgrade, which restores the old store, its rows and the markers. For a bad key, the error names the first row that doesn't fit. For `orderBy`, it gives the number of rows without a valid value.

## Consequences

- **Indexes stay with the store.** `createIndex` and `dropIndex` remain the only operations that change them.
- **Existing values in the new key field are kept.** Auto-increment only numbers rows that have no value. If a row's value isn't a valid `Int`, such as `"seven"` or `7.5`, the upgrade fails and rolls back.
- **Numbering restarts after the highest remaining key.** IndexedDB doesn't expose a store's next number. If the last rows of an auto-increment store were deleted before the rebuild, their numbers are used again.
- **Foreign keys keep the old value.** The operation changes one store. Relations must keep referencing the old key field, which then needs a unique index.
- **`Decimal` fields sort as text in `orderBy`.** IndexedDB stores them as strings, and the operation doesn't know field types.
- **Synced models aren't supported.** Queued edits and version metadata identify rows by the old key, and the rebuild doesn't rewrite them. The operation doesn't detect this case.
- **Extensions keep their view of the store.** Rows survive a rebuild, so a record transform on either side of it still belongs to the same model.

## Alternatives considered

- **Read all rows into memory, then drop and recreate the store.** It needs no rename, but memory use grows with the store.
- **List the indexes in the operation.** An index left out by mistake would be dropped, and there would be two ways to create one.
- **Sort rows in JavaScript.** It needs all rows in memory and a second implementation of IndexedDB's key order.
- **Skip rows that don't fit.** It would delete user data without telling anyone.

## Related

- [ADR 002](ADR%20002%20-%20Two-Phase%20Migration.md): the upgrade transaction.
- [ADR 016](ADR%20016%20-%20Declarative%20Record%20Transforms%20in%20IDB%20Migrations.md): record transforms, which can't change key fields.
- [ADR 020](ADR%20020%20-%20Primary%20Keys%20Are%20Immutable.md): why writes can't change a key.
