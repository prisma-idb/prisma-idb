# ADR 009: Foreign keys and referential actions

- **Status:** Accepted
- **Date:** 2026-06-05
- **Area:** ORM

## Summary

IndexedDB has no foreign-key constraints, so the client enforces them itself:

- **Every write that sets a foreign key checks that the parent exists.**
- **Every delete and update runs the relation's referential action** (`cascade`, `setNull`, `setDefault`, `restrict` or `noAction`), in the same transaction.

The actions are stored in the IndexedDB target's own storage metadata, not in the framework's shared relation type. Both actions default to `restrict`, and `noAction` behaves like `restrict`. Postgres's default for the same Prisma 8 schema is `NO ACTION`, which rejects the same changes, so a synced app's client and server allow the same changes.

## Context

IndexedDB stores records by key and has no concept of a foreign key. Nothing stops a record from pointing at a parent that doesn't exist, and there is no `ON DELETE CASCADE`. MongoDB is in the same position. SQL targets avoid the problem by generating `ON DELETE …` clauses and letting the database enforce them.

The framework's relation type, `ContractReferenceRelation`, only describes the join: `to`, `cardinality` and `on: { localFields, targetFields }`. It has no `onDelete` or `onUpdate`. That's deliberate: referential actions belong to the storage layer. SQL keeps them in its own storage metadata (`SqlModelStorage`), and IndexedDB needs an equivalent.

Before this decision there were two gaps:

1. **Plain foreign-key writes weren't checked.** `db.posts.create({ userId: "nonexistent" })` succeeded and left a dangling reference. Only nested `connect()` checked that the parent existed.
2. **`delete()` ignored relations.** Deleting a parent left its children pointing at a record that no longer existed.

## Decision

### 1. Store referential actions in `IdbModelStorage`

```ts
export type IdbReferentialAction = "cascade" | "setNull" | "setDefault" | "restrict" | "noAction";

export type IdbForeignKeyStorage = {
  readonly relation: string; // the model's "N:1" relation
  readonly onDelete?: IdbReferentialAction; // default: "restrict"
  readonly onUpdate?: IdbReferentialAction; // default: "restrict"
};

export type IdbModelStorage = {
  readonly storeName: string;
  readonly keyPath: IdbKeyPath;
  readonly foreignKeys?: readonly IdbForeignKeyStorage[]; // in declaration order
  readonly fieldDefaults?: Record<string, string | number | boolean>; // for setDefault
};
```

These types live in `target-idb/src/core/idb-contract-types.ts`. As in Prisma, only the relation that holds the foreign key declares actions: `@relation(fields: ..., references: ..., onDelete: ..., onUpdate: ...)` in a Prisma schema, or `onDelete`/`onUpdate` on an `"N:1"` relation in the TypeScript contract builder. PSL rejects actions on a back-relation list, and TypeScript rejects them on a `"1:N"` or `"1:1"` relation.

`foreignKeys` lists every `"N:1"` relation of the model, with or without actions, in declaration order. It is a list rather than a map keyed by relation name because emitting a contract sorts object keys, and Postgres runs foreign-key actions in the order the constraints were created. Upstream's SQL contract keeps its foreign keys in a list for the same reason.

### 2. Check foreign keys on every write

When `create()`, `createAll()`, `update()`, `updateAll()` or either branch of `upsert()` sets a foreign key, the client checks, inside the write's transaction, that the referenced parent exists. If it doesn't, the transaction aborts with an error naming the relation and the missing values. Nested writes are checked the same way: the row being written and every row a relation callback creates.

- **The check sees the row as it's written, after defaults.** A foreign key filled in by `@default(...)`, or by an `onUpdate` default, is checked like one the caller set.

- **A compound foreign key is checked as one tuple.** A single parent row must match every field. Checking the fields one at a time could pass with each value taken from a different parent. When an update sets only some fields of a compound key, the client reads the row first and takes the other fields from it.
- **A key with any `null` field isn't checked**, like SQL's default `MATCH SIMPLE`.
- **A reference to the parent's primary key is a key-only lookup**, even for a compound primary key. It never loads the parent record. Other references scan the parent store. Both compare values the way IndexedDB compares keys, so two equal `Date` values match even though they are different objects. See [ADR 017](ADR%20017%20-%20Native%20IndexedDB%20Feature%20Parity.md).

