# ADR 030: Ignored models and relations stay in the contract

- **Status:** Accepted
- **Date:** 2026-11-25
- **Area:** Contract, client, sync

Keep stored models and foreign keys when PSL `@@ignore` or relation `@ignore` hides them from the client. An ignored scalar leaves the contract in both projections.

## Why

Prisma's SQL compatibility source keeps foreign keys and their actions when it hides a relation. A foreign key into an ignored model points to its table by name. IndexedDB enforces the same constraints through the client, which reads domain relations when it applies foreign-key checks and referential actions. [Upstream relation lowering](https://github.com/prisma/orm/blob/17385f2d86eefa3783e86d94534168a224806c0a/packages/2-sql-family/2-authoring/contract-prisma7/src/relations.ts#L428-L556), [ADR 009](ADR%20009%20-%20FK%20Validation%20and%20Referential%20Action%20Enforcement.md)

## Contract and client

- **Models.** `storage.ignored: true` marks the model. Its store, indexes and records stay, and omitting it from `roots` hides its client accessor.
- **Relations.** `storage.relations[name].ignored: true` marks a hidden relation. PSL marks an ignored relation, the backrelation of an ignored owner, and relations of or to an ignored model. An ignored backrelation by itself leaves the owner accessible.
- **Pairing.** Backrelations look for an owning relation by name, then fall back to the target model. An empty relation name counts as unnamed.
- **Generated client.** The emitted types carry both flags. `include()` and nested writes exclude hidden relations from their relation types and reject them at runtime. Writes through visible models still apply foreign-key checks and referential actions.
- **Migrations.** Changing only the visibility of a stored model or relation leaves the store definition and `storageHash` unchanged, so the planner emits no migration operation.
- **TypeScript.** Set `ignored: true` on a model or relation. A relation flag applies to that direction.

## Sync

Rows from `@@ignore` models stay local. The browser queues no outbox event for them, even when `trackedModels` lists the model or a cascade changes its rows.

- **Synced models.** The server selects them from the browser contract. It rejects ignored models as unknown on push, requires no ownership path for them, and rejects an ignored root at startup.
- **Ownership edges.** The server reads its own contract for relations. The pinned SQL family keeps ignored models and owning relations, so an `@ignore` owning relation can still provide an ownership path. A client model whose only ownership path runs through an ignored model's rows fails at startup: those rows never sync, so the path could never authorize.

## Restrictions

Field type and index checks still apply to ignored models.

- **Ignored scalars.** A relation needs its join fields, even if the relation is hidden. An ignored join field fails with `IDB_IGNORED_FIELD_REFERENCED`. The SQL compatibility source can keep an ignored relation's foreign key because it preserves the underlying column.
- **Singular backrelations.** The contract leaves out a singular backrelation field when that field or its owner is ignored, or when either model is `@@ignore`. A hidden parent-side relation entry stays, so delete enforcement still finds the child rows and applies the owning relation's action. The owning relation keeps its foreign key.
- **Ignored models without a key.** Upstream accepts an `@@ignore` model with no `@id` or `@@id` and keeps its table without a primary key ([ignore-keeps-storage.test.ts](https://github.com/prisma/prisma/blob/e74c6c64c7f70c29d59cca3c7e5ae4b3f6e568af/packages/2-sql-family/2-authoring/contract-prisma7/test/ignore-keeps-storage.test.ts)). IDB does the same: the model's store has no key path and `autoIncrement: true`, so IndexedDB generates each row's key out of line, and the model's `storage` has no `keyPath`. The driver attaches the generated key to every row it reads from such a store, so referential actions reach the rows through their foreign-key indexes and update or delete each one by that key. A model that is not `@@ignore` still fails with `IDB_MISSING_ID` without `@id` or `@@id`. This differs from upstream, which refuses an unignored model only when it has no unique criteria at all (no `@id`, `@@id`, `@unique` or `@@unique`) and keeps a model whose only unique criterion is `@unique` or `@@unique` in a table without a primary key ([ignore-keeps-storage.test.ts](https://github.com/prisma/prisma/blob/e74c6c64c7f70c29d59cca3c7e5ae4b3f6e568af/packages/2-sql-family/2-authoring/contract-prisma7/test/ignore-keeps-storage.test.ts#L83)). IDB refuses that model too, because the client addresses a visible model's rows by their primary key, so its store needs a key path. Adding or removing `@id` on a keyless `@@ignore` model changes its store's key, which IndexedDB can't alter, so the planner refuses it with a `storeKeyChange` conflict, and removing `@@ignore` from a keyless model fails with `IDB_MISSING_ID`.

## Alternatives considered

- **Remove ignored models and relations from the contract.** A migration would drop the store when a model gains `@@ignore`. Removing the relation would also skip checks and cascades, changing what a delete does.
- **Keep a separate list of storage foreign keys.** SQL uses storage-level foreign keys. In IndexedDB, this design would give enforcement a second source to read and would need stores with no associated model.
