# @prisma-idb/client-idb

## 0.18.1

### Patch Changes

- [#555](https://github.com/prisma-idb/prisma-idb/pull/555) [`acf28a2`](https://github.com/prisma-idb/prisma-idb/commit/acf28a278f3a304372b3a76a8475b8b1a96c5739) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `SetDefault` now sets a nullable foreign key without a default to `null`, as Postgres does.

  - Before, deleting or updating the parent failed with "no default is registered for that field".
  - A required foreign key still needs a literal default.

- [#559](https://github.com/prisma-idb/prisma-idb/pull/559) [`8c75c0d`](https://github.com/prisma-idb/prisma-idb/commit/8c75c0d4b3676ab90c977fd5aa045010a8761aba) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - An update now checks the foreign keys it sets when Postgres does: only for the rows it changes, and after the `onUpdate` actions queued before the check.

  - An update that matches no row returns `null`, `[]` or `0`, even if the data names a missing parent. Before, it failed with "FK violation".
  - An update in a cycle of foreign keys succeeds when a cascade gives the other row the value it needs.
  - When a `Restrict` or `NoAction` and the row's own foreign key would both reject an update, the error is now the one about the children.

- [#561](https://github.com/prisma-idb/prisma-idb/pull/561) [`e67ed2e`](https://github.com/prisma-idb/prisma-idb/commit/e67ed2e76259ba3c71960f4693c0f4bbd08443b4) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `select()` and `include()` now shape the rows that writes return, as in Prisma 8.

  - Before, `create`, `createAll`, `updateFirst`, `updateAll`, `upsert`, `delete` and `deleteAll` ignored both calls and returned whole rows without relations. The return types now match too.
  - The relations are read in the write's own transaction, so a failed read also undoes the write.
  - If you call `select()` before a write and use other fields of the returned row, add those fields to `select()` or remove the call.

- Updated dependencies [[`c79ca0c`](https://github.com/prisma-idb/prisma-idb/commit/c79ca0c3fc9b0d5ec74ed8f0f23864eac7a23426), [`27adfa2`](https://github.com/prisma-idb/prisma-idb/commit/27adfa29a53f395aa6ecad23111cbaf63a6b94fd)]:
  - @prisma-idb/target-idb@0.18.1
  - @prisma-idb/adapter-idb@0.18.1
  - @prisma-idb/runtime-idb@0.18.1
  - @prisma-idb/driver-idb@0.18.1

## 0.18.0

### Minor Changes

- [#417](https://github.com/prisma-idb/prisma-idb/pull/417) [`142b1c8`](https://github.com/prisma-idb/prisma-idb/commit/142b1c898035f68bfe0b96cc41c7e630ef021f14) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `Float` aggregates accept infinite operands.

  - **`sum` and `avg`.** One infinity sign propagates to the result. Mixed signs return `NaN`.
  - **`min` and `max`.** The infinities sort at the extremes.
  - **PostgreSQL.** It returns the same results when no finite input overflows its accumulator first.
  - **`NaN` and overflow.** A stored `NaN` throws a `TypeError`. A total of finite values that overflows throws a `RangeError`.

- [#401](https://github.com/prisma-idb/prisma-idb/pull/401) [`587cdff`](https://github.com/prisma-idb/prisma-idb/commit/587cdff582b6b4580d3bb1c072375266858e7185) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - PSL schemas take `@onCreate(fn())` and `@onUpdate(fn())`, as in upstream Prisma 8. The client runs the generator function when a record is created or updated. The functions are `now()` on `DateTime` fields, and `uuid()`, `uuid(7)`, `cuid(2)`, `ulid()`, `nanoid(size?)` and `ksuid()` on `String` fields. Generated values may now sit on optional fields; an explicit `null` still wins.

  Breaking: Prisma 8 removed some Prisma 6 forms, and `contract emit` now refuses them, naming what to write instead:

  - `@default(uuid())` and `@default(cuid())`: write `@onCreate(uuid())` and `@onCreate(cuid(2))` (`PSL_GENERATOR_IN_DEFAULT`).
  - `@updatedAt` and the `temporal.updatedAt()` type: write `DateTime @onCreate(now()) @onUpdate(now())`.

  TypeScript contracts write the same generators with upstream's `gen` helpers, from `@prisma-idb/family-idb/contract-ts`: `defaults: { id: { onCreate: gen.uuid(7) }, updatedAt: { onCreate: gen.now(), onUpdate: gen.now() } }`. Each call resolves through the same functions as PSL. Breaking: `uuidv4()`, `uuidv7()`, `cuid2()` and `updatedAt()` are removed; write `{ onCreate: gen.uuid() }`, `{ onCreate: gen.uuid(7) }`, `{ onCreate: gen.cuid(2) }` and `{ onCreate: gen.now(), onUpdate: gen.now() }`. `now()` and `autoincrement()` are unchanged.

  A primary key never changes, so any `@onUpdate(...)` on a key field is refused. The code `IDB_TEMPORAL_UPDATED_AT_ON_KEY_FIELD` is renamed `IDB_ON_UPDATE_ON_KEY_FIELD`.

  The rewritten schema or contract emits the same contract, so existing databases need no migration. A schema shared with a SQL sync server now means the same thing on both sides. `@default(now())` and `@default(autoincrement())` are unchanged.

- [#413](https://github.com/prisma-idb/prisma-idb/pull/413) [`5df822e`](https://github.com/prisma-idb/prisma-idb/commit/5df822e176381eae26d04ced9aae0b6a39de8ba0) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `createAutoMigratingIdbClient` now chooses each contract space's migration path by the invariants the head requires, and records the invariants it provided on the marker. Before, it compared hashes only, ignored a head's required invariants, and took an arbitrary migration when two ended at the same contract.

  - It takes the shortest path from the marker to the head whose migrations provide every required invariant the marker lacks. The marker keeps the invariants it already had and adds the new ones, including for a path that has no operations.
  - A database already at the head hash runs a path when the head requires an invariant its marker lacks, for example a data fix from the head to itself. A space whose head requires invariants refuses a database at the head hash whose marker doesn't record them, unless a migration from the head provides them. The error says how to fix that without deleting data, and names deleting the local database as a last resort.
  - If no path reaches the head or provides a required invariant, the client throws before it applies anything. The error names the space and the missing invariant, and names the cycle when the migrations form one.
  - A bundle that has two migration packages with the same name is refused, for every space, including one already at its head. The client applies the exact package chosen for each step, even when two packages store the same hash.
  - Migrations planned by `prisma-idb` record no invariants unless an operation in `migration.ts` carries an `invariantId`.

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

- [#398](https://github.com/prisma-idb/prisma-idb/pull/398) [`d5e1761`](https://github.com/prisma-idb/prisma-idb/commit/d5e176191e3d219451e981af380ce07ba3cb0d4a) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Follow the API changes Prisma made up to `8.0.0-rc.24`.

  - IDB codecs follow the new codec model: each data type reads and spells its own JSON form, and `codecValueToJson` and `codecValueFromJson` from `@prisma-idb/target-idb/runtime` replace a codec's `encodeJson` and `decodeJson`.
  - Value objects live in storage, as Prisma now stores them. `decodeJsonRecord` takes the whole contract instead of its domain.
  - The CLI migration runner refuses with `MIGRATION.IDB_CLI_UNSUPPORTED`, replacing `IDB-RUNNER-CLI-UNSUPPORTED`.
  - The Postgres sync config uses Prisma's own `DateTime`, which is now `timestamptz(3)` read as a JavaScript `Date`. An existing server database needs a one-time migration of each `DateTime` column to `timestamptz(3)`; see "Upgrade a database created before 0.10" in the sync server docs. The injected `Changelog.id` uses `@onCreate(uuid(7))`, because SQL `@default` now sets database defaults only.
  - Postgres clients take `contract: contractFromJson<Contract>(json)` in place of `contractJson`.

### Patch Changes

- [#520](https://github.com/prisma-idb/prisma-idb/pull/520) [`c20ef69`](https://github.com/prisma-idb/prisma-idb/commit/c20ef6934e570fc7f99cf28f9728b167f7dd4fc3) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Only the relation that holds the foreign key can declare referential actions, as in Prisma.

  - **TypeScript (breaking).** `onDelete` and `onUpdate` are allowed only on a `"N:1"` relation. The `RelationDef` type rejects them on `"1:N"` and `"1:1"`, and contract validation reports `IDB_RELATION_ACTION_NOT_ON_FOREIGN_KEY`. Move each action to the child's `"N:1"` relation, and add that relation if it is missing. For a one-to-one relation, declare the side that holds the foreign key as `"N:1"`.
  - **PSL back-relation lists (breaking).** `posts Post[] @relation(onDelete: Cascade)` fails with `IDB_RELATION_ACTION_NOT_ON_FOREIGN_KEY`, and `fields` or `references` on a list fails with `IDB_INVALID_RELATION`. Before, they were dropped without a warning.
  - **Removed diagnostic.** `IDB_CONFLICTING_RELATION_ACTIONS` is gone, because only one side can declare an action.
  - **Contract format (breaking).** Model storage lists every `"N:1"` relation and its actions in `storage.foreignKeys`, in declaration order. It replaces the `storage.relations` map, and `IdbForeignKeyStorage` replaces `IdbRelationStorage`. Re-emit contracts: the client ignores actions in a `contract.json` emitted by an older version and applies `Restrict`.

- [#500](https://github.com/prisma-idb/prisma-idb/pull/500) [`89f37da`](https://github.com/prisma-idb/prisma-idb/commit/89f37da3fcf610ab24eaa2b512ec522bab8e9da2) Thanks [@kryyo1441](https://github.com/kryyo1441)! - `new IdbAdapter()` no longer takes a codec lookup.

  - The adapter never read the lookup, so query plans and results are the same as before.
  - If you construct `IdbAdapter` yourself, remove the argument: `new IdbAdapter(idbCodecLookup)` becomes `new IdbAdapter()`. TypeScript reports the old call as an error.

- [#362](https://github.com/prisma-idb/prisma-idb/pull/362) [`f50b91a`](https://github.com/prisma-idb/prisma-idb/commit/f50b91a5681688ba795951a6d2a412e0735b24a0) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Decode codec-backed literal defaults when creating records so tagged date defaults produce fresh native Date values after contract JSON serialization.

- [#423](https://github.com/prisma-idb/prisma-idb/pull/423) [`a704570`](https://github.com/prisma-idb/prisma-idb/commit/a7045700eddf6b4341b42dccbc60d0d622984c65) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Relation includes and `groupBy` now treat numerically equal `Decimal` spellings as one value, as foreign-key checks, filters and unique constraints already did. Before, a child with foreign key `"1.00"` passed the foreign-key check against parent `"1"` but its include returned `null`, and grouping `"1"`, `"1.0"` and `"1e0"` gave three groups. `@prisma-idb/target-idb/runtime` exports `decimalIdentityToken`, which gives each Decimal value one spelling for use as a key.

  `groupBy` compares Decimal lists element by element, preserving their order and length. The group key keeps the first matching row's stored spellings.

  Updating a referenced `Decimal` field to a numerically equal spelling, such as `"5"` to `"5.0"`, is no longer treated as a change to the key. Before, `onUpdate: Restrict` refused it when children existed and `onUpdate: Cascade` rewrote the children. Comparing very long Decimal text with long runs of zeros is also linear instead of quadratic.

- [#537](https://github.com/prisma-idb/prisma-idb/pull/537) [`fb4b41b`](https://github.com/prisma-idb/prisma-idb/commit/fb4b41b9a17c061da674ae35ebe7a4a1da6ed5ac) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - A delete-side `SetDefault` can take a unique value that another row removed by the same delete holds, as in Postgres.

  - **Freed values.** The holding row leaves its store early, after the rows that reference it, so the child's update doesn't fail with a `ConstraintError`. Removing a node from a linked list whose unique `prevId` resets to a default works. Decimal values match by number, so a row holding `"1.00"` frees the value `1`. `-0` and `0` also count as the same value.
  - **Known difference.** When a row still references the holding row, or a deleted row below it, through an action that hasn't run yet, the delete fails with an error that names the row whose references you need to change or delete first. Postgres accepts some of these deletes, for example when a `SetNull` action or a `Cascade` handles that reference.
  - **Rollback under `fake-indexeddb`.** When a write inside a transaction scope fails after an earlier write, `fake-indexeddb` no longer throws a second, unhandled `ConstraintError` while it undoes the transaction. Browsers roll back as before.

- [#440](https://github.com/prisma-idb/prisma-idb/pull/440) [`c5497d2`](https://github.com/prisma-idb/prisma-idb/commit/c5497d28ed9617a09deb964d6863161bef944f54) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - The driver compares primary keys using its IndexedDB factory. Pass the matching `IDBKeyRange` constructor as `keyRange` when the global constructor is missing or comes from a different IndexedDB implementation. The driver uses that constructor for query ranges. You can set it on `createIDBRuntimeDriver`, `createIdbClient`, `createAutoMigratingIdbClient`, `createSyncIdbClient` or `createAutoMigratingSyncIdbClient`.

- [#424](https://github.com/prisma-idb/prisma-idb/pull/424) [`e3990c8`](https://github.com/prisma-idb/prisma-idb/commit/e3990c87ad3400f678d34f5273ef060ba0903b8e) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `db.transaction()` confirms that IndexedDB committed before reporting `IdbTransactionCommittedEarlyError`. If validation fails after an early commit, the error retains the validation failure as its cause even if the callback caught it. The runner waits on the transaction scope's commit once, so commit hooks run once.

  The sync client emits `outboxwrite` for tracked writes that persisted before a later failure. Both raw transaction APIs also emit `outboxchange` when `markSynced` or `markFailed` commits before the callback throws.

- [#421](https://github.com/prisma-idb/prisma-idb/pull/421) [`82fb82f`](https://github.com/prisma-idb/prisma-idb/commit/82fb82f18469cd9cacd0c766ecea93af6ac5ec4a) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - The client enforces referential actions on every many-to-one foreign key, including ones whose parent model omits the inverse relation, as Postgres does.

  - **One-sided relations (behavior change).** Before, deleting a parent or changing a field its children reference succeeded when the parent declared no inverse, and left the children's foreign keys dangling. In PSL this covers a one-to-one relation declared only on the side that holds the foreign key. Now the default `NoAction` rejects the change while children reference the row. Remove or update those children first, or declare `onDelete`/`onUpdate` as `Cascade`, `SetNull` or `SetDefault`.
  - **Error names.** An error names the parent's relation when the parent declares it, and `Child.relation` when it doesn't.
  - **Compound inverses and aliases.** A parent relation that lists a compound join's field pairs in another order still counts as the inverse. Every parent relation that describes the same join takes the foreign key's action.
  - **One-to-one relations in TypeScript.** Actions come from the `"N:1"` relation that holds the foreign key. Declare that side of a one-to-one as `"N:1"`; the parent's `"1:1"` relation only names the errors.
  - **Nested connect and disconnect through a one-to-one.** Connecting or disconnecting a child through the parent's `"1:1"` relation runs the child's own `onUpdate` actions, also inside a `db.transaction()` that opens only the parent. Before, it could fail with "store not found" when the relation joined on a unique field other than the parent's primary key.
  - **Nested writes to a relation the row itself holds.** Updating a row with `connect()`, `create()` or `disconnect()` on its own foreign key runs the `onUpdate` actions of rows that reference that foreign key. Before, the update failed with "store not found".
  - **Nested writes inside `db.transaction()`.** A nested write to a child that has another parent no longer fails when the callback opens only the first parent. For example, `db.transaction(["users"], …)` can connect a post that also belongs to a category.
  - **Pulled deletes.** A pulled delete runs the referential actions of one-sided foreign keys too, and stops the pull when the default `NoAction` rejects it.

- [#443](https://github.com/prisma-idb/prisma-idb/pull/443) [`b14c595`](https://github.com/prisma-idb/prisma-idb/commit/b14c595e8fed19dda4974c038993f047e8452818) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Clients now check the database's contract marker before their first query or transaction, as Prisma 8's SQL runtime does, and warn when it is missing or names another contract.

  - A missing marker logs `CONTRACT.MARKER_MISSING`, a marker for another contract logs `CONTRACT.MARKER_MISMATCH`, and a marker the client can't read logs `CONTRACT.MARKER_UNREADABLE`. Warnings go to `console.warn`, and the operation still runs.
  - When the driver reconnects after another connection upgraded the database, the next query or transaction checks the marker again. If the driver refuses to reconnect because a contract marker changed or can't be read, the check logs `CONTRACT.MARKER_UNREADABLE` and the operation also fails with the driver's error.
  - The check runs before a middleware can answer a query from its cache.
  - `createIdbClient` and `createSyncIdbClient` warn on a database that you migrated without prisma-idb. Pass `verifyMarker: false` to `createIdbClient`, `createSyncIdbClient` or `createIdbRuntime` to skip the check.
  - The check compares the `"app"` marker. Extension spaces, such as the sync stores, keep their own marker rows and aren't compared.

- [#447](https://github.com/prisma-idb/prisma-idb/pull/447) [`125fa58`](https://github.com/prisma-idb/prisma-idb/commit/125fa5809f08b73343e70db7b4e5248a378f6fa6) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Nested `disconnect()` no longer touches child rows when the parent's referenced key contains a null field.

  A null key field matches no child, as in SQL. Before, a null component matched children that carried the same null, and `disconnect()` set their foreign keys to null, detaching rows that were never attached to the parent.

- [#438](https://github.com/prisma-idb/prisma-idb/pull/438) [`ef8bf29`](https://github.com/prisma-idb/prisma-idb/commit/ef8bf29bfe1363ba83d6f4469967fc373a127c4b) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - IndexedDB writes and sync now reject non-JSON values in `Json` fields, including `Json[]` elements.

  - **Object properties.** Omit properties with `undefined` values. Use plain objects with enumerable string-keyed data properties.
  - **Arrays.** Supply a JSON value at every index. Remove extra properties, including `toJSON`.
  - **Other JavaScript types.** Convert values such as `Date`, `bigint`, and `Uint8Array` to your application's JSON representation before writing them.
  - **Depth and shared references.** Keep nesting within 1,000 arrays or objects. Shared references can add up to 1,000,000 units of repeated JSON data, counting values, object properties, and UTF-16 code units in strings and property names.
  - **Existing `Json[]` data.** If a stored list has invalid elements, replace the whole list with valid JSON values before calling `push()`, `addToSet()`, or `pull()`.
  - **Pending writes.** The ORM captures JSON input when it prepares the write. Later edits to your input object leave the captured value intact.

- [#487](https://github.com/prisma-idb/prisma-idb/pull/487) [`b4495c5`](https://github.com/prisma-idb/prisma-idb/commit/b4495c5285b83d8b116563c72246d9d05e3e513b) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `createAutoMigratingIdbClient` now finishes migrating when a tab with an older build upgrades the database at the same moment, for example during a deploy. Before, the client could open with the older build's schema, and queries on new stores or indexes failed.

  The client reads all migration markers in one transaction. After each upgrade, it reads them again and applies whatever is still pending. If other tabs keep upgrading the database, it stops with an error that asks you to close them.

- [#410](https://github.com/prisma-idb/prisma-idb/pull/410) [`24ce30b`](https://github.com/prisma-idb/prisma-idb/commit/24ce30b17656090d1233f83ee749ea2837290e6f) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - List fields accept nonempty literal defaults, as upstream Prisma does: `tags String[] @default(["new", "unverified"])` in PSL, or `defaults: { tags: ["new", "unverified"] }` in a TypeScript model.

  - Each element must be a value a scalar default of the element type accepts: a String, Int, Float, Decimal or Boolean literal, or an enum member. A Float element must be finite, since the contract stores defaults as JSON. PSL reads an Int element from its digits as written, so `2147483647.00000001` is refused instead of rounded.
  - Each created row gets its own copy, and a migration that adds the field backfills existing rows with the default.
  - BigInt, DateTime, Bytes and Json lists still default only to `[]`.
  - `IDB_LIST_DEFAULT_UNSUPPORTED` now only reports a list field listed in `fieldDefaults`.
  - An invalid TypeScript default element, such as a `bigint` or a cyclic object, is reported as `IDB_INVALID_DEFAULT_VALUE` instead of throwing a `TypeError`.

  Creates and updates now apply the default of a field named like an inherited object member, such as `toString` or `constructor`. Before, the client read the inherited member and left the field unset.

- [#488](https://github.com/prisma-idb/prisma-idb/pull/488) [`05fb7d2`](https://github.com/prisma-idb/prisma-idb/commit/05fb7d2bf717c258fd847630ce2f002c0ea4a2d5) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `createAutoMigratingIdbClient` now refuses to open when the app and an extension, or two extensions, use the same store name. This includes an upgrade in which one space drops a store and another creates a store with the same name. Before, one space's migration could drop or rewrite the other's store. Extension migrations also can't change the `_prisma_next_marker` store, which holds every space's migration marker.

  The error names the store and both contract spaces. The client checks this each time it opens, against the extensions you pass and their pending migrations, before it creates or changes any store. It keeps no record of earlier owners, so it can't protect the stores of an extension you no longer pass.

- [#431](https://github.com/prisma-idb/prisma-idb/pull/431) [`2807f86`](https://github.com/prisma-idb/prisma-idb/commit/2807f86a9bbb583f697b2baf49a77b9f655e4af6) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `prisma-idb migration plan --rename Old:New` now plans a model rename that keeps its object store, and the sync extension moves queued edits to the new model name.

  - The migration records both names in `renameModel`. In the upgrade transaction, unsynced outbox events and their version metadata move to the new name, including on devices that skip releases.
  - The upgrade stops if the new name already has outbox events or version metadata. Use a fresh model name, or recover pending edits and clear the retired model's sync history first.
  - Planning refuses a model name change on an existing store without `--rename`, and refuses a rename that moves the model to a different store.
  - Rename the model on the server in the same release. The server classifies earlier changelog rows under the old name as `unknown-model` during pulls, so devices behind on pulls can miss those changes.
  - `openAndUpgrade` passes the operation's position in `ops` to `onTransformRecords` as a fourth argument, because the callback receives a copy of the operation.

- [#549](https://github.com/prisma-idb/prisma-idb/pull/549) [`9e9cb29`](https://github.com/prisma-idb/prisma-idb/commit/9e9cb290e155fd2af100ded2a0b0a93f78edd7d9) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Query methods have the names Prisma 8 uses in its SQL and MongoDB clients. The old names are gone, so rename each call:

  | Before               | Now                     |
  | -------------------- | ----------------------- |
  | `take(n)`            | `limit(n)`              |
  | `skip(n)`            | `offset(n)`             |
  | `update(patch)`      | `updateFirst(patch)`    |
  | `createCount(rows)`  | `createAndCount(rows)`  |
  | `updateCount(patch)` | `updateAndCount(patch)` |
  | `deleteCount()`      | `deleteAndCount()`      |
  - `limit()` and `offset()` also replace `take()` and `skip()` inside `include()` callbacks.
  - `IdbBulkWriteError` and `IdbRelationUpdateError` have `offset` and `limit` properties in place of `skip` and `take`.
  - The `method` property of `IdbBulkWriteError` holds the new names, so compare it with `"deleteAndCount"` instead of `"deleteCount"`.
  - Middleware is unaffected. The query and plan objects it receives keep `skip` and `take`.

- [#449](https://github.com/prisma-idb/prisma-idb/pull/449) [`0175d23`](https://github.com/prisma-idb/prisma-idb/commit/0175d237ec8173cb49bc50f6d07cfb850d594c8b) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `SetNull` and `SetDefault` now run the children's own `onUpdate` actions, as Postgres does.

  When the foreign key an action resets is part of a key other rows reference, those rows cascade, reset or restrict in turn. Before, the chain stopped at the reset child, and a grandchild kept pointing at the old value.

  - **Order.** The child's actions run after the actions already queued, like those of a row a cascade updates. Each written child's actions are queued before its foreign-key check, one child at a time, so the first failing row is the one reported.
  - **Restrictions (behavior change).** A `Restrict` or `NoAction` further down the chain rejects the whole delete or update, and the error names the child row that would change. Because `NoAction` is the default, a write that used to leave a grandchild on the old value now fails unless the grandchild's relation declares `onUpdate` as `Cascade`, `SetNull` or `SetDefault`.
  - **Unique values.** A cascade that runs inside a delete can take a unique value that a row removed by the same delete holds, as a `SetDefault` already could. The sync server can't replay such a delete: its database cascades the parent's update before the outbox removes the row that holds the value.
  - **Pulled deletes.** A pulled delete runs the same actions and stops the pull when one of them is rejected.

- [#527](https://github.com/prisma-idb/prisma-idb/pull/527) [`d54ccd3`](https://github.com/prisma-idb/prisma-idb/commit/d54ccd3770718721da672aa475c397b2b7a15b81) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Queue `onDelete` referential actions in Postgres's statement order, treating all rows removed by one delete as deleted together.

  - **FIFO cascades.** Rows a cascade reaches have their own actions run after everything already queued, rather than finishing each subtree first.
  - **Rows deleted together.** A row that the same delete removes no longer blocks it. `deleteAll()` can delete a self-referencing tree with the default `Restrict`, and rows that reference each other are deleted together. The sync server can't replay the delete of such a cycle one event at a time.
  - **Sync order.** Deleted rows leave their stores children first, so the outbox holds a child's delete before its parent's. A child that `SetDefault` resets to a missing row, before a later action of the same delete removes or changes it again, still reaches the outbox as its own update, which the sync server rejects.
  - **Child foreign-key checks.** After `SetNull` or `SetDefault` writes a child, the foreign keys whose values changed are checked once earlier queued actions have run. The check uses the child's latest values and is skipped if a later action deletes the child.
  - **`SetDefault` (behavior change).** A delete-side `SetDefault` with no child rows no longer builds or checks its default. A default equal to the deleted row's own value now fails with the `Restrict` error.
  - **Known difference.** When one delete changes a child twice, Postgres checks all of its foreign keys, and the client checks only the changed ones.

- [#522](https://github.com/prisma-idb/prisma-idb/pull/522) [`9233600`](https://github.com/prisma-idb/prisma-idb/commit/9233600ce9b5a7cf580ed92549fd5db9941b96ce) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Order a row's referential actions by child table name and foreign-key declaration order, matching Postgres's constraint creation order, and skip them when the row's referenced fields contain null.

  - A `@@map` that only lowercases the model name's first letter (such as `@@map("comment")` on `Comment`) orders as the model name, because the client only knows the store name.
  - Deleting or updating a row whose referenced fields contain null, such as an optional `@unique` field, no longer runs actions on children whose foreign key is also null. Before, a `Cascade` deleted every such child, `SetNull` and `SetDefault` rewrote them, and `Restrict` rejected the change. Postgres treats a null in the key as matching nothing (`MATCH SIMPLE`).

- [#528](https://github.com/prisma-idb/prisma-idb/pull/528) [`20fd8e5`](https://github.com/prisma-idb/prisma-idb/commit/20fd8e50c6c99e4bead6ebfbe1430baf87b9aaaf) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Queue `onUpdate` referential actions after an update writes its rows, following Postgres's statement order.

  - **Write order.** An update writes the changed row before the child rows its `Cascade`, `SetNull` or `SetDefault` changes, and `updateAll()` writes every row before it runs any action. Each child row is written on its own.
  - **Child foreign-key checks.** A child that an update's action writes has its changed foreign keys checked as on delete: once earlier queued actions have run, against its latest values.
  - **Returned rows.** An update returns the row it wrote, as Postgres's `RETURNING` does. A self-referencing cascade shows in the store but not in the returned row; nested child writes still see the cascaded values.
  - **`SetDefault` (behavior change).** An update-side `SetDefault` with no child rows no longer builds or checks its default. A default equal to the old referenced value now fails with the `Restrict` error, unless another row now holds that value.
  - **`NoAction` (the default).** An update no longer fails when an earlier action of the same update gave another row the values the children reference, as Postgres's `NO ACTION` check allows. `Restrict` still fails.
  - **Errors.** A primary-key change on a row that other rows reference now fails with the primary-key error instead of the `Restrict` error. The `Restrict` error on update now says that child records still reference the old values.
  - **Sync limitation.** A child that `SetDefault` resets to a missing row, before a later action of the same update changes it again, still reaches the outbox as its own update, which the sync server rejects.

- [#548](https://github.com/prisma-idb/prisma-idb/pull/548) [`2684f32`](https://github.com/prisma-idb/prisma-idb/commit/2684f3274ab389fb763b863a51c438b63cc785ea) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - A filter value of `undefined` no longer widens a query, and a write with no filter condition no longer changes every row.

  - `where()` throws `IdbUndefinedFilterValueError` when a value is `undefined`. Before, it left the condition out, so `where({ id: undefined }).deleteAll()` deleted every row. If a filter is optional, call `where()` only when the value is set. To match rows that have no value, pass `null`.
  - The same rule applies to operators such as `eq()` and `in()`, to `upsert()` filters, and to the `connect()` and `disconnect()` criteria that a nested write uses. When the row you write holds the foreign key, `connect()` uses only the first criterion, and `disconnect()` clears the key without checking its criteria.
  - `where()` also throws a `TypeError` for an argument that is not a filter, such as `false`, a list or a promise. Before, it added no condition.
  - `updateFirst()`, `updateAll()`, `updateAndCount()`, `deleteAll()` and `deleteAndCount()` throw `IdbMissingFilterError` when the filter has no condition, such as after `where({})`. `updateFirst()` without `where()` is now a type error, as the bulk writes already were.
  - To change every row on purpose, replace `where({})` with `where(all())`. Import `all` from `@prisma-idb/client-idb/orm`.
  - In a nested write, `disconnect([])` unlinks no row, and `disconnect(undefined)` throws. Before, both unlinked every related row. To unlink every related row, call `disconnect()` without an argument.
  - `shorthandToFilterExpr()` in `@prisma-idb/adapter-idb/runtime` keeps `undefined` values instead of dropping them.

- [#538](https://github.com/prisma-idb/prisma-idb/pull/538) [`359c4dc`](https://github.com/prisma-idb/prisma-idb/commit/359c4dcc7707df1333b2e0a5aa025845e75f5432) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Contract validation refuses a `"1:1"` or `"1:N"` relation that no `"N:1"` relation pairs with, so every relation has a foreign key that the client checks.

  - **Breaking: unpaired relations.** In TypeScript, a `"1:1"` or `"1:N"` relation must pair with an `"N:1"` relation on the other model that points back over the same fields, as a backrelation must in PSL. Without one it fails with `IDB_UNRESOLVED_BACKRELATION`. This includes a `"1:1"` written on the side that holds the foreign key, and two relations that point at each other without an `"N:1"`. Before, such a contract built, but the client checked no writes to the foreign key. Declare the foreign key on one side with cardinality `"N:1"`.
  - **Breaking: undeclared fields.** A `"1:N"` relation whose `on.target` names a field the other model doesn't declare now fails with `IDB_INVALID_RELATION`, as a `"1:1"` does.
  - **Breaking: one code for PSL and TypeScript.** A PSL singular backrelation without `@relation` that no relation points back at now reports `IDB_UNRESOLVED_BACKRELATION`, as a list backrelation does. Before, it reported `IDB_MISSING_RELATION_ATTRIBUTE`, which is removed.
  - **Messages.** The `IDB_UNRESOLVED_BACKRELATION` message now shows the fix in both PSL and TypeScript. The messages for a required `"1:1"`, for a non-unique reference and for `onDelete` or `onUpdate` on a `"1:1"` no longer suggest turning the `"1:1"` into the side that holds the foreign key, since a `"1:1"` now always pairs with one.
  - **Client.** The client no longer runs default `NoAction` checks for an unpaired relation, since authoring no longer emits one. A contract emitted before this release still loads without those checks, so deleting a parent, or changing a field its children point at, leaves the children unchanged. Emit the contract again to see the error, and declare the `"N:1"` side.

- [#422](https://github.com/prisma-idb/prisma-idb/pull/422) [`e052e44`](https://github.com/prisma-idb/prisma-idb/commit/e052e4429fe932015e61f6c2f486702301f67d66) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - A predicate on an unknown field throws `Model "<Model>" has no field "<field>"` in `where()`, a unique `upsert()` lookup, and criteria used by nested relation writes. The query builder copies callback filter nodes so later edits to the original nodes cannot change which fields it tests.

  **Breaking:** Nested writes require a non-empty filter for each criterion they use. For N:1 relations, `disconnect()` ignores the criteria in a non-empty list and clears the foreign key, while `connect()` uses and validates only the first criterion. For 1:N relations, `disconnect()` without an argument detaches all related rows.

- [#404](https://github.com/prisma-idb/prisma-idb/pull/404) [`c1d3b91`](https://github.com/prisma-idb/prisma-idb/commit/c1d3b916c871807af6519266faad874fca5a7578) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `updateFirst()` now changes the row that `first()` would return for the same chain. Before, it ignored `orderBy()`, `offset()` and `limit()` and changed the first row in key order.

  - `orderBy()` and `offset()` choose the row. For example, `orderBy({ serial: "desc" }).updateFirst(...)` changes the row with the highest `serial`.
  - `orderBy()` rejects unknown fields and directions other than `"asc"` and `"desc"`.
  - After `limit(0)`, no row changes and `updateFirst()` returns `null`. Before, it changed a row. It still validates the data and throws `IdbRecordValidationError` for an invalid patch. Foreign-key and `onUpdate` checks run only when a row is picked.
  - `limit(0).updateFirst()` rejects if you use a transaction accessor after its callback ends.
  - An update with a relation callback, such as `posts: (p) => p.connect(...)`, finds its row by the filter alone. It now throws `IdbRelationUpdateError` if the chain has `orderBy()`, `offset()` or `limit()`. To fix the error, remove those calls, even when the filter matches one row. To change a specific row, filter to it instead, such as by `id`.
  - On a chain with `orderBy()` or `offset()`, foreign keys are checked on the row the update picks, so a missing parent throws only when that row is written. A plain update still checks the foreign keys in its data first, so it can throw when no row matches.
  - `orderBy({})` sorts by nothing and counts as no order for every kind of update.
  - An update with a relation callback on a chain that matches every row now changes the first row in key order. Before, it returned `null` and changed nothing.

- [#422](https://github.com/prisma-idb/prisma-idb/pull/422) [`6afa10f`](https://github.com/prisma-idb/prisma-idb/commit/6afa10fb07d028e6a508d1b2674fff0dba9957ae) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `limit()` and `offset()` now throw a `RangeError` unless the value is an integer from 0 to `Number.MAX_SAFE_INTEGER`, using the same numeric bounds as Prisma 8 SQL. The error is also a `RangeError` for nonnumeric JavaScript inputs. Before, a negative value gave different results depending on the access path: `take(-1)` returned no rows from a scan and two rows from a primary-key lookup.
- Updated dependencies [[`c20ef69`](https://github.com/prisma-idb/prisma-idb/commit/c20ef6934e570fc7f99cf28f9728b167f7dd4fc3), [`89f37da`](https://github.com/prisma-idb/prisma-idb/commit/89f37da3fcf610ab24eaa2b512ec522bab8e9da2), [`ea12f85`](https://github.com/prisma-idb/prisma-idb/commit/ea12f851c39ebbbc4b0ae6ea4ec35834a138cdda), [`a704570`](https://github.com/prisma-idb/prisma-idb/commit/a7045700eddf6b4341b42dccbc60d0d622984c65), [`fb4b41b`](https://github.com/prisma-idb/prisma-idb/commit/fb4b41b9a17c061da674ae35ebe7a4a1da6ed5ac), [`c5497d2`](https://github.com/prisma-idb/prisma-idb/commit/c5497d28ed9617a09deb964d6863161bef944f54), [`8002946`](https://github.com/prisma-idb/prisma-idb/commit/8002946a5c744528156003c0a8baa5c7fd7f7ec0), [`cb03796`](https://github.com/prisma-idb/prisma-idb/commit/cb03796c0e4805729e8447a485cb359ed6a5e73f), [`404a816`](https://github.com/prisma-idb/prisma-idb/commit/404a8168729072d1de68ffe5593b39634961549d), [`b14c595`](https://github.com/prisma-idb/prisma-idb/commit/b14c595e8fed19dda4974c038993f047e8452818), [`142b1c8`](https://github.com/prisma-idb/prisma-idb/commit/142b1c898035f68bfe0b96cc41c7e630ef021f14), [`587cdff`](https://github.com/prisma-idb/prisma-idb/commit/587cdff582b6b4580d3bb1c072375266858e7185), [`66da188`](https://github.com/prisma-idb/prisma-idb/commit/66da18849081b7cb6ca5fb98b010d551eaf69d7a), [`ef8bf29`](https://github.com/prisma-idb/prisma-idb/commit/ef8bf29bfe1363ba83d6f4469967fc373a127c4b), [`613616a`](https://github.com/prisma-idb/prisma-idb/commit/613616a95d3210bbdb086e75a71bb6cbe9fbd32b), [`b4495c5`](https://github.com/prisma-idb/prisma-idb/commit/b4495c5285b83d8b116563c72246d9d05e3e513b), [`7efb344`](https://github.com/prisma-idb/prisma-idb/commit/7efb3447687f8bf3cda95225ceb4073432929921), [`24ce30b`](https://github.com/prisma-idb/prisma-idb/commit/24ce30b17656090d1233f83ee749ea2837290e6f), [`05fb7d2`](https://github.com/prisma-idb/prisma-idb/commit/05fb7d2bf717c258fd847630ce2f002c0ea4a2d5), [`2807f86`](https://github.com/prisma-idb/prisma-idb/commit/2807f86a9bbb583f697b2baf49a77b9f655e4af6), [`5697d8c`](https://github.com/prisma-idb/prisma-idb/commit/5697d8cea94c49a2e782d3272c660c38e3e17b04), [`e6a8db4`](https://github.com/prisma-idb/prisma-idb/commit/e6a8db43470c1023a3ae77a94e12d8341fd64d7d), [`d5e1761`](https://github.com/prisma-idb/prisma-idb/commit/d5e176191e3d219451e981af380ce07ba3cb0d4a), [`2684f32`](https://github.com/prisma-idb/prisma-idb/commit/2684f3274ab389fb763b863a51c438b63cc785ea), [`34d8322`](https://github.com/prisma-idb/prisma-idb/commit/34d83229dfa7b2a909a92b2e4d8066f2930d7edf), [`c27c2e6`](https://github.com/prisma-idb/prisma-idb/commit/c27c2e6da96ecd3daeaff87ad8fc35c4e9ce872a), [`f50b91a`](https://github.com/prisma-idb/prisma-idb/commit/f50b91a5681688ba795951a6d2a412e0735b24a0)]:
  - @prisma-idb/target-idb@0.18.0
  - @prisma-idb/adapter-idb@0.18.0
  - @prisma-idb/driver-idb@0.18.0
  - @prisma-idb/runtime-idb@0.18.0

## 0.17.0

### Minor Changes

- [#396](https://github.com/prisma-idb/prisma-idb/pull/396) [`2b675eb`](https://github.com/prisma-idb/prisma-idb/commit/2b675eb99f97b3e213e0157cd7d93eeb268491a7) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Make `updateAll()`, `updateCount()`, `deleteAll()` and `deleteCount()` follow Prisma 8's rules for bulk writes:

  - A bulk write on an accessor without `where()` is now a type error. At runtime it still changes every row, as in Prisma 8. To change every row on purpose, call `where({})`.
  - A bulk write on an accessor with `skip()` or `take()` now throws `IdbBulkWriteError` before it writes anything. Before, it ignored both and changed every matching row, so `take(1).deleteCount()` deleted every row that matched.

  `IdbStoreAccessor` has a fifth type parameter, `TFiltered`, which `where()` sets to `true`. A filtered accessor is still assignable to an unfiltered one.

### Patch Changes

- [#395](https://github.com/prisma-idb/prisma-idb/pull/395) [`d89e62a`](https://github.com/prisma-idb/prisma-idb/commit/d89e62a662b8965f315326ba5ecee9af1d086cdb) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Read the rows and every included relation of an `include()` query in one read-only IndexedDB transaction. Before, each relation was read in its own transaction, so a write that committed in between, for example from the sync worker or another tab, could produce a result that never existed: a parent whose children were already deleted, or a required to-one relation read as `null`. Inside `db.transaction()`, the read joins the open transaction as before. Runtime middleware no longer sees reads that use `include()`, the same as writes that run in a transaction scope.
- Updated dependencies []:
  - @prisma-idb/adapter-idb@0.17.0
  - @prisma-idb/driver-idb@0.17.0
  - @prisma-idb/runtime-idb@0.17.0
  - @prisma-idb/target-idb@0.17.0

## 0.16.1

### Patch Changes

- [#389](https://github.com/prisma-idb/prisma-idb/pull/389) [`6e7ff35`](https://github.com/prisma-idb/prisma-idb/commit/6e7ff3584887e1056715ea9a40f47ad9cb84221d) Thanks [@jarrodldavis](https://github.com/jarrodldavis)! - Make `unique` optional in `IdbIndexDefinition` to match the canonicalised contract, which omits `unique: false`.

- Updated dependencies [[`6e7ff35`](https://github.com/prisma-idb/prisma-idb/commit/6e7ff3584887e1056715ea9a40f47ad9cb84221d)]:
  - @prisma-idb/target-idb@0.16.1
  - @prisma-idb/adapter-idb@0.16.1
  - @prisma-idb/runtime-idb@0.16.1
  - @prisma-idb/driver-idb@0.16.1

## 0.16.0

### Minor Changes

- [#372](https://github.com/prisma-idb/prisma-idb/pull/372) [`3227da2`](https://github.com/prisma-idb/prisma-idb/commit/3227da2debdb89ec80ee48e2d333a17f2fa10a44) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Expose typed enums on managed handles without opening IndexedDB. Breaking: `createManagedIdbClient` now requires `enums` in its options; wrapped clients must expose the same enum type. Auto-migrating managed clients build the accessors automatically.

### Patch Changes

- Updated dependencies []:
  - @prisma-idb/target-idb@0.16.0
  - @prisma-idb/driver-idb@0.16.0
  - @prisma-idb/adapter-idb@0.16.0
  - @prisma-idb/runtime-idb@0.16.0

## 0.15.1

### Patch Changes

- [#370](https://github.com/prisma-idb/prisma-idb/pull/370) [`e12724c`](https://github.com/prisma-idb/prisma-idb/commit/e12724cca4a748d6ae18468c5aa388930254b4da) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Return the deleted row from `delete(key)` and throw `PrismaClientKnownRequestError` with code `P2025` when the key is missing. Use a non-null return type and the same contract for referential-action deletes. Export the Prisma error class from the client and ORM entry points so callers can catch missing-record errors.

- Updated dependencies []:
  - @prisma-idb/target-idb@0.15.1
  - @prisma-idb/driver-idb@0.15.1
  - @prisma-idb/adapter-idb@0.15.1
  - @prisma-idb/runtime-idb@0.15.1

## 0.15.0

### Minor Changes

- [#369](https://github.com/prisma-idb/prisma-idb/pull/369) [`559d040`](https://github.com/prisma-idb/prisma-idb/commit/559d04048d520c008dde8c6cc665a1381ef19d71) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Expose upstream runtime enum accessors through `db.enums`, with typed members, values, and membership checks for every domain namespace.

### Patch Changes

- Updated dependencies []:
  - @prisma-idb/target-idb@0.15.0
  - @prisma-idb/driver-idb@0.15.0
  - @prisma-idb/adapter-idb@0.15.0
  - @prisma-idb/runtime-idb@0.15.0

## 0.14.1

### Patch Changes

- [#363](https://github.com/prisma-idb/prisma-idb/pull/363) [`2cb74ee`](https://github.com/prisma-idb/prisma-idb/commit/2cb74eeb8a4dc247f54f8840e4be68407fb02d8f) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Defer the managed client’s default IndexedDB factory lookup until opening or resetting the database. Managed clients, including managed sync clients, can now be created during server rendering without a global `indexedDB`. Reset uses the factory captured when opening the client, even if the global factory later changes. Explicit factory overrides remain supported.

- Updated dependencies []:
  - @prisma-idb/target-idb@0.14.1
  - @prisma-idb/driver-idb@0.14.1
  - @prisma-idb/adapter-idb@0.14.1
  - @prisma-idb/runtime-idb@0.14.1

## 0.14.0

### Minor Changes

- [#356](https://github.com/prisma-idb/prisma-idb/pull/356) [`1bebea5`](https://github.com/prisma-idb/prisma-idb/commit/1bebea51f01e9f8b3e56c0773d03764c4bb12806) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Add fluent scalar-list updates across single, bulk, and upsert writes, with codec-aware filtering and ordering. Recognize declared create defaults in the current contract reference shape. Use contract list metadata to keep scalar JSON updates limited to set.

### Patch Changes

- Updated dependencies [[`1bebea5`](https://github.com/prisma-idb/prisma-idb/commit/1bebea51f01e9f8b3e56c0773d03764c4bb12806), [`1bebea5`](https://github.com/prisma-idb/prisma-idb/commit/1bebea51f01e9f8b3e56c0773d03764c4bb12806)]:
  - @prisma-idb/adapter-idb@0.14.0
  - @prisma-idb/target-idb@0.14.0
  - @prisma-idb/runtime-idb@0.14.0
  - @prisma-idb/driver-idb@0.14.0

## 0.13.0

### Minor Changes

- [#313](https://github.com/prisma-idb/prisma-idb/pull/313) [`0a419f0`](https://github.com/prisma-idb/prisma-idb/commit/0a419f0fd7d2e0508bd6666fb5ff118d3fc849df) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Read a nullable field that a stored row lacks as `null`, so adding a nullable field needs no walk over the stored rows. Filters, sorting, relation loads, grouping and the rows that updates return all see `null`.

- [#324](https://github.com/prisma-idb/prisma-idb/pull/324) [`37205e1`](https://github.com/prisma-idb/prisma-idb/commit/37205e1111b6f5ddc144c84ac38e02054bc8b29f) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Let create inputs omit nullable fields, as Prisma Client does, in the types and at runtime. `create`, `createAll`, `createCount`, `upsert` and nested creates store `null` for each nullable field the input leaves out or sets to `undefined`, so stored rows stay complete. Required fields must still be supplied, and updates still validate only the fields they set.

- [#305](https://github.com/prisma-idb/prisma-idb/pull/305) [`e4c317d`](https://github.com/prisma-idb/prisma-idb/commit/e4c317dfe5523909c721eeaa64d0c2254f13e084) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Run each extension's `onTransformRecords` hook after a migration transforms an app model's store. The hook receives the model name. Stores with no app model, such as an extension's own store, skip the hooks.

- [#310](https://github.com/prisma-idb/prisma-idb/pull/310) [`c320d17`](https://github.com/prisma-idb/prisma-idb/commit/c320d17c13d760544087195391f551b526f6c7cf) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Add `db.transaction(rootKeys, async (tx) => ...)`, which runs several ORM calls in one IndexedDB transaction. `tx` has the ORM accessors of the listed models only. The transaction commits when the callback resolves and rolls back when it throws. It opens the extra stores that foreign-key checks, cascades and `include` need. If the transaction commits early because the callback awaited a timer or a network call, `IdbTransactionCommittedEarlyError` reports that the earlier writes were saved. `db.withTransaction()` is unchanged.

- [#346](https://github.com/prisma-idb/prisma-idb/pull/346) [`ca732f8`](https://github.com/prisma-idb/prisma-idb/commit/ca732f85663115176b2173665b58d0ff5499e663) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Build on Prisma 8 `8.0.0-rc.18`. Mutation defaults read `ref.entry` and `ref.field`. Middleware passed to the client uses the activity hooks of `@prisma-idb/runtime-idb`. Enum list fields accept `null` elements when the contract marks the elements nullable.

### Patch Changes

- [#339](https://github.com/prisma-idb/prisma-idb/pull/339) [`1c9d3e7`](https://github.com/prisma-idb/prisma-idb/commit/1c9d3e7e8cf11ceda15af6ea80e520d8edaa616b) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Fix three edge cases. `aggregate` no longer throws a `RangeError` from `min` or `max` over a very large result. `create()` now consumes its statement result fully, so `activityEnded` reports `succeeded` instead of `stopped`. Enum list fields and list columns keep working when a contract stores list cardinality as an object instead of `true`.

- [#341](https://github.com/prisma-idb/prisma-idb/pull/341) [`b4d0417`](https://github.com/prisma-idb/prisma-idb/commit/b4d041790d95dcdb6050638923d7f7bff4866706) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Reject unsupported aggregate fields and nonfinite or incorrectly typed numeric inputs instead of silently coercing them. Apply the same checks to ordinary and grouped aggregates. Guard integer totals against unsafe precision loss and all totals against nonfinite overflow. Preserve row counts and null results for empty numeric inputs.

- [#309](https://github.com/prisma-idb/prisma-idb/pull/309) [`627c2d4`](https://github.com/prisma-idb/prisma-idb/commit/627c2d4c8d8238d8c12cb89a0fc46b435f1b722c) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Use the selected compound index for single-field ordering with a limit when every preceding key field is fixed to one normalized valid-key point. Ordered history reads can stop after the requested page instead of sorting all matches. Existing index-coverage checks and inclusive-Date fallbacks remain in place.

- [#343](https://github.com/prisma-idb/prisma-idb/pull/343) [`ac13083`](https://github.com/prisma-idb/prisma-idb/commit/ac13083d3b9fe0493d6212d0a16626f8263aa77f) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Compare and sort Decimal fields numerically without precision loss, including in refined relation queries and write filters. Avoid native string ranges and ordering for Decimal predicates, and apply numeric sorting before pagination. Invalid numeric Decimal operands are rejected before query execution.

  Use numeric identity for scalar and compound Decimal primary and unique keys. Check collisions transactionally across create, update, bulk and nested writes. Preserve the stored spelling of an equivalent primary-key patch. Detect ambiguous legacy aliases instead of choosing a row. Decimal key checks scan stored rows; bulk updates and deletes reuse a snapshot instead of rescanning for each row. Other key types retain native lookups.

- [#324](https://github.com/prisma-idb/prisma-idb/pull/324) [`7b236da`](https://github.com/prisma-idb/prisma-idb/commit/7b236da0361a22f2a2a8caa243d0a6f59e3d0686) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Accept promise-like transaction callback results, including ORM queries returned directly without an async wrapper. Preserve the inferred result type.

- [#342](https://github.com/prisma-idb/prisma-idb/pull/342) [`a7943d1`](https://github.com/prisma-idb/prisma-idb/commit/a7943d138f622b60e64e63729d71036f52bdf348) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Omit no-op row filters so unfiltered and orderBy-only reads reuse middleware cache entries.

- [#345](https://github.com/prisma-idb/prisma-idb/pull/345) [`f247400`](https://github.com/prisma-idb/prisma-idb/commit/f247400abb670d8c4b41866ed51f20dc5d8d3c12) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Reject upsert lookup filters that do not include a complete primary key or declared unique index. Compound keys require every member. Null and other invalid IndexedDB key values cannot establish uniqueness. The existing `where`, `create`, and `update` API and atomic transaction behavior are preserved.

- [#311](https://github.com/prisma-idb/prisma-idb/pull/311) [`8b9c47f`](https://github.com/prisma-idb/prisma-idb/commit/8b9c47f721b197fd332bcb0eb07487864507ce0f) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Validate native scalar values and record shapes before ORM local writes. Creates require every declared field after defaults, including explicit `null` for empty nullable fields; only omitted native autoIncrement keys are exempt. Updates validate supplied fields and reject remaining `undefined` values and incomplete value-object replacements. Scalar and shape failures throw the exported `IdbRecordValidationError` and roll back active transactions.

- Updated dependencies [[`ac13083`](https://github.com/prisma-idb/prisma-idb/commit/ac13083d3b9fe0493d6212d0a16626f8263aa77f), [`5d109cb`](https://github.com/prisma-idb/prisma-idb/commit/5d109cb0411f600362210960bd77e4fd441e4060), [`21821d3`](https://github.com/prisma-idb/prisma-idb/commit/21821d3b7209f811c836617214be78ad508ee251), [`e9c8575`](https://github.com/prisma-idb/prisma-idb/commit/e9c8575f2e7692121d5acc2d4abe6b9f73719ab6), [`ca732f8`](https://github.com/prisma-idb/prisma-idb/commit/ca732f85663115176b2173665b58d0ff5499e663), [`ca732f8`](https://github.com/prisma-idb/prisma-idb/commit/ca732f85663115176b2173665b58d0ff5499e663), [`ca732f8`](https://github.com/prisma-idb/prisma-idb/commit/ca732f85663115176b2173665b58d0ff5499e663), [`ca732f8`](https://github.com/prisma-idb/prisma-idb/commit/ca732f85663115176b2173665b58d0ff5499e663), [`5d109cb`](https://github.com/prisma-idb/prisma-idb/commit/5d109cb0411f600362210960bd77e4fd441e4060), [`0a419f0`](https://github.com/prisma-idb/prisma-idb/commit/0a419f0fd7d2e0508bd6666fb5ff118d3fc849df), [`4840683`](https://github.com/prisma-idb/prisma-idb/commit/484068399b27c5b2c3404ef1fbd5fa56cd36459e), [`ac13083`](https://github.com/prisma-idb/prisma-idb/commit/ac13083d3b9fe0493d6212d0a16626f8263aa77f), [`15f6f9a`](https://github.com/prisma-idb/prisma-idb/commit/15f6f9a365d3b7c59c26556f5a42a27d28037901), [`629e68b`](https://github.com/prisma-idb/prisma-idb/commit/629e68b495986ef37454d6f18946a586e8f7c67d), [`a26747e`](https://github.com/prisma-idb/prisma-idb/commit/a26747e5f037a1ef8709a0a8b8cec3bd3f870a6a), [`a27967d`](https://github.com/prisma-idb/prisma-idb/commit/a27967d50b37983ea73b7cdf407a35e5975c8eb8), [`f549768`](https://github.com/prisma-idb/prisma-idb/commit/f54976899370799e30fd9447d5cb5e9c4b6747c0), [`d3c16a2`](https://github.com/prisma-idb/prisma-idb/commit/d3c16a2cd8fc72c4c73a6f88032152e24c7cb5b0), [`ee9fece`](https://github.com/prisma-idb/prisma-idb/commit/ee9feceab01cc4631218e833094dbadd54b997bf), [`9c91ff5`](https://github.com/prisma-idb/prisma-idb/commit/9c91ff5d1baa1bf43541d66e0c649d712c0f93fa), [`d46f768`](https://github.com/prisma-idb/prisma-idb/commit/d46f76881756c69e6ffa835d64ed903c4b59f4cb), [`8dafeac`](https://github.com/prisma-idb/prisma-idb/commit/8dafeacf1e7d3a70d97ab4e167d9b2a0837b414f), [`3892764`](https://github.com/prisma-idb/prisma-idb/commit/38927642b78dcc278276ec9ba42887fbfe233ca3)]:
  - @prisma-idb/adapter-idb@0.13.0
  - @prisma-idb/driver-idb@0.13.0
  - @prisma-idb/runtime-idb@0.13.0
  - @prisma-idb/target-idb@0.13.0

## 0.12.0

### Minor Changes

- [#286](https://github.com/prisma-idb/prisma-idb/pull/286) [`a5aa59a`](https://github.com/prisma-idb/prisma-idb/commit/a5aa59a834b43827ce940431481b2db7a49ac99c) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Answer `count()` with the driver's native count when key ranges alone decide the match, without loading rows. Check foreign-key and `restrict` existence by reading one primary key instead of scanning the parent or child store. Filters that ranges cannot decide still read only the rows in the index range, then apply the full filter.

  A `null` value in a `restrict` check now references no child rows.

- [#286](https://github.com/prisma-idb/prisma-idb/pull/286) [`7d7ba73`](https://github.com/prisma-idb/prisma-idb/commit/7d7ba73cfb0ea8c4d8ef518928febba40a2b9155) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Use planned key and index ranges for mutation lookups, bulk writes, upsert, nested relation writes and referential actions. Reapply the full filter before each write. Collect matches before changing the walked index so each row is written once, within the same transaction.

- [#290](https://github.com/prisma-idb/prisma-idb/pull/290) [`036ce01`](https://github.com/prisma-idb/prisma-idb/commit/036ce01208cc41851bd420023556756f86fc5da4) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Exclude primary-key fields from `update`, `updateAll`, `updateCount`, and `upsert.update` input types. This is a breaking type change: ported Prisma code that sets `id` in update data stops compiling, even when it repeats the existing key. For dotted key paths, the containing field is excluded because updates shallow-merge records. Create inputs are unchanged, and runtime protection remains for untyped callers.

### Patch Changes

- [#290](https://github.com/prisma-idb/prisma-idb/pull/290) [`7bf9398`](https://github.com/prisma-idb/prisma-idb/commit/7bf9398f141a0f14f5f9146aff69c50250eff850) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Document the explicit rejection of primary-key changes across client update APIs, with atomic rollback of referential actions and sync metadata.

- Updated dependencies [[`ef3cfac`](https://github.com/prisma-idb/prisma-idb/commit/ef3cfac839a45353b5df68d4569b0c2effe45f2a), [`7bf9398`](https://github.com/prisma-idb/prisma-idb/commit/7bf9398f141a0f14f5f9146aff69c50250eff850)]:
  - @prisma-idb/driver-idb@0.12.0
  - @prisma-idb/adapter-idb@0.12.0
  - @prisma-idb/runtime-idb@0.12.0
  - @prisma-idb/target-idb@0.12.0

## 0.11.0

### Minor Changes

- [#281](https://github.com/prisma-idb/prisma-idb/pull/281) [`c184161`](https://github.com/prisma-idb/prisma-idb/commit/c1841610c7a6c98cd1d3eec565f54bbc9a414d26) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Route row reads, aggregates, grouped aggregates, and relation includes through the query planner. Use primary keys and indexes for point, membership, prefix, and range filters. Reapply the full filter to every result.

  Use index cursor order and early limits for supported single-field ordering with `take`. Keep unsupported filters and ordering correct through full scans and in-memory shaping.

  Without `orderBy`, row order is unspecified. `skip`, `take`, and `first` may select different matching rows as the access path changes. Rows tied on all `orderBy` fields also have unspecified order, so pagination may select different rows among ties. Add a unique field to `orderBy` for deterministic pages.

- [#281](https://github.com/prisma-idb/prisma-idb/pull/281) [`a3f0591`](https://github.com/prisma-idb/prisma-idb/commit/a3f05913180cfd7f54555d1d369192e0135d34e1) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Remove the indexed-equality, OR multi-scan, native-count and key-only fast paths. Every read, count, existence check and mutation lookup now scans the store and filters in memory. Only `findUnique` on the primary key still reads by key. Results are unchanged, but without `orderBy` the row order is now unspecified, as in Prisma. Add `orderBy` wherever you rely on an order, including with `first()`, `skip()` and `take()`.

### Patch Changes

- [#281](https://github.com/prisma-idb/prisma-idb/pull/281) [`e4344ea`](https://github.com/prisma-idb/prisma-idb/commit/e4344ea2092b86e3dd4e0f0f1214575fbda5eee3) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Add an internal query catalog and pure access planner with stable plan explanations. The planner is not wired into query execution yet, so client behavior is unchanged.

- Updated dependencies [[`79e3121`](https://github.com/prisma-idb/prisma-idb/commit/79e3121ed740224b9e1a5b2d721654e83cfa966c)]:
  - @prisma-idb/driver-idb@0.11.0
  - @prisma-idb/adapter-idb@0.11.0
  - @prisma-idb/runtime-idb@0.11.0
  - @prisma-idb/target-idb@0.11.0

## 0.10.0

### Minor Changes

- [#277](https://github.com/prisma-idb/prisma-idb/pull/277) [`9a7139a`](https://github.com/prisma-idb/prisma-idb/commit/9a7139a1764b414ebbee44f230fb7e6e7b94ab16) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Fix grouping of BigInt fields and keep Date values separate from strings. Null and undefined still share a group.

  Use the model name for related-store reads when storage metadata omits the store name.

  Remove internal relation-mutation helpers from `/orm` and `autoMigrate` from `/client-auto`. The sync delete helpers now live in `/internal`; use the client factories and relation callbacks in application code.

### Patch Changes

- Updated dependencies [[`a4fd04b`](https://github.com/prisma-idb/prisma-idb/commit/a4fd04b06cae21eee2ad2d2d02dcb98793725839), [`3dcdef1`](https://github.com/prisma-idb/prisma-idb/commit/3dcdef142b02d5e246542b2cae2c7db04fefa0cb), [`08ee7c5`](https://github.com/prisma-idb/prisma-idb/commit/08ee7c5bf75eaeb2f40fac8ee83fd4187d473d3e), [`3dcdef1`](https://github.com/prisma-idb/prisma-idb/commit/3dcdef142b02d5e246542b2cae2c7db04fefa0cb)]:
  - @prisma-idb/adapter-idb@0.10.0
  - @prisma-idb/driver-idb@0.10.0
  - @prisma-idb/runtime-idb@0.10.0
  - @prisma-idb/target-idb@0.10.0

## 0.9.1

### Patch Changes

- [#259](https://github.com/prisma-idb/prisma-idb/pull/259) [`85ce498`](https://github.com/prisma-idb/prisma-idb/commit/85ce498e3be3261f3aec0d2294a94923bb823c15) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Simplify read-plan construction and relation result shaping. Remove unused internal helpers while preserving query and include behavior.

- [#259](https://github.com/prisma-idb/prisma-idb/pull/259) [`dc718d0`](https://github.com/prisma-idb/prisma-idb/commit/dc718d016a9659e8026950d04f6df1b513741521) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Share scalar update validation and transaction execution, group migration descriptor checks before database access, and remove unused private relation helpers. Preserve existing write behavior and public exports.

- Updated dependencies [[`8775088`](https://github.com/prisma-idb/prisma-idb/commit/877508838881c9f0e77222458628475d7ffd7a57), [`9ae224d`](https://github.com/prisma-idb/prisma-idb/commit/9ae224d3a576a273bbcccb4ba5bc13d922e8c91d), [`8775088`](https://github.com/prisma-idb/prisma-idb/commit/877508838881c9f0e77222458628475d7ffd7a57), [`27fdc4f`](https://github.com/prisma-idb/prisma-idb/commit/27fdc4fd8a206326d7011b8ece8a04e2de7c8375)]:
  - @prisma-idb/adapter-idb@0.9.1
  - @prisma-idb/driver-idb@0.9.1
  - @prisma-idb/runtime-idb@0.9.1
  - @prisma-idb/target-idb@0.9.1

## 0.9.0

### Patch Changes

- Updated dependencies [[`e8146ff`](https://github.com/prisma-idb/prisma-idb/commit/e8146fffb0d5bbc543640ee5e5d25ad05a05e04f)]:
  - @prisma-idb/target-idb@0.9.0
  - @prisma-idb/adapter-idb@0.9.0
  - @prisma-idb/runtime-idb@0.9.0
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

- [#234](https://github.com/prisma-idb/prisma-idb/pull/234) [`1f885dd`](https://github.com/prisma-idb/prisma-idb/commit/1f885dd0c24fa3fb42d23cc1539997915f264288) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Support Prisma enum blocks and enum-typed fields in PSL and `defineContract`, including optional fields, lists, defaults, generated literal-union types, and string-based filtering.

  - The ORM client now rejects a create, update, or upsert that sets an enum field to an undeclared value, a non-array list value, or `null` on a required field. IndexedDB has no native enum type to reject these values.

### Patch Changes

- Updated dependencies [[`f89746c`](https://github.com/prisma-idb/prisma-idb/commit/f89746cfdeb2f4055bdc389efd64941f85d0886b), [`1f885dd`](https://github.com/prisma-idb/prisma-idb/commit/1f885dd0c24fa3fb42d23cc1539997915f264288)]:
  - @prisma-idb/target-idb@0.8.0
  - @prisma-idb/driver-idb@0.8.0
  - @prisma-idb/adapter-idb@0.8.0
  - @prisma-idb/runtime-idb@0.8.0

## 0.7.0

### Minor Changes

- [#231](https://github.com/prisma-idb/prisma-idb/pull/231) [`efcd242`](https://github.com/prisma-idb/prisma-idb/commit/efcd242c306b51fec92926c91cb5e38dc90488ef) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `createAutoMigratingIdbClient` now applies every pending migration exactly as planned, destructive operations included. The `policy` option and the `MigrationPolicy` type are removed.

  The old default refused destructive operations at runtime, so shipping a migration that dropped a store or an index (even just to change an index definition) stopped the app from opening for every user until the app passed `onDestructive: 'allow'`. Operations outside `allowedOperationClasses` were also skipped silently while the marker still advanced, leaving the database claiming a schema it didn't have.

  The review now happens where the developer is: `prisma-idb migration plan` warns on stderr when a migration drops a store, listing each store whose records will be deleted.

- [#231](https://github.com/prisma-idb/prisma-idb/pull/231) [`f48d1f9`](https://github.com/prisma-idb/prisma-idb/commit/f48d1f9c4b34625232c8f933171ffc84f9779854) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Foreign keys are now checked on every write that sets one.

  - **Compound foreign keys are checked as one tuple.** A plain write that set a compound foreign key used to throw "not supported". Now a single parent row must match every field. When an update sets only some fields of the key, the rest come from the row being updated. A key with any `null` field isn't checked, like SQL's `MATCH SIMPLE`.
  - **`setDefault` works on compound relations**, checking that one parent matches the whole default tuple. It used to throw.
  - **`createAll()` and `createCount()` check foreign keys.** They used to skip the check entirely. Rows that set a foreign key are now checked and inserted in one transaction, so one bad row writes nothing.
  - **`upsert()` checks foreign keys** on both its create and update branches. It used to check neither.
  - A foreign key that references a compound primary key is checked with a key-only lookup, in any field order.

- [#231](https://github.com/prisma-idb/prisma-idb/pull/231) [`78131cf`](https://github.com/prisma-idb/prisma-idb/commit/78131cffdb4bbb02ec91bf6a0a57bb72d193f4a2) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Adds compound primary keys and compound secondary indexes. `@@id([a, b])`, `@@unique([a, b])` and `@@index([a, b])` (PSL) and the equivalent TS-DSL `keyPath`/`IndexDef.keyPath` arrays now map directly to IndexedDB array `keyPath`s (`createObjectStore(name, { keyPath: [...] })` / `createIndex(name, [...])`). Previously `@@id([...])` was rejected with a claim that IndexedDB doesn't support compound keys, which is not true, so schemas with join tables or composite natural keys couldn't target the IDB family at all. Default compound index names join the member fields (`byUserId_effectiveFrom`-style), and schema diffing/verification and DDL emission are array-aware.

  `client-idb` builds and compares keys through shared helpers (`extractKeyFromRow`, `keyEquals`, `keyToken`), so compound keys work across `findUnique`, `update`, `delete`, `upsert`, cascades and `include()`. `keyEquals`/`keyToken` also compare `Date` and binary keys by value (including inside compound keys) rather than by reference. `CreateInput` now only makes the primary key optional when something actually fills it: a single-field `@default(autoincrement())` key (IndexedDB's key generator) or a key with its own `@default` such as `uuid()`/`cuid()`. A plain `@id` with no default, and every compound-key member without its own `@default`, is now required, since IndexedDB can't generate those keys and `create()` would otherwise fail at runtime with a `DataError`. Compound and `multiEntry` indexes are deliberately not used for single-field equality acceleration; accelerating them is left to the query planner.

  **Breaking (`client-idb`):** `getKeyPath` now throws when a model has no `storage.keyPath` instead of silently falling back to `"id"`, which used to mask malformed contracts.

  `sync-server` doesn't support compound-key models yet; `createSyncServer` now says so explicitly (and how to work around it) instead of reporting a generic "not a string keyPath" error.

- [#231](https://github.com/prisma-idb/prisma-idb/pull/231) [`78131cf`](https://github.com/prisma-idb/prisma-idb/commit/78131cffdb4bbb02ec91bf6a0a57bb72d193f4a2) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Adds key-only reads. A new `IdbKeysPlan` (`getKey(range)` for a single key, `getAllKeys(range, take)` otherwise) returns `{ key }` rows without deserializing records, with a new `KEYS_FAILED` error code. `client-idb` uses it for lookups that only ask "does a row with this primary key exist": foreign-key validation on create/update, the `setDefault` default-exists check, and `restrict` on shared-primary-key 1:1 relations. Lookups that need row values (cascades, `setNull`, upsert, non-primary-key targets, compound parent keys) are unchanged.

  Fixes a bug on the same path: a valid foreign key pointing at a `DateTime`-keyed parent was rejected with a false "FK violation", because two equal `Date` objects never compare `===`. Key-only lookups compare by IndexedDB key equality, so these now pass. The paths that later join on such a foreign key compare the same way now: referential actions (`cascade`, `restrict`, `setNull`, `setDefault`, `onUpdate` change detection) and `include()`. Without that, the child would have been silently orphaned when its parent was deleted, and never loaded by `include()`.

  `driver-idb` exports `IdbKeysPlan`; anything exhaustively switching over `IdbAtomicPlan` needs a `"keys"` case. `sync-extension-idb` treats `keys` as an untracked read.

- [#231](https://github.com/prisma-idb/prisma-idb/pull/231) [`78131cf`](https://github.com/prisma-idb/prisma-idb/commit/78131cffdb4bbb02ec91bf6a0a57bb72d193f4a2) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - The ORM `.count()` terminal and count-only `aggregate()` now use IndexedDB's native `count()` (`store.count(range)` / `index.count(range)`) through a new `IdbCountPlan`, instead of materializing every matching row just to measure the array. Native count is used only when the result cardinality is fully determined by the store/index and key range: no in-memory filter, no OR-union (which could double-count), and no `multiEntry` or compound index. `skip`/`take` are applied arithmetically to the native total. Everything else keeps the previous materialized behavior, so results are unchanged. Failures surface as `IdbExecuteError` with the new `COUNT_FAILED` code.

  `driver-idb` exports `IdbCountPlan`; anything exhaustively switching over `IdbAtomicPlan` needs a `"count"` case. `sync-extension-idb` treats `count` as an untracked read.

- [#231](https://github.com/prisma-idb/prisma-idb/pull/231) [`d06e11e`](https://github.com/prisma-idb/prisma-idb/commit/d06e11eb8173d1ce3841a1430ec2c7f5c7b4fca0) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Foreign-key checks now cover nested writes and defaults, so writes that used to succeed with a dangling reference now throw.

  - **Nested writes are checked.** A `create()` or `update()` with relation callbacks didn't check the row's own foreign keys, or those of the rows the callbacks created.
  - **Defaults are checked.** A foreign key filled in by `@default(...)` when the caller left it out, or by an `onUpdate` default, wasn't checked. The check now sees the row as it's written.
  - **Nested updates run `onUpdate` referential actions.** Changing a value that children refer to through a nested `update()` skipped them, so it neither cascaded nor restricted.

- [#231](https://github.com/prisma-idb/prisma-idb/pull/231) [`80fcda1`](https://github.com/prisma-idb/prisma-idb/commit/80fcda175bc4a54c2044a4a426f05210ae62dba9) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Referential actions now match what Postgres does with the same Prisma 8 schema, so a synced app's client and server allow the same changes.

  - **`onUpdate` defaults to `restrict`**, not `cascade`. Changing a value that children refer to now throws unless the relation declares `onUpdate: Cascade`, `SetNull` or `SetDefault`. Prisma 8 emits no `ON UPDATE` clause for an undeclared action, so Postgres rejects the change; the client used to cascade it locally and then fail on push.
  - **`noAction` behaves like `restrict`**, as `NO ACTION` does in SQL. It used to turn enforcement off, so the client would delete or change a parent that the server refused to, leaving dangling references locally.

### Patch Changes

- [#231](https://github.com/prisma-idb/prisma-idb/pull/231) [`7d0902c`](https://github.com/prisma-idb/prisma-idb/commit/7d0902ce756c7f0fcee0a073e4cb46261203860e) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Migrations now write their contract markers inside the same `upgradeneeded` transaction as their schema changes, so the two commit together or not at all. Previously the markers were written in a separate transaction after the upgrade. If the app was closed in between, the database kept the new schema with the old marker, and the next open replayed the migration.

  A failed upgrade now rejects with the error that caused it, instead of IndexedDB's generic `AbortError`. If the marker store is missing when markers need writing, the upgrade fails and rolls back. It used to log a warning and commit the schema without a marker. `writeMarkers` likewise rejects when the marker store is missing, instead of warning and resolving.

- [#231](https://github.com/prisma-idb/prisma-idb/pull/231) [`2f683ae`](https://github.com/prisma-idb/prisma-idb/commit/2f683ae8b1966be22dd26cd83f9821631eb90500) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `include()` on a relation with a compound foreign key now joins on every field of the relation. It used to join on the first field only, so it attached the wrong rows whenever two parents shared that field's value, such as two members with the same handle in different orgs. A parent with a `null` in any of the fields gets no related rows. The join uses a key range when an index or the related primary key covers exactly the relation's fields, in any order.

- [#231](https://github.com/prisma-idb/prisma-idb/pull/231) [`468fa2f`](https://github.com/prisma-idb/prisma-idb/commit/468fa2fc8a1eb36aaf5c3dd555b554da4e2ce6c0) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Fixes filters and sorting on `DateTime` and `Bytes` fields that aren't indexed. Values read back from IndexedDB are fresh objects, so the in-memory filter's `===` never matched two equal dates: `where({ createdAt: date })`, `eq` and `in` returned nothing, and `neq` returned the matching rows. The same query on a key or an indexed field worked, because it went through a key range. Filters now compare values the way IndexedDB compares keys, so the result no longer depends on whether a field is indexed.

  `orderBy` had the same problem. Equal dates never tied, so a second `orderBy` field was never used to break the tie. Sorting now follows IndexedDB's key order, with `null` last (first when descending).

  `target-idb/runtime` now exports the shared comparison helpers: `compareFieldValues`, `fieldValuesEqual`, `fieldValueToken`, `isValidIdbKey`, `keyEquals` and `keyToken`. `client-idb` still re-exports `keyEquals` and `keyToken`.

- Updated dependencies [[`7d0902c`](https://github.com/prisma-idb/prisma-idb/commit/7d0902ce756c7f0fcee0a073e4cb46261203860e), [`9c30fa9`](https://github.com/prisma-idb/prisma-idb/commit/9c30fa9f696b4d4cc6abf16b88ebcd6e57606994), [`78131cf`](https://github.com/prisma-idb/prisma-idb/commit/78131cffdb4bbb02ec91bf6a0a57bb72d193f4a2), [`468fa2f`](https://github.com/prisma-idb/prisma-idb/commit/468fa2fc8a1eb36aaf5c3dd555b554da4e2ce6c0), [`2f683ae`](https://github.com/prisma-idb/prisma-idb/commit/2f683ae8b1966be22dd26cd83f9821631eb90500), [`78131cf`](https://github.com/prisma-idb/prisma-idb/commit/78131cffdb4bbb02ec91bf6a0a57bb72d193f4a2), [`dcf7f15`](https://github.com/prisma-idb/prisma-idb/commit/dcf7f159b011c6f6b1b02f3168129784c7fb1aef), [`78131cf`](https://github.com/prisma-idb/prisma-idb/commit/78131cffdb4bbb02ec91bf6a0a57bb72d193f4a2), [`80fcda1`](https://github.com/prisma-idb/prisma-idb/commit/80fcda175bc4a54c2044a4a426f05210ae62dba9), [`78131cf`](https://github.com/prisma-idb/prisma-idb/commit/78131cffdb4bbb02ec91bf6a0a57bb72d193f4a2)]:
  - @prisma-idb/target-idb@0.7.0
  - @prisma-idb/driver-idb@0.7.0
  - @prisma-idb/adapter-idb@0.7.0
  - @prisma-idb/runtime-idb@0.7.0

## 0.6.1

### Patch Changes

- [#229](https://github.com/prisma-idb/prisma-idb/pull/229) [`a2d2d04`](https://github.com/prisma-idb/prisma-idb/commit/a2d2d0446ea91f34b68e6113be1f251beae87db1) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Publish the Prisma 8 packages under the `@prisma-idb` scope.

- Updated dependencies [[`a2d2d04`](https://github.com/prisma-idb/prisma-idb/commit/a2d2d0446ea91f34b68e6113be1f251beae87db1)]:
  - @prisma-idb/adapter-idb@0.6.1
  - @prisma-idb/driver-idb@0.6.1
  - @prisma-idb/runtime-idb@0.6.1
  - @prisma-idb/target-idb@0.6.1

## 0.6.0

### Minor Changes

- [#215](https://github.com/prisma-idb/prisma-idb/pull/215) [`a536222`](https://github.com/prisma-idb/prisma-idb/commit/a536222379c2d16ddd66c75ae0c0e4e948ea67a0) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `IdbRuntime.execute()` is split into `query()` (returns rows, as an `AsyncIterableResult<Row>`) and `execute()` (returns `RuntimeStatementStats` — `{ affectedRows }` — for statements run purely for their side effects), mirroring the upstream `RuntimeCore` split. Every internal call site (`client-idb`'s store accessor, relation loader, mutation executor) has moved to `query()`.

  Alongside the split, `driver-idb`'s delete execution now walks a cursor instead of calling `store.delete(key)` directly, so both single-key and range (`deleteMany`) deletes echo back the rows they actually removed and report an accurate `affectedRows` count — previously delete always resolved with an empty result regardless of what was deleted.

  **Breaking:** anything constructing or calling `IdbRuntime` directly (not through `client-idb`'s generated client) must switch its read paths from `execute()` to `query()`; `execute()` now returns statement stats, not rows.

### Patch Changes

- [#215](https://github.com/prisma-idb/prisma-idb/pull/215) [`a536222`](https://github.com/prisma-idb/prisma-idb/commit/a536222379c2d16ddd66c75ae0c0e4e948ea67a0) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Fixes `createAutoMigratingIdbClient` getting permanently stuck behind a hash-only "bridge" migration — one whose package has zero ops because only the contract's hashing changed, not its structure. The per-space marker write was previously gated on `pendingOps.length > 0`, so a space with an empty-ops package never wrote its marker forward to `targetHash`; since nothing changes on a retry either, the space could never converge. The marker now advances whenever it's behind `targetHash`, regardless of whether the migration itself had any ops to apply.

- [#215](https://github.com/prisma-idb/prisma-idb/pull/215) [`a536222`](https://github.com/prisma-idb/prisma-idb/commit/a536222379c2d16ddd66c75ae0c0e4e948ea67a0) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Moves every package off the archived `@prisma-next/*`-scoped fork onto the packages it merged into upstream: `@prisma/orm-framework`, `@prisma/orm-postgres`, `@prisma/orm-toolchain`, and `@prisma/cli-engine`, all pinned to `8.0.0-rc.5`. This is a mechanical import-path rewrite with no behavior change on its own — the migration content-hash format (bare hex, no `sha256:` prefix) already shipped in an earlier release and is unaffected.

  Config files that consuming apps author now follow the upstream-unified `prisma.config.ts` / `prisma.config.postgres.ts` naming (replacing `prisma-next.config.ts`), matching the same `@prisma/cli-engine` envelope every other ORM family uses.

- Updated dependencies [[`a536222`](https://github.com/prisma-idb/prisma-idb/commit/a536222379c2d16ddd66c75ae0c0e4e948ea67a0), [`a536222`](https://github.com/prisma-idb/prisma-idb/commit/a536222379c2d16ddd66c75ae0c0e4e948ea67a0)]:
  - @prisma-next-idb/target-idb@0.6.0
  - @prisma-next-idb/driver-idb@0.6.0
  - @prisma-next-idb/adapter-idb@0.6.0
  - @prisma-next-idb/runtime-idb@0.6.0

## 0.5.0

### Minor Changes

- [#213](https://github.com/prisma-idb/prisma-idb/pull/213) [`dc9b4ec`](https://github.com/prisma-idb/prisma-idb/commit/dc9b4eceb33e3f94898a4eae28e3f9ba3886bc09) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Closes out the three ADR 009 referential-action follow-ups: recursive (multi-hop) `onDelete` cascade, `onUpdate` referential actions (`@relation(onUpdate: ...)`, defaulting to `cascade`), and `setDefault` support backed by a new `IdbModelStorage.fieldDefaults`/`ModelDef.fieldDefaults` map of literal `@default(...)` values. `update()`/`updateAll()`/`updateCount()`/`upsert()` now enforce `cascade`/`setNull`/`setDefault`/`restrict`/`noAction` the same way delete already did, including transitive multi-hop propagation with cycle-safe recursion.

  Also adds `defineContract` validation rejecting a relation and its reciprocal both declaring the same `onDelete`/`onUpdate` kind — only one side is ever read at runtime, so a conflicting pair on the TS-DSL authoring path is now a build-time error instead of a silently-ignored declaration.

  **Breaking:** `upsert()` now requires a transaction-capable executor (`IdbRuntime`, via `createIdbClient`/`createAutoMigratingIdbClient`) unconditionally, matching `update`/`updateAll`/`deleteAll` (which already required one unconditionally). `create`/`delete` remain conditional — they only require a transaction when the write actually touches nested relations, scalar FK fields, or enforceable child relations. `upsert()` previously kept a non-atomic fallback for a bare `IdbQueryExecutor` (no `.transaction()`) — that fallback couldn't run `onUpdate` referential-action enforcement, so it's been removed rather than special-cased around. The plan-level `IdbUpsertAst` type is also removed (it was only ever produced by that fallback).

### Patch Changes

- Updated dependencies [[`dc9b4ec`](https://github.com/prisma-idb/prisma-idb/commit/dc9b4eceb33e3f94898a4eae28e3f9ba3886bc09)]:
  - @prisma-next-idb/target-idb@0.5.0
  - @prisma-next-idb/adapter-idb@0.5.0
  - @prisma-next-idb/runtime-idb@0.5.0
  - @prisma-next-idb/driver-idb@0.5.0

## 0.4.0

### Minor Changes

- [#211](https://github.com/prisma-idb/prisma-idb/pull/211) [`d54b62d`](https://github.com/prisma-idb/prisma-idb/commit/d54b62db76c7ff242511c0c010d5f983d9bceb25) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Add `@default(...)` and bare `@updatedAt` support to the IDB family's PSL interpreter: literal defaults, `now()`, `uuid()`/`uuid(7)`, `cuid()`, and `autoincrement()` (mapped to IndexedDB's native auto-incrementing keys). Fields with an `onCreate` default — including `temporal.updatedAt()` from the previous release — are now correctly optional in `create()`'s input type, not just the primary key.

### Patch Changes

- Updated dependencies [[`d54b62d`](https://github.com/prisma-idb/prisma-idb/commit/d54b62db76c7ff242511c0c010d5f983d9bceb25)]:
  - @prisma-next-idb/target-idb@0.4.0
  - @prisma-next-idb/adapter-idb@0.4.0
  - @prisma-next-idb/runtime-idb@0.4.0
  - @prisma-next-idb/driver-idb@0.4.0

## 0.3.0

### Minor Changes

- [#208](https://github.com/prisma-idb/prisma-idb/pull/208) [`f91e806`](https://github.com/prisma-idb/prisma-idb/commit/f91e8066fd06d18b3e8fba51ee95116222980a32) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Add `createManagedAutoIdbClient`, a convenience wrapper composing `createManagedIdbClient` with `createAutoMigratingIdbClient`. Threads `dbName`/`factory` once to both the managed wrapper and the underlying auto-migrating factory, instead of requiring callers to hand-compose the two (which meant writing `dbName` in two separate option bags with nothing tying them together — a drift between the two silently makes `reset()` delete the wrong database).

### Patch Changes

- Updated dependencies [[`f91e806`](https://github.com/prisma-idb/prisma-idb/commit/f91e8066fd06d18b3e8fba51ee95116222980a32)]:
  - @prisma-next-idb/target-idb@0.3.0
  - @prisma-next-idb/adapter-idb@0.3.0
  - @prisma-next-idb/runtime-idb@0.3.0
  - @prisma-next-idb/driver-idb@0.3.0

## 0.2.0

### Minor Changes

- [#205](https://github.com/prisma-idb/prisma-idb/pull/205) [`fcb4aca`](https://github.com/prisma-idb/prisma-idb/commit/fcb4aca55f17b3940a6737b3588256429b62ac3c) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Improved index utilisation on FK-targets and logical conditions; ported PSL parsing and schema verification to the updated @prisma-next APIs, and fixed schema-verify reporting the dotted contract path instead of the plain store name for index-level drift issues.

### Patch Changes

- Updated dependencies []:
  - @prisma-next-idb/target-idb@0.2.0
  - @prisma-next-idb/driver-idb@0.2.0
  - @prisma-next-idb/adapter-idb@0.2.0
  - @prisma-next-idb/runtime-idb@0.2.0

## 0.1.2

### Patch Changes

- [#201](https://github.com/prisma-idb/prisma-idb/pull/201) [`d7b767b`](https://github.com/prisma-idb/prisma-idb/commit/d7b767b74dd113f9f8758ef7718c0272a8ddc247) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Better create operations using separate "add" plan instead of overwriting with "put", improved migration hash validation, better onDelete referential actions handling, improved auto-migration client behavior

- Updated dependencies [[`d7b767b`](https://github.com/prisma-idb/prisma-idb/commit/d7b767b74dd113f9f8758ef7718c0272a8ddc247)]:
  - @prisma-next-idb/runtime-idb@0.1.2
  - @prisma-next-idb/driver-idb@0.1.2
  - @prisma-next-idb/adapter-idb@0.1.2
  - @prisma-next-idb/target-idb@0.1.2

## 0.1.1

### Patch Changes

- [#195](https://github.com/prisma-idb/prisma-idb/pull/195) [`52183bd`](https://github.com/prisma-idb/prisma-idb/commit/52183bdf47848eec028daae53b7328db945dbb78) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - add README files to all packages

- Updated dependencies [[`52183bd`](https://github.com/prisma-idb/prisma-idb/commit/52183bdf47848eec028daae53b7328db945dbb78)]:
  - @prisma-next-idb/adapter-idb@0.1.1
  - @prisma-next-idb/runtime-idb@0.1.1
  - @prisma-next-idb/driver-idb@0.1.1
  - @prisma-next-idb/target-idb@0.1.1

## 0.1.0

### Minor Changes

- Initial release of the @prisma-next-idb family — a ground-up rewrite using the Prisma extension framework with ContractSpace-driven runtime, replacing the manifest-based generator approach.

### Patch Changes

- Updated dependencies []:
  - @prisma-next-idb/adapter-idb@0.1.0
  - @prisma-next-idb/runtime-idb@0.1.0
  - @prisma-next-idb/driver-idb@0.1.0
  - @prisma-next-idb/target-idb@0.1.0