Writes that don't touch any foreign key take the ordinary write path, with no extra reads.

### 3. Run referential actions on deletes and updates

When a record is deleted, the client finds every `"N:1"` relation whose children point at it and applies that relation's `onDelete`. The parent doesn't need to declare the inverse relation, since Postgres enforces the foreign key either way:

| Action               | What happens to the children                                              |
| -------------------- | ------------------------------------------------------------------------- |
| `cascade`            | They are deleted too.                                                     |
| `setNull`            | Their foreign-key fields are set to `null`.                               |
| `setDefault`         | Their foreign-key fields are set to the field's declared `@default(...)`. |
| `restrict` (default) | The delete fails if any children exist.                                   |
| `noAction`           | Same as `restrict`.                                                       |

The same happens on `update()`, including a nested update, using `onUpdate`, when the update changes a value that children refer to. The client compares the old and new values, so including an unchanged field in the patch doesn't trigger anything. The default `onUpdate` is `restrict`. Declare `onUpdate: Cascade` to copy the new value to the children instead.

### 4. Run actions in Postgres's order

Whether a write succeeds can depend on the order of its actions. A `restrict` check that runs before a cascade removes the child it checks rejects the write, and one that runs after passes. The client runs the actions in the order Postgres runs them for one statement:

- **The statement writes first.** A delete marks every row it matches as deleted, and an update writes every row it changes. Then each row's actions are queued.
- **Actions run in constraint order.** Postgres runs a row's foreign-key actions in the order the constraints were created. Prisma 8 creates tables in name order and a table's foreign keys in declaration order. So the actions run by child table name, then by the order of the child's foreign keys in `storage.foreignKeys`. A parent-side relation with no matching foreign key runs last.
- **Rows an action reaches are queued at the end.** Postgres writes them at once but runs their own actions after the events already queued. That holds for rows a `cascade` deletes or updates, and for rows `setNull` and `setDefault` reset, whose own `onUpdate` actions run when the reset field is referenced.
- **Checks skip deleted rows.** A child that the statement deletes doesn't block the delete, and a row a cascade reaches twice is visited once, so cycles end.
- **A child's changed foreign keys are checked when the check reaches the front of the queue**, like the child's own foreign-key check triggers in Postgres. Each foreign key that a `cascade` update or a `setDefault` changes is checked, not only the one the action belongs to. The check is skipped when the statement has deleted the child by then, or a later action has changed that foreign key's values.

The client knows a table's name only from its store: a store with the derived name `lowerFirst(model)` belongs to the table named after the model, and any other store name is taken as the `@@map` name. The order can differ from Postgres in these cases:

- **A store mapped to the derived name.** `@@map("comment")` on `Comment` gives the same store as no `@@map`, so the client orders it as the table `Comment`, though Postgres names it `comment`.
- **`@@schema` is ignored.**
- **A database built by several migrations** created its foreign keys in migration order, not name order.
- **Trigger names.** Postgres orders triggers by name, and their names hold the constraint's OID, so the order can also change when the OID gains a digit.

Deleted rows stay in their stores until the statement's actions finish. Then the client removes them children first: each row after every row that references it through the statement's actions. The sync server applies each outbox event in its own transaction. If a parent's delete reached it first, its database would cascade to the child, null the child's foreign key or reject the delete, and the child's own delete event would then fail its ownership check. An update writes the parent before its children for the same reason: the server's database cascades the parent's change, and the children's events then find the new value.

### Why the defaults match Postgres, not Prisma 7

Prisma 7 defaulted `onUpdate` to `cascade`, and `onDelete` to `setNull` for optional relations. Prisma 8 emits no `ON DELETE` or `ON UPDATE` clause for an action you don't declare, so Postgres uses `NO ACTION`, which rejects the change. Postgres checks `NO ACTION` in the same order as `RESTRICT`. It differs in two ways that can't arise here:

- **It can be deferred to the end of the transaction.** Prisma 8 doesn't create deferrable constraints.
- **It passes when another row now holds the referenced values.** One update writes the same value, or a newly generated one, to every row it changes, and referenced fields are unique.

