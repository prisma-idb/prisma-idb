# @prisma-idb/driver-idb

## 0.18.1

No changes in this release.

## 0.18.0

### Minor Changes

- [#545](https://github.com/prisma-idb/prisma-idb/pull/545) [`e6a8db4`](https://github.com/prisma-idb/prisma-idb/commit/e6a8db43470c1023a3ae77a94e12d8341fd64d7d) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Support Prisma ORM 8.0.1. The packages accept `^8.0.1` instead of one exact release candidate.

  To upgrade an app:

  1. Install `prisma` and every `@prisma/orm-*` package at `^8.0.1`, and `@prisma/cli-engine` at `0.12.5`, together with the `@prisma-idb` packages. With an older engine, `prisma contract emit` fails with `CLI.SECOND_PACKAGE_COPY`.
  2. Run `prisma-idb contract emit`, then `prisma-idb migration plan --name prisma_8_0_1`, and commit the result. Contract hashes change once, and this migration moves databases already in browsers to the new hash. It has no operations, so it keeps their rows. Until you plan it, the app fails to load with `MIGRATION.FORMAT_VERSION_MISSING`.
  3. If you sync to Postgres, upgrade the server database. See "Upgrade a database to Prisma 8.0.1" in the sync server docs.
  4. Deploy the sync server and its client together. An upgraded server refuses clients that still run the old build, with HTTP 409. Their queued edits stay in the browser and sync after the client updates.

  What else changed:

  - **The unbound namespace is named `unbound`**, not `__unbound__`. Rename it where your code reads enums, as in `db.enums.unbound.Role`, or `contract.domain.namespaces`.
  - **The Postgres sync config takes `requiredCapabilities`.** Leave it out if the schema has a `capabilities` block. With neither, the contract needs what PostgreSQL 15 has.
  - **The sync server's schema helpers read a plain `Decimal` as text**, as before. On its own, Prisma 8.0.1 reads it as a `BigNumber`.
  - **Published extension spaces:** plan the migration before you import the space, and pass its `spaceId` to `contractSpaceFromJson`.
  - **Renamed types and methods.** `@prisma-idb/family-idb/config-types` exports `PrismaConfig` in place of `PrismaNextConfig`, and the family instance has `readSignature` and `readAllSignatures` in place of `readMarker` and `readAllMarkers`.

### Patch Changes

- [#537](https://github.com/prisma-idb/prisma-idb/pull/537) [`fb4b41b`](https://github.com/prisma-idb/prisma-idb/commit/fb4b41b9a17c061da674ae35ebe7a4a1da6ed5ac) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - A delete-side `SetDefault` can take a unique value that another row removed by the same delete holds, as in Postgres.

  - **Freed values.** The holding row leaves its store early, after the rows that reference it, so the child's update doesn't fail with a `ConstraintError`. Removing a node from a linked list whose unique `prevId` resets to a default works. Decimal values match by number, so a row holding `"1.00"` frees the value `1`. `-0` and `0` also count as the same value.
  - **Known difference.** When a row still references the holding row, or a deleted row below it, through an action that hasn't run yet, the delete fails with an error that names the row whose references you need to change or delete first. Postgres accepts some of these deletes, for example when a `SetNull` action or a `Cascade` handles that reference.
  - **Rollback under `fake-indexeddb`.** When a write inside a transaction scope fails after an earlier write, `fake-indexeddb` no longer throws a second, unhandled `ConstraintError` while it undoes the transaction. Browsers roll back as before.

- [#440](https://github.com/prisma-idb/prisma-idb/pull/440) [`c5497d2`](https://github.com/prisma-idb/prisma-idb/commit/c5497d28ed9617a09deb964d6863161bef944f54) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - The driver compares primary keys using its IndexedDB factory. Pass the matching `IDBKeyRange` constructor as `keyRange` when the global constructor is missing or comes from a different IndexedDB implementation. The driver uses that constructor for query ranges. You can set it on `createIDBRuntimeDriver`, `createIdbClient`, `createAutoMigratingIdbClient`, `createSyncIdbClient` or `createAutoMigratingSyncIdbClient`.

- [#499](https://github.com/prisma-idb/prisma-idb/pull/499) [`8002946`](https://github.com/prisma-idb/prisma-idb/commit/8002946a5c744528156003c0a8baa5c7fd7f7ec0) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - A client whose connection another upgrade closed now reconnects, and a migration's blocked timeout no longer rejects a running upgrade or lets a timed-out one apply later.

  - When another connection upgrades the database, the driver opens a new connection on its next query or transaction if the contract markers it last verified are unchanged. This covers two clients opened at once, where the second adds a sync space. Before, every later query failed with `IdbExecuteError: IDB store "..." not found`.
  - If a verified marker changed, the `app` marker appeared, or a marker can't be read, the query rejects with `contract markers changed or can't be read. Create a client with the current contract.` The driver stays rejected, so create the client again.
  - If the new connection fails to open for an ordinary IndexedDB reason, that query rejects and the next one tries again.
  - A closed driver stays closed.
  - If the driver sees its database deleted, while it is connected or while it reconnects, every later query rejects with `was deleted while the driver was disconnected`. The driver doesn't recreate an empty database. Before, a query after such a deletion failed with `IDB store "..." not found`.
  - A deletion the driver can't see isn't detected. If another client deletes and recreates the database while this driver has no open connection, and the contract markers match, the driver reconnects to the new database.
  - The 30-second blocked timeout stops once the upgrade starts. Before, a slow upgrade could still reject with "blocked" while it committed, so creating the auto-migrating client threw although the database had migrated. An upgrade whose blocked timeout already rejected no longer runs when it is unblocked later.

- [#442](https://github.com/prisma-idb/prisma-idb/pull/442) [`cb03796`](https://github.com/prisma-idb/prisma-idb/commit/cb03796c0e4805729e8447a485cb359ed6a5e73f) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Breaking: a driver `update` plan on a key with no row now writes nothing and returns no row. Before, it inserted the patch as a new row when the patch repeated the key. `put` is the operation that inserts. This matches the SQL and Mongo drivers, whose `UPDATE` and `updateOne` never insert. The client's own `updateFirst()` calls read the row first inside the same transaction, so they are unaffected; only code that sends `update` plans straight to the driver changes.

- [#443](https://github.com/prisma-idb/prisma-idb/pull/443) [`b14c595`](https://github.com/prisma-idb/prisma-idb/commit/b14c595e8fed19dda4974c038993f047e8452818) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Clients now check the database's contract marker before their first query or transaction, as Prisma 8's SQL runtime does, and warn when it is missing or names another contract.

  - A missing marker logs `CONTRACT.MARKER_MISSING`, a marker for another contract logs `CONTRACT.MARKER_MISMATCH`, and a marker the client can't read logs `CONTRACT.MARKER_UNREADABLE`. Warnings go to `console.warn`, and the operation still runs.
  - When the driver reconnects after another connection upgraded the database, the next query or transaction checks the marker again. If the driver refuses to reconnect because a contract marker changed or can't be read, the check logs `CONTRACT.MARKER_UNREADABLE` and the operation also fails with the driver's error.
  - The check runs before a middleware can answer a query from its cache.
  - `createIdbClient` and `createSyncIdbClient` warn on a database that you migrated without prisma-idb. Pass `verifyMarker: false` to `createIdbClient`, `createSyncIdbClient` or `createIdbRuntime` to skip the check.
  - The check compares the `"app"` marker. Extension spaces, such as the sync stores, keep their own marker rows and aren't compared.

## 0.17.0

No changes in this release.

## 0.16.1

## 0.16.0

## 0.15.1

## 0.15.0

## 0.14.1

## 0.14.0

## 0.13.0

### Patch Changes

- [#332](https://github.com/prisma-idb/prisma-idb/pull/332) [`e9c8575`](https://github.com/prisma-idb/prisma-idb/commit/e9c8575f2e7692121d5acc2d4abe6b9f73719ab6) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Roll back transaction scopes when an object store lookup fails so earlier writes cannot commit after the error. Preserve transaction-inactive error handling.

- [#346](https://github.com/prisma-idb/prisma-idb/pull/346) [`ca732f8`](https://github.com/prisma-idb/prisma-idb/commit/ca732f85663115176b2173665b58d0ff5499e663) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Build on Prisma 8 `8.0.0-rc.18`. No behavior change.

## 0.12.0

### Patch Changes

- [#290](https://github.com/prisma-idb/prisma-idb/pull/290) [`ef3cfac`](https://github.com/prisma-idb/prisma-idb/commit/ef3cfac839a45353b5df68d4569b0c2effe45f2a) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Explain that primary keys are immutable. Advise handling dependent records before deleting and recreating a row, because restrictive relations can block the delete and cascading relations can delete dependents.

- [#290](https://github.com/prisma-idb/prisma-idb/pull/290) [`7bf9398`](https://github.com/prisma-idb/prisma-idb/commit/7bf9398f141a0f14f5f9146aff69c50250eff850) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Reject primary-key-changing updates consistently instead of hanging or duplicating rows. Route synchronous cursor failures to operation errors, abort failed transactions, and settle pending scope operations on abort.

## 0.11.0

### Minor Changes

- [#281](https://github.com/prisma-idb/prisma-idb/pull/281) [`79e3121`](https://github.com/prisma-idb/prisma-idb/commit/79e3121ed740224b9e1a5b2d721654e83cfa966c) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Add index, key range and direction to the plan vocabulary. Breaking changes:

  - Rename the `index-get` plan to `get-all` (`IdbIndexGetPlan` is now `IdbGetAllPlan`) and its error code `INDEX_GET_FAILED` to `GET_ALL_FAILED`. `get-all` takes an optional `indexName`, `range` and `count`. Without `indexName` it reads the store, and without `range` it reads everything.
  - Every `range` field on `get-all`, `cursor-scan`, `count` and `keys` is now an `IdbKeyRangeDescriptor`, a plain object with bounds and open flags, instead of an `IDBKeyRange`. The driver builds the `IDBKeyRange` when it runs the plan.
  - `cursor-scan` `direction` accepts only `next` and `prev`.

  New fields: `scan-write` takes an optional `indexName` and `range`. A `cursor-scan` or `scan-write` with `take: 0` now returns no rows without opening a cursor, so `scan-write` no longer writes one row.

## 0.10.0

### Patch Changes

- [#277](https://github.com/prisma-idb/prisma-idb/pull/277) [`3dcdef1`](https://github.com/prisma-idb/prisma-idb/commit/3dcdef142b02d5e246542b2cae2c7db04fefa0cb) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Guard migration/runtime marker compatibility with a cross-package integration test.

## 0.9.1

### Patch Changes

- [#259](https://github.com/prisma-idb/prisma-idb/pull/259) [`9ae224d`](https://github.com/prisma-idb/prisma-idb/commit/9ae224d3a576a273bbcccb4ba5bc13d922e8c91d) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Tidy the plan executor. No behavior change.

  - Build op failure errors in one place. Error codes and messages are unchanged.
  - Choose the batch transaction mode with the same check as atomic plans.
  - Remove a no-op `upgradeneeded` handler and correct TSDoc that described the old behavior.

## 0.9.0

## 0.8.0

### Minor Changes

- [#234](https://github.com/prisma-idb/prisma-idb/pull/234) [`f89746c`](https://github.com/prisma-idb/prisma-idb/commit/f89746cfdeb2f4055bdc389efd64941f85d0886b) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Support Prisma `8.0.0-rc.12` (`prisma@8.0.0-rc.17`). The packages now depend on `@prisma/orm-framework` / `@prisma/orm-toolchain` `8.0.0-rc.12` and `@prisma/cli-engine` `0.6.1`.

  - IDB codecs declare a `dataType`, and the IDB target registers those data types, so `prisma contract emit` works again.
  - The PSL contract providers (`prismaIdbContract`, `sqlContractWithSync`) use the new multi-document parser API. Diagnostics point at the configured schema path.
  - The `prisma-idb` CLI no longer imports the removed `finalizeConfig`. The config section now resolves `contract.output` / `migrations.dir` itself.
  - To-one relations carry the `nullable` flag the emitter now requires. PSL derives it from the relation field (`User?`). `defineContract` derives it from the local FK fields and accepts an explicit `nullable` override.
  - `contract.d.ts` types an index without a `unique` flag as `unique: false`.
  - The sync server's Postgres `defineConfig` binds `DateTime` to the JS-`Date` codec (`pg/timestamptz-date@1`). rc.12's default Temporal codec needs a global `Temporal` that Node 24 does not provide, and IDB clients sync `Date`s. The column type is still `timestamptz`.
  - `applyPushEvent` turns ISO strings on `DateTime` fields back into `Date`s before writing, because push payloads arrive as JSON.

  Re-emitted contracts keep the same `storageHash`, so existing IndexedDB databases need no migration.

## 0.7.0

### Minor Changes

- [#231](https://github.com/prisma-idb/prisma-idb/pull/231) [`78131cf`](https://github.com/prisma-idb/prisma-idb/commit/78131cffdb4bbb02ec91bf6a0a57bb72d193f4a2) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Adds key-only reads. A new `IdbKeysPlan` (`getKey(range)` for a single key, `getAllKeys(range, take)` otherwise) returns `{ key }` rows without deserializing records, with a new `KEYS_FAILED` error code. `client-idb` uses it for lookups that only ask "does a row with this primary key exist": foreign-key validation on create/update, the `setDefault` default-exists check, and `restrict` on shared-primary-key 1:1 relations. Lookups that need row values (cascades, `setNull`, upsert, non-primary-key targets, compound parent keys) are unchanged.

  Fixes a bug on the same path: a valid foreign key pointing at a `DateTime`-keyed parent was rejected with a false "FK violation", because two equal `Date` objects never compare `===`. Key-only lookups compare by IndexedDB key equality, so these now pass. The paths that later join on such a foreign key compare the same way now: referential actions (`cascade`, `restrict`, `setNull`, `setDefault`, `onUpdate` change detection) and `include()`. Without that, the child would have been silently orphaned when its parent was deleted, and never loaded by `include()`.

  `driver-idb` exports `IdbKeysPlan`; anything exhaustively switching over `IdbAtomicPlan` needs a `"keys"` case. `sync-extension-idb` treats `keys` as an untracked read.

- [#231](https://github.com/prisma-idb/prisma-idb/pull/231) [`78131cf`](https://github.com/prisma-idb/prisma-idb/commit/78131cffdb4bbb02ec91bf6a0a57bb72d193f4a2) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - The ORM `.count()` terminal and count-only `aggregate()` now use IndexedDB's native `count()` (`store.count(range)` / `index.count(range)`) through a new `IdbCountPlan`, instead of materializing every matching row just to measure the array. Native count is used only when the result cardinality is fully determined by the store/index and key range: no in-memory filter, no OR-union (which could double-count), and no `multiEntry` or compound index. `skip`/`take` are applied arithmetically to the native total. Everything else keeps the previous materialized behavior, so results are unchanged. Failures surface as `IdbExecuteError` with the new `COUNT_FAILED` code.

  `driver-idb` exports `IdbCountPlan`; anything exhaustively switching over `IdbAtomicPlan` needs a `"count"` case. `sync-extension-idb` treats `count` as an untracked read.

### Patch Changes

- [#231](https://github.com/prisma-idb/prisma-idb/pull/231) [`9c30fa9`](https://github.com/prisma-idb/prisma-idb/commit/9c30fa9f696b4d4cc6abf16b88ebcd6e57606994) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `add` and `put` now return the generated key for `autoIncrement` stores. IndexedDB writes the generated key only into its stored copy, so a `create()` that left out an `autoIncrement` key used to return the row without it.

  `createSyncIdbClient` now throws if a synced model's store uses `@default(autoincrement())`. Each device generates its own sequence, so records created offline on two devices get the same key and collide on the server. Use `@default(uuid())` or `@default(cuid())` for synced models, or leave the model out of `trackedModels`.

- [#231](https://github.com/prisma-idb/prisma-idb/pull/231) [`78131cf`](https://github.com/prisma-idb/prisma-idb/commit/78131cffdb4bbb02ec91bf6a0a57bb72d193f4a2) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - A request issued on a transaction that has already auto-committed (typically an `await` on something that isn't an IndexedDB request between two operations, see ADR 005/007) now fails with an `IdbExecuteError` coded `TRANSACTION_INACTIVE` and a message explaining the rule, instead of surfacing a bare `TransactionInactiveError`/`InvalidStateError` DOMException. The original exception is kept as `cause`. `IdbTransactionScope.execute()` no longer reports a finished transaction as `STORE_NOT_FOUND`, and an unrecognized plan kind (for example from a stale `driver-idb` build) now rejects with an error instead of never settling.

## 0.6.1

### Patch Changes

- [#229](https://github.com/prisma-idb/prisma-idb/pull/229) [`a2d2d04`](https://github.com/prisma-idb/prisma-idb/commit/a2d2d0446ea91f34b68e6113be1f251beae87db1) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Publish the Prisma 8 packages under the `@prisma-idb` scope.

## 0.6.0

### Minor Changes

- [#215](https://github.com/prisma-idb/prisma-idb/pull/215) [`a536222`](https://github.com/prisma-idb/prisma-idb/commit/a536222379c2d16ddd66c75ae0c0e4e948ea67a0) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `IdbRuntime.execute()` is split into `query()` (returns rows, as an `AsyncIterableResult<Row>`) and `execute()` (returns `RuntimeStatementStats` — `{ affectedRows }` — for statements run purely for their side effects), mirroring the upstream `RuntimeCore` split. Every internal call site (`client-idb`'s store accessor, relation loader, mutation executor) has moved to `query()`.

  Alongside the split, `driver-idb`'s delete execution now walks a cursor instead of calling `store.delete(key)` directly, so both single-key and range (`deleteMany`) deletes echo back the rows they actually removed and report an accurate `affectedRows` count — previously delete always resolved with an empty result regardless of what was deleted.

  **Breaking:** anything constructing or calling `IdbRuntime` directly (not through `client-idb`'s generated client) must switch its read paths from `execute()` to `query()`; `execute()` now returns statement stats, not rows.

### Patch Changes

- [#215](https://github.com/prisma-idb/prisma-idb/pull/215) [`a536222`](https://github.com/prisma-idb/prisma-idb/commit/a536222379c2d16ddd66c75ae0c0e4e948ea67a0) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Moves every package off the archived `@prisma-next/*`-scoped fork onto the packages it merged into upstream: `@prisma/orm-framework`, `@prisma/orm-postgres`, `@prisma/orm-toolchain`, and `@prisma/cli-engine`, all pinned to `8.0.0-rc.5`. This is a mechanical import-path rewrite with no behavior change on its own — the migration content-hash format (bare hex, no `sha256:` prefix) already shipped in an earlier release and is unaffected.

  Config files that consuming apps author now follow the upstream-unified `prisma.config.ts` / `prisma.config.postgres.ts` naming (replacing `prisma-next.config.ts`), matching the same `@prisma/cli-engine` envelope every other ORM family uses.

## 0.5.0

## 0.4.0

## 0.3.0

## 0.2.0

## 0.1.2

### Patch Changes

- [#201](https://github.com/prisma-idb/prisma-idb/pull/201) [`d7b767b`](https://github.com/prisma-idb/prisma-idb/commit/d7b767b74dd113f9f8758ef7718c0272a8ddc247) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Better create operations using separate "add" plan instead of overwriting with "put", improved migration hash validation, better onDelete referential actions handling, improved auto-migration client behavior

## 0.1.1

### Patch Changes

- [#195](https://github.com/prisma-idb/prisma-idb/pull/195) [`52183bd`](https://github.com/prisma-idb/prisma-idb/commit/52183bdf47848eec028daae53b7328db945dbb78) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - add README files to all packages

## 0.1.0

### Minor Changes

- Initial release of the @prisma-next-idb family — a ground-up rewrite using the Prisma extension framework with ContractSpace-driven runtime, replacing the manifest-based generator approach.
