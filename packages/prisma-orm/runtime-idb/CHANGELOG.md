# @prisma-idb/runtime-idb

## 0.18.1

### Patch Changes

- Updated dependencies []:
  - @prisma-idb/adapter-idb@0.18.1
  - @prisma-idb/driver-idb@0.18.1

## 0.18.0

### Minor Changes

- [#414](https://github.com/prisma-idb/prisma-idb/pull/414) [`613616a`](https://github.com/prisma-idb/prisma-idb/commit/613616a95d3210bbdb086e75a71bb6cbe9fbd32b) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Middleware now observes statements inside transactions: `db.transaction()` and the scoped reads and writes of nested, cascading and foreign-key-checked mutations. Before, those statements bypassed middleware, so a cache was never told about a transactional write.

  - The transaction is an activity with `ctx.scope === "transaction"`, and each statement is an activity beneath it. Their `activityStarted`, `beforeEncode`, `onRow` and `activityEnded` hooks are called but not awaited, because IndexedDB commits a transaction that waits. An async `beforeEncode` logs one `IDB.MIDDLEWARE_ASYNC_IN_TRANSACTION` warning per client.
  - A synchronous throw from `activityStarted` or `beforeEncode` fails the statement and aborts the transaction, as in upstream Prisma. Any other hook error, including a rejected hook promise, is logged to `ctx.log` as `{ event, middleware, error }` and doesn't fail the statement; errors from the transaction's own `activityEnded` hooks are the exception, logging as `{ event, error }` without `middleware`, because the framework reports them together. An error from the transaction's own `activityStarted` rejects before the transaction opens.
  - `onRow` runs for statements that return rows, not for writes. `intercept` hooks are skipped, so a cache never answers a read inside a transaction.
  - When IndexedDB commits or aborts, every statement and then the transaction get `activityFinalized` with `committed`, `rolled-back` or `unknown`. `commit()` settles after those hooks, also when it rejects. A hook that throws after the commit is logged and doesn't fail `commit()`, where upstream would rethrow.
  - Without a `ctx` passed to `createIdbRuntime`, which the client factories never do, `ctx.log.warn` and `ctx.log.error` now write to the console. Before they were silent, so a middleware's existing `warn` and `error` calls now print.
  - `createAutoMigratingIdbClient` accepts `middleware`, like `createIdbClient`.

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

- [#443](https://github.com/prisma-idb/prisma-idb/pull/443) [`b14c595`](https://github.com/prisma-idb/prisma-idb/commit/b14c595e8fed19dda4974c038993f047e8452818) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Clients now check the database's contract marker before their first query or transaction, as Prisma 8's SQL runtime does, and warn when it is missing or names another contract.

  - A missing marker logs `CONTRACT.MARKER_MISSING`, a marker for another contract logs `CONTRACT.MARKER_MISMATCH`, and a marker the client can't read logs `CONTRACT.MARKER_UNREADABLE`. Warnings go to `console.warn`, and the operation still runs.
  - When the driver reconnects after another connection upgraded the database, the next query or transaction checks the marker again. If the driver refuses to reconnect because a contract marker changed or can't be read, the check logs `CONTRACT.MARKER_UNREADABLE` and the operation also fails with the driver's error.
  - The check runs before a middleware can answer a query from its cache.
  - `createIdbClient` and `createSyncIdbClient` warn on a database that you migrated without prisma-idb. Pass `verifyMarker: false` to `createIdbClient`, `createSyncIdbClient` or `createIdbRuntime` to skip the check.
  - The check compares the `"app"` marker. Extension spaces, such as the sync stores, keep their own marker rows and aren't compared.

- Updated dependencies [[`89f37da`](https://github.com/prisma-idb/prisma-idb/commit/89f37da3fcf610ab24eaa2b512ec522bab8e9da2), [`fb4b41b`](https://github.com/prisma-idb/prisma-idb/commit/fb4b41b9a17c061da674ae35ebe7a4a1da6ed5ac), [`c5497d2`](https://github.com/prisma-idb/prisma-idb/commit/c5497d28ed9617a09deb964d6863161bef944f54), [`8002946`](https://github.com/prisma-idb/prisma-idb/commit/8002946a5c744528156003c0a8baa5c7fd7f7ec0), [`cb03796`](https://github.com/prisma-idb/prisma-idb/commit/cb03796c0e4805729e8447a485cb359ed6a5e73f), [`b14c595`](https://github.com/prisma-idb/prisma-idb/commit/b14c595e8fed19dda4974c038993f047e8452818), [`e6a8db4`](https://github.com/prisma-idb/prisma-idb/commit/e6a8db43470c1023a3ae77a94e12d8341fd64d7d), [`2684f32`](https://github.com/prisma-idb/prisma-idb/commit/2684f3274ab389fb763b863a51c438b63cc785ea)]:
  - @prisma-idb/adapter-idb@0.18.0
  - @prisma-idb/driver-idb@0.18.0

## 0.17.0

### Patch Changes

- Updated dependencies []:
  - @prisma-idb/adapter-idb@0.17.0
  - @prisma-idb/driver-idb@0.17.0

## 0.16.1

### Patch Changes

- Updated dependencies []:
  - @prisma-idb/adapter-idb@0.16.1
  - @prisma-idb/driver-idb@0.16.1

## 0.16.0

### Patch Changes

- Updated dependencies []:
  - @prisma-idb/driver-idb@0.16.0
  - @prisma-idb/adapter-idb@0.16.0

## 0.15.1

### Patch Changes

- Updated dependencies []:
  - @prisma-idb/driver-idb@0.15.1
  - @prisma-idb/adapter-idb@0.15.1

## 0.15.0

### Patch Changes

- Updated dependencies []:
  - @prisma-idb/driver-idb@0.15.0
  - @prisma-idb/adapter-idb@0.15.0

## 0.14.1

### Patch Changes

- Updated dependencies []:
  - @prisma-idb/driver-idb@0.14.1
  - @prisma-idb/adapter-idb@0.14.1

## 0.14.0

### Patch Changes

- Updated dependencies [[`1bebea5`](https://github.com/prisma-idb/prisma-idb/commit/1bebea51f01e9f8b3e56c0773d03764c4bb12806)]:
  - @prisma-idb/adapter-idb@0.14.0
  - @prisma-idb/driver-idb@0.14.0

## 0.13.0

### Minor Changes

- [#346](https://github.com/prisma-idb/prisma-idb/pull/346) [`ca732f8`](https://github.com/prisma-idb/prisma-idb/commit/ca732f85663115176b2173665b58d0ff5499e663) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Build on Prisma 8 `8.0.0-rc.18`, whose middleware hooks are activity hooks. Replace `beforeQuery` and `beforeExecute` with `beforeEncode`, `interceptQuery` and `interceptExecute` with `intercept.onQuery` and `intercept.onExecute`, and `afterQuery` and `afterExecute` with `activityEnded`. Keep per-statement state in `ctx.state(key)` instead of `ctx.planExecutionId`. `IdbRuntimeOptions.ctx` takes `ActivityContextFields`. Statements inside `transaction()` still bypass middleware.

### Patch Changes

- [#342](https://github.com/prisma-idb/prisma-idb/pull/342) [`5d109cb`](https://github.com/prisma-idb/prisma-idb/commit/5d109cb0411f600362210960bd77e4fd441e4060) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Prevent filtered and ordered reads from sharing incorrect middleware cache entries. Hash structured closure identity and use fresh hashes for opaque closures whose captured state cannot be determined.

- Updated dependencies [[`ac13083`](https://github.com/prisma-idb/prisma-idb/commit/ac13083d3b9fe0493d6212d0a16626f8263aa77f), [`5d109cb`](https://github.com/prisma-idb/prisma-idb/commit/5d109cb0411f600362210960bd77e4fd441e4060), [`21821d3`](https://github.com/prisma-idb/prisma-idb/commit/21821d3b7209f811c836617214be78ad508ee251), [`e9c8575`](https://github.com/prisma-idb/prisma-idb/commit/e9c8575f2e7692121d5acc2d4abe6b9f73719ab6), [`ca732f8`](https://github.com/prisma-idb/prisma-idb/commit/ca732f85663115176b2173665b58d0ff5499e663), [`ca732f8`](https://github.com/prisma-idb/prisma-idb/commit/ca732f85663115176b2173665b58d0ff5499e663)]:
  - @prisma-idb/adapter-idb@0.13.0
  - @prisma-idb/driver-idb@0.13.0

## 0.12.0

### Patch Changes

- Updated dependencies [[`ef3cfac`](https://github.com/prisma-idb/prisma-idb/commit/ef3cfac839a45353b5df68d4569b0c2effe45f2a), [`7bf9398`](https://github.com/prisma-idb/prisma-idb/commit/7bf9398f141a0f14f5f9146aff69c50250eff850)]:
  - @prisma-idb/driver-idb@0.12.0
  - @prisma-idb/adapter-idb@0.12.0

## 0.11.0

### Patch Changes

- Updated dependencies [[`79e3121`](https://github.com/prisma-idb/prisma-idb/commit/79e3121ed740224b9e1a5b2d721654e83cfa966c)]:
  - @prisma-idb/driver-idb@0.11.0
  - @prisma-idb/adapter-idb@0.11.0

## 0.10.0

### Patch Changes

- [#277](https://github.com/prisma-idb/prisma-idb/pull/277) [`08ee7c5`](https://github.com/prisma-idb/prisma-idb/commit/08ee7c5bf75eaeb2f40fac8ee83fd4187d473d3e) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Correct the middleware context comment: the framework creates a new execution id for every query and execute call.

- Updated dependencies [[`a4fd04b`](https://github.com/prisma-idb/prisma-idb/commit/a4fd04b06cae21eee2ad2d2d02dcb98793725839), [`3dcdef1`](https://github.com/prisma-idb/prisma-idb/commit/3dcdef142b02d5e246542b2cae2c7db04fefa0cb)]:
  - @prisma-idb/adapter-idb@0.10.0
  - @prisma-idb/driver-idb@0.10.0

## 0.9.1

### Patch Changes

- [#259](https://github.com/prisma-idb/prisma-idb/pull/259) [`8775088`](https://github.com/prisma-idb/prisma-idb/commit/877508838881c9f0e77222458628475d7ffd7a57) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Move the built-in `contentHash` plan reduction into its own function. No behavior change.

- Updated dependencies [[`8775088`](https://github.com/prisma-idb/prisma-idb/commit/877508838881c9f0e77222458628475d7ffd7a57), [`9ae224d`](https://github.com/prisma-idb/prisma-idb/commit/9ae224d3a576a273bbcccb4ba5bc13d922e8c91d)]:
  - @prisma-idb/adapter-idb@0.9.1
  - @prisma-idb/driver-idb@0.9.1

## 0.9.0

### Patch Changes

- Updated dependencies []:
  - @prisma-idb/adapter-idb@0.9.0
  - @prisma-idb/driver-idb@0.9.0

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

### Patch Changes

- Updated dependencies [[`f89746c`](https://github.com/prisma-idb/prisma-idb/commit/f89746cfdeb2f4055bdc389efd64941f85d0886b)]:
  - @prisma-idb/driver-idb@0.8.0
  - @prisma-idb/adapter-idb@0.8.0

## 0.7.0

### Patch Changes

- Updated dependencies [[`9c30fa9`](https://github.com/prisma-idb/prisma-idb/commit/9c30fa9f696b4d4cc6abf16b88ebcd6e57606994), [`78131cf`](https://github.com/prisma-idb/prisma-idb/commit/78131cffdb4bbb02ec91bf6a0a57bb72d193f4a2), [`468fa2f`](https://github.com/prisma-idb/prisma-idb/commit/468fa2fc8a1eb36aaf5c3dd555b554da4e2ce6c0), [`78131cf`](https://github.com/prisma-idb/prisma-idb/commit/78131cffdb4bbb02ec91bf6a0a57bb72d193f4a2), [`78131cf`](https://github.com/prisma-idb/prisma-idb/commit/78131cffdb4bbb02ec91bf6a0a57bb72d193f4a2), [`78131cf`](https://github.com/prisma-idb/prisma-idb/commit/78131cffdb4bbb02ec91bf6a0a57bb72d193f4a2)]:
  - @prisma-idb/driver-idb@0.7.0
  - @prisma-idb/adapter-idb@0.7.0

## 0.6.1

### Patch Changes

- [#229](https://github.com/prisma-idb/prisma-idb/pull/229) [`a2d2d04`](https://github.com/prisma-idb/prisma-idb/commit/a2d2d0446ea91f34b68e6113be1f251beae87db1) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Publish the Prisma 8 packages under the `@prisma-idb` scope.

- Updated dependencies [[`a2d2d04`](https://github.com/prisma-idb/prisma-idb/commit/a2d2d0446ea91f34b68e6113be1f251beae87db1)]:
  - @prisma-idb/adapter-idb@0.6.1
  - @prisma-idb/driver-idb@0.6.1

## 0.6.0

### Minor Changes

- [#215](https://github.com/prisma-idb/prisma-idb/pull/215) [`a536222`](https://github.com/prisma-idb/prisma-idb/commit/a536222379c2d16ddd66c75ae0c0e4e948ea67a0) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `IdbRuntime.execute()` is split into `query()` (returns rows, as an `AsyncIterableResult<Row>`) and `execute()` (returns `RuntimeStatementStats` — `{ affectedRows }` — for statements run purely for their side effects), mirroring the upstream `RuntimeCore` split. Every internal call site (`client-idb`'s store accessor, relation loader, mutation executor) has moved to `query()`.

  Alongside the split, `driver-idb`'s delete execution now walks a cursor instead of calling `store.delete(key)` directly, so both single-key and range (`deleteMany`) deletes echo back the rows they actually removed and report an accurate `affectedRows` count — previously delete always resolved with an empty result regardless of what was deleted.

  **Breaking:** anything constructing or calling `IdbRuntime` directly (not through `client-idb`'s generated client) must switch its read paths from `execute()` to `query()`; `execute()` now returns statement stats, not rows.

### Patch Changes

- [#215](https://github.com/prisma-idb/prisma-idb/pull/215) [`a536222`](https://github.com/prisma-idb/prisma-idb/commit/a536222379c2d16ddd66c75ae0c0e4e948ea67a0) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Moves every package off the archived `@prisma-next/*`-scoped fork onto the packages it merged into upstream: `@prisma/orm-framework`, `@prisma/orm-postgres`, `@prisma/orm-toolchain`, and `@prisma/cli-engine`, all pinned to `8.0.0-rc.5`. This is a mechanical import-path rewrite with no behavior change on its own — the migration content-hash format (bare hex, no `sha256:` prefix) already shipped in an earlier release and is unaffected.

  Config files that consuming apps author now follow the upstream-unified `prisma.config.ts` / `prisma.config.postgres.ts` naming (replacing `prisma-next.config.ts`), matching the same `@prisma/cli-engine` envelope every other ORM family uses.

- Updated dependencies [[`a536222`](https://github.com/prisma-idb/prisma-idb/commit/a536222379c2d16ddd66c75ae0c0e4e948ea67a0), [`a536222`](https://github.com/prisma-idb/prisma-idb/commit/a536222379c2d16ddd66c75ae0c0e4e948ea67a0)]:
  - @prisma-next-idb/driver-idb@0.6.0
  - @prisma-next-idb/adapter-idb@0.6.0

## 0.5.0

### Patch Changes

- Updated dependencies [[`dc9b4ec`](https://github.com/prisma-idb/prisma-idb/commit/dc9b4eceb33e3f94898a4eae28e3f9ba3886bc09)]:
  - @prisma-next-idb/adapter-idb@0.5.0
  - @prisma-next-idb/driver-idb@0.5.0

## 0.4.0

### Patch Changes

- Updated dependencies []:
  - @prisma-next-idb/adapter-idb@0.4.0
  - @prisma-next-idb/driver-idb@0.4.0

## 0.3.0

### Patch Changes

- Updated dependencies []:
  - @prisma-next-idb/adapter-idb@0.3.0
  - @prisma-next-idb/driver-idb@0.3.0

## 0.2.0

### Patch Changes

- Updated dependencies []:
  - @prisma-next-idb/driver-idb@0.2.0
  - @prisma-next-idb/adapter-idb@0.2.0

## 0.1.2

### Patch Changes

- [#201](https://github.com/prisma-idb/prisma-idb/pull/201) [`d7b767b`](https://github.com/prisma-idb/prisma-idb/commit/d7b767b74dd113f9f8758ef7718c0272a8ddc247) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Better create operations using separate "add" plan instead of overwriting with "put", improved migration hash validation, better onDelete referential actions handling, improved auto-migration client behavior

- Updated dependencies [[`d7b767b`](https://github.com/prisma-idb/prisma-idb/commit/d7b767b74dd113f9f8758ef7718c0272a8ddc247)]:
  - @prisma-next-idb/driver-idb@0.1.2
  - @prisma-next-idb/adapter-idb@0.1.2

## 0.1.1

### Patch Changes

- [#195](https://github.com/prisma-idb/prisma-idb/pull/195) [`52183bd`](https://github.com/prisma-idb/prisma-idb/commit/52183bdf47848eec028daae53b7328db945dbb78) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - add README files to all packages

- Updated dependencies [[`52183bd`](https://github.com/prisma-idb/prisma-idb/commit/52183bdf47848eec028daae53b7328db945dbb78)]:
  - @prisma-next-idb/adapter-idb@0.1.1
  - @prisma-next-idb/driver-idb@0.1.1

## 0.1.0

### Minor Changes

- Initial release of the @prisma-next-idb family — a ground-up rewrite using the Prisma extension framework with ContractSpace-driven runtime, replacing the manifest-based generator approach.

### Patch Changes

- Updated dependencies []:
  - @prisma-next-idb/adapter-idb@0.1.0
  - @prisma-next-idb/driver-idb@0.1.0
