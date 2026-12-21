# ADR 030: Ignored models and relations stay in the contract

- **Status:** Accepted
- **Date:** 2026-11-25
- **Area:** Contract, client, sync

Keep stored models and foreign keys when PSL `@@ignore` or relation `@ignore` hides them from the client. An ignored scalar leaves the contract in both projections.

## Why

Prisma's SQL compatibility source keeps foreign keys and their actions when it hides a relation. A foreign key into an ignored model points to its table by name. IndexedDB enforces the same constraints through the client, which reads domain relations when it applies foreign-key checks and referential actions. [Upstream relation lowering](https://github.com/prisma/orm/blob/17385f2d86eefa3783e86d94534168a224806c0a/packages/2-sql-family/2-authoring/contract-prisma7/src/relations.ts#L428-L556), [ADR 009](ADR%20009%20-%20FK%20Validation%20and%20Referential%20Action%20Enforcement.md)

## Differences from upstream

Upstream hides the same things from the client but represents them differently. [Its ADR 267](https://github.com/prisma/orm/blob/7d974720e5200c64aef2bdb935e2f1592d81b6f4/docs/architecture%20docs/adrs/ADR%20267%20-%20A%20table%20may%20hold%20columns%20its%20model%20does%20not%20map.md) keeps an ignored model as a table with no domain model, and rejects a flag that hides part of a model or table. IDB uses a flag because the client enforces foreign keys, and it needs the domain relations to do so.

Two of upstream's reasons against a flag don't apply here:

- **Storage hash.** A flag on a table or column changes the storage hash, so hiding it plans a migration. These flags are on the domain model, which the storage hash doesn't cover.
- **Invented models.** A flag needs a model to carry it, and an SQL table can exist without one. Every store in an IDB contract comes from a declared model.

Upstream's own PSL and TypeScript authoring for Prisma 8 can't hide a model or relation. It reads `@ignore` and `@@ignore` only from Prisma 6 and 7 schemas, so `ignored: true` in TypeScript is an IDB addition. It hides one side of a relation at a time, so the contract hides only what the author marked.

## Contract and client

- **Models.** `storage.ignored: true` marks the model. Its store, indexes and records stay, and omitting it from `roots` hides its client accessor.
- **Relations.** `storage.ignoredRelations` names the hidden relations of a model. PSL marks an ignored relation, the backrelation of an ignored owner, and relations of or to an ignored model. An ignored backrelation by itself leaves the owner accessible.
- **Pairing.** A hidden backrelation pairs with the owning relation of the same name. A named one without a match is left out, so deletes don't find child rows through it. An unnamed one, or one with an empty name, pairs with the last owning relation that isn't `@ignore`, or with the last `@ignore` one when there is no other. A visible backrelation pairs as it does without `@ignore`, and never with an `@ignore` owner.
- **Generated client.** The emitted types carry both flags. `include()` and nested writes exclude hidden relations from their relation types and reject them at runtime. Writes through visible models still apply foreign-key checks and referential actions.
- **Migrations.** Changing only the visibility of a stored model or relation leaves the store definition and `storageHash` unchanged, so the planner emits no migration operation, when both schemas produce valid contracts. A visible singular backrelation is still unsupported: removing the only `@ignore` from a to-one field without join fields fails contract generation with `IDB_MISSING_RELATION_ATTRIBUTE`.
- **TypeScript.** Set `ignored: true` on a model or relation. A relation flag applies to that direction.

## Sync

Rows from `@@ignore` models stay local. The browser queues no outbox event for them, even when `trackedModels` lists the model or a cascade changes its rows.

- **Synced models.** The server selects them from the browser contract. It rejects ignored models as unknown on push, requires no ownership path for them, and rejects an ignored root at startup.
- **Ownership edges.** The server reads its own contract for relations. The pinned SQL family keeps ignored models and owning relations, so an `@ignore` owning relation can still provide an ownership path. A client model whose only ownership path runs through an ignored model's rows fails at startup: those rows never sync, so the browser can't push the parent rows that authorize it.

## Restrictions

Field type and index checks still apply to ignored models.

- **Ignored scalars.** A relation needs its join fields, even if the relation is hidden. An ignored join field fails with `IDB_IGNORED_FIELD_REFERENCED`. The SQL compatibility source can keep an ignored relation's foreign key because it preserves the underlying column.
- **Singular backrelations.** A visible singular backrelation (a to-one field without `fields:`) is unsupported. When that field or its owner is ignored, or either model is `@@ignore`, and it pairs with an owning relation, the contract keeps it as a hidden parent-side relation entry. Delete enforcement then finds the child rows and applies the owning relation's action. The owning relation keeps its foreign key.
- **Ignored models without a key.** Upstream accepts an `@@ignore` model with no `@id` or `@@id` and keeps its table without a primary key ([test](https://github.com/prisma/prisma/blob/e74c6c64c7f70c29d59cca3c7e5ae4b3f6e568af/packages/2-sql-family/2-authoring/contract-prisma7/test/ignore-keeps-storage.test.ts)). IDB keeps the store with no key path and `autoIncrement: true`, so IndexedDB generates each row's key out of line. The model's `storage` has no `keyPath`.
- **Reading keyless rows.** The driver attaches the generated key to every row it reads from such a store. Referential actions find the rows through their foreign-key indexes and update or delete each one by that key.
- **Changing the key.** Adding or removing `@id` on a keyless `@@ignore` model changes its store's key, which IndexedDB can't alter. The planner reports a `storeKeyChange` conflict. Removing `@@ignore` from a keyless model fails with `IDB_MISSING_ID`.
- **Models that aren't ignored.** A model without `@id` or `@@id` fails with `IDB_MISSING_ID`, even when it has `@unique` or `@@unique`. This differs from upstream, which refuses an unignored model only when it has no unique criteria at all ([test](https://github.com/prisma/prisma/blob/e74c6c64c7f70c29d59cca3c7e5ae4b3f6e568af/packages/2-sql-family/2-authoring/contract-prisma7/test/ignore-keeps-storage.test.ts#L83)). The client addresses a visible model's rows by primary key, so its store needs a key path.

## Alternatives considered

- **Remove ignored models and relations from the contract.** A migration would drop the store when a model becomes ignored. Removing the relation would also skip checks and cascades, changing what a delete does.
- **Keep a separate list of storage foreign keys.** SQL uses storage-level foreign keys. In IndexedDB, this design would give enforcement a second source to read and would need stores with no associated model.