A syncing app builds its client and server contracts from one schema ([ADR 012](ADR%20012%20-%20Client%20Contract%20Subsetting.md)). If the client cascaded where the server refused, a local change would succeed, then fail on push, and the two sides would disagree for good. Refusing on the client makes the problem visible when the user makes the change.

Each action runs inside one `withMutationScope` transaction that covers the parent's store and every store the action could touch. The store list is worked out from the contract before the transaction opens, as IndexedDB requires ([ADR 007](ADR%20007%20-%20Two%20Transaction%20APIs.md)).

## Why `IdbModelStorage`, not `ContractReferenceRelation`

`ContractReferenceRelation` belongs to the framework and is shared by every database family. Adding `onDelete` to it would mean either pushing a storage concern into the framework, or forking the type. Neither is right.

`IdbModelStorage` is the IndexedDB target's own description of its storage. It already holds IndexedDB-only fields such as `storeName` and `keyPath`. Referential actions fit there, the same way SQL keeps them in `SqlModelStorage`.

## Consequences

- **Deletes and key changes are safe by default.** With the default `restrict`, a change that would leave dangling children throws. You opt in to `cascade`, `setNull` or `setDefault`.
- **There is no way to turn enforcement off** for a relation. Postgres has none either. An earlier version treated `noAction` as "don't enforce", which let the client delete rows the server would refuse to.
- **`deleteAll()`, `deleteCount()`, `updateAll()` and `updateCount()`** run as one statement: they write every row, then run the actions, inside the same transaction.
- **Foreign-key checks cost one read per relation per write**, and only when the write sets a foreign key. For a primary-key reference, that read fetches only the key.
- **Cascades follow the whole chain.** For `User → Post → Comment`, deleting a user deletes its posts and their comments, in the order section 4 describes.
- **`setNull` and `setDefault` continue the chain.** Postgres resets the children with an `UPDATE`, which runs the children's own `onUpdate` actions. When the foreign key they reset is part of a key other rows reference, those rows cascade, reset or restrict in turn, in the same queue.
- **Cascaded deletes are tracked one row at a time.** Each child is read and deleted individually. Sync writes one outbox event per row and emits an `outboxwrite` notification for each tracked driver write call after the transaction commits.
- **`setDefault` needs a literal default.** `IdbModelStorage.fieldDefaults` only holds literal `@default(...)` values, never generators such as `uuid()` or `now()`. Prisma has the same restriction. If a child's foreign-key field has no default, `setDefault` throws.
- **Actions can't leave a dangling foreign key.** When an action changes a child's foreign key, the client checks that a parent with the new values exists, matching every field of a compound key and leaving out rows the statement deletes. That covers a `setDefault` default with no matching row, such as `authorId` set to `"system"` when no `"system"` user exists. It also covers a second foreign key that shares a field with the changed one, such as two keys that share a tenant ID. A real database gets this for free, because its foreign-key constraints re-check the new values. A foreign key whose values stay the same isn't checked, and an action with no children writes nothing and checks nothing, as in Postgres.
- **`upsert()` needs a transaction-capable executor**, like `update()`, `updateAll()` and `deleteAll()`. `create()` and `delete()` only need one when the write actually involves relations or foreign keys.
- **`createAll()` with foreign keys runs in one transaction**, checking and inserting each row in turn. If one row fails, none are written.

## Related

- `target-idb/src/core/idb-contract-types.ts`: `IdbModelStorage`, `IdbForeignKeyStorage`, `IdbReferentialAction`.
- `family-idb/src/core/contract-builder.ts` and `psl-interpreter.ts`: where `onDelete`/`onUpdate` are read from the schema.
- `client-idb/src/exports/internal.ts`: shares delete-store collection and referential actions with `sync-extension-idb`. These helpers are not exported from `/orm`.
- `client-idb/src/core/mutation-executor.ts`: `validateScalarFks`, `getChildEnforcementEdges`, `runActionQueue`, `applyReferentialActionsForRow`, `applyOnUpdateActions`.

- `client-idb/src/core/mutation-defaults.ts`: literal and generated defaults applied before foreign-key validation.
