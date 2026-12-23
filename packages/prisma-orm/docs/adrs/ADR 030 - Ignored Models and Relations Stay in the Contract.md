# ADR 030: Ignored models and relations stay in the contract

- **Status:** Accepted
- **Date:** 2026-11-25
- **Area:** Contract, client

Keep stored models and foreign keys when the contract hides them from the client. TypeScript authoring hides a model or relation with `ignored: true`.

## Why

Prisma's SQL compatibility source keeps foreign keys and their actions when it hides a relation. A foreign key into an ignored model points to its table by name. IndexedDB enforces the same constraints through the client, which reads domain relations when it applies foreign-key checks and referential actions. [Upstream relation lowering](https://github.com/prisma/orm/blob/17385f2d86eefa3783e86d94534168a224806c0a/packages/2-sql-family/2-authoring/contract-prisma7/src/relations.ts#L428-L556), [ADR 009](ADR%20009%20-%20FK%20Validation%20and%20Referential%20Action%20Enforcement.md)

## Contract and client

- **Models.** `storage.ignored: true` marks the model. Its store, indexes and records stay, and omitting it from `roots` hides its client accessor.
- **Relations.** `storage.ignoredRelations` names the hidden relations of a model. Relations of or to an ignored model are hidden too.
- **Generated client.** The emitted types carry both flags. `include()` and nested writes exclude hidden relations from their relation types and reject them at runtime. Writes through visible models still apply foreign-key checks and referential actions.
- **Migrations.** Changing only the `ignored` flag of a stored model or relation leaves the store definition and `storageHash` unchanged, so the planner emits no migration operation.
- **TypeScript.** Set `ignored: true` on a model or relation. A relation flag applies to that direction.
- **PSL.** These rules don't cover PSL yet. `@@ignore` still removes a model from the contract, so a migration drops its store.

## Restrictions

- **Primary key.** An ignored model still needs `@id` or `@@id` (`IDB_MISSING_ID`) so IndexedDB can give its store a key path. The SQL compatibility source accepts an ignored model without a primary key. Field type and index checks still apply to ignored models.

## Alternatives considered

- **Remove ignored models and relations from the contract.** A migration would drop the store when a model becomes ignored. Removing the relation would also skip checks and cascades, changing what a delete does.
- **Keep a separate list of storage foreign keys.** SQL uses storage-level foreign keys. In IndexedDB, this design would give enforcement a second source to read and would need stores with no associated model.
