# @prisma-idb/sync-extension-idb

## 0.14.1

### Patch Changes

- [#556](https://github.com/prisma-idb/prisma-idb/pull/556) [`be0c935`](https://github.com/prisma-idb/prisma-idb/commit/be0c935c0102fc0a7ead00a7929a84f0ca617670) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - A pull no longer overwrites an unsent edit on a row whose primary key is or contains `Bytes`.

  - Before, a local write and a pull recorded the row's sync state under two different ids, so the pull never saw that an edit was waiting.
  - Edits of these rows that were already queued before you upgrade stay unprotected until they are pushed.

- [#560](https://github.com/prisma-idb/prisma-idb/pull/560) [`bddc7cf`](https://github.com/prisma-idb/prisma-idb/commit/bddc7cfa8e895e3e86fb1768336aba1e6cb15215) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - A sync client created with its own `keyRange` can now track deletes when there is no global `IDBKeyRange`.

  - Before, a tracked delete failed with `IDBKeyRange is not defined`, for example in Node with an injected IndexedDB.

- Updated dependencies [[`c79ca0c`](https://github.com/prisma-idb/prisma-idb/commit/c79ca0c3fc9b0d5ec74ed8f0f23864eac7a23426), [`27adfa2`](https://github.com/prisma-idb/prisma-idb/commit/27adfa29a53f395aa6ecad23111cbaf63a6b94fd), [`acf28a2`](https://github.com/prisma-idb/prisma-idb/commit/acf28a278f3a304372b3a76a8475b8b1a96c5739), [`8c75c0d`](https://github.com/prisma-idb/prisma-idb/commit/8c75c0d4b3676ab90c977fd5aa045010a8761aba), [`e67ed2e`](https://github.com/prisma-idb/prisma-idb/commit/e67ed2e76259ba3c71960f4693c0f4bbd08443b4)]:
  - @prisma-idb/family-idb@0.18.1
  - @prisma-idb/target-idb@0.18.1
  - @prisma-idb/client-idb@0.18.1
  - @prisma-idb/adapter-idb@0.18.1
  - @prisma-idb/runtime-idb@0.18.1
  - @prisma-idb/driver-idb@0.18.1

## 0.14.0

### Minor Changes

- [#431](https://github.com/prisma-idb/prisma-idb/pull/431) [`2807f86`](https://github.com/prisma-idb/prisma-idb/commit/2807f86a9bbb583f697b2baf49a77b9f655e4af6) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `prisma-idb migration plan --rename Old:New` now plans a model rename that keeps its object store, and the sync extension moves queued edits to the new model name.

  - The migration records both names in `renameModel`. In the upgrade transaction, unsynced outbox events and their version metadata move to the new name, including on devices that skip releases.
  - The upgrade stops if the new name already has outbox events or version metadata. Use a fresh model name, or recover pending edits and clear the retired model's sync history first.
  - Planning refuses a model name change on an existing store without `--rename`, and refuses a rename that moves the model to a different store.
  - Rename the model on the server in the same release. The server classifies earlier changelog rows under the old name as `unknown-model` during pulls, so devices behind on pulls can miss those changes.
  - `openAndUpgrade` passes the operation's position in `ops` to `onTransformRecords` as a fourth argument, because the callback receives a copy of the operation.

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

- [#414](https://github.com/prisma-idb/prisma-idb/pull/414) [`66bbd88`](https://github.com/prisma-idb/prisma-idb/commit/66bbd88ce9db12d0fa086ca78333ff33cf97a33b) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `createSyncIdbClient`, `createAutoMigratingSyncIdbClient` and the managed sync client accept `middleware` and pass it to the client's runtime, as `createIdbClient` does. Before, the auto-migrating sync client accepted the option and dropped it.

- [#407](https://github.com/prisma-idb/prisma-idb/pull/407) [`923dd11`](https://github.com/prisma-idb/prisma-idb/commit/923dd1186369d6711f2dc57cd796ced53bc4c59c) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - HTTP sync encodes `BigInt`, `DateTime` and `Bytes` values with the client contract, and an event that fails to encode no longer blocks the rest of the batch.

  - **Keys and bounds.** Binary delete keys and range bounds use the same base64 encoding as record fields.
  - **Encoding failures.** An event that fails to encode or serialize is reported as a permanent failure. The worker sends the rest of the batch.
  - **Queued events.** After you upgrade, a queued event fails permanently if a `Json` field holds a Date, a BigInt, bytes, an undefined object member or another non-JSON value. The worker records the failure on the event and continues.
  - **Breaking: `SyncRequestContext`.** It requires `contract`. The worker supplies it. If you build a context yourself, pass the client contract.
  - **Custom JSON transports.** Call `toWireEvent(context.contract, event)` for each event before you serialize it, and handle encoding and serialization failures per event.

### Patch Changes

- [#500](https://github.com/prisma-idb/prisma-idb/pull/500) [`89f37da`](https://github.com/prisma-idb/prisma-idb/commit/89f37da3fcf610ab24eaa2b512ec522bab8e9da2) Thanks [@kryyo1441](https://github.com/kryyo1441)! - `new IdbAdapter()` no longer takes a codec lookup.

  - The adapter never read the lookup, so query plans and results are the same as before.
  - If you construct `IdbAdapter` yourself, remove the argument: `new IdbAdapter(idbCodecLookup)` becomes `new IdbAdapter()`. TypeScript reports the old call as an error.

- [#416](https://github.com/prisma-idb/prisma-idb/pull/416) [`ce452a9`](https://github.com/prisma-idb/prisma-idb/commit/ce452a9510d0bee55183cb1a10b19620297f77aa) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - A pulled row for a model the client contract doesn't have, such as one a migration removed, now moves the cursor past it. Before, a page made only of such rows left the cursor in place, so the worker requested the same page on every cycle and never pulled later changes.

  The SQL sync server refuses a pull from a client whose storage hash differs from the server's, unless you set `contractCheck: "off"`. So a client that is older than the server does not receive rows for a model it doesn't know yet, and the worker keeps its cursor on the resulting `contractmismatch`. With `contractCheck: "off"`, rows for a model the client lacks are consumed and not pulled again after an upgrade.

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

- [#417](https://github.com/prisma-idb/prisma-idb/pull/417) [`142b1c8`](https://github.com/prisma-idb/prisma-idb/commit/142b1c898035f68bfe0b96cc41c7e630ef021f14) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Sync version metadata uses distinct IDs for `Infinity` and `-Infinity` keys, so pending edits and pulled changes refer to the same record.

  - **Upgrade order.** Upgrade the SQL sync server and every pulling client before you write infinities to synced fields. Older clients skip rows with infinite `Float` values and permanently advance their pull cursor past them. The storage hash stays the same, so the contract check doesn't stop them.

- [#401](https://github.com/prisma-idb/prisma-idb/pull/401) [`587cdff`](https://github.com/prisma-idb/prisma-idb/commit/587cdff582b6b4580d3bb1c072375266858e7185) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - PSL schemas take `@onCreate(fn())` and `@onUpdate(fn())`, as in upstream Prisma 8. The client runs the generator function when a record is created or updated. The functions are `now()` on `DateTime` fields, and `uuid()`, `uuid(7)`, `cuid(2)`, `ulid()`, `nanoid(size?)` and `ksuid()` on `String` fields. Generated values may now sit on optional fields; an explicit `null` still wins.

  Breaking: Prisma 8 removed some Prisma 6 forms, and `contract emit` now refuses them, naming what to write instead:

  - `@default(uuid())` and `@default(cuid())`: write `@onCreate(uuid())` and `@onCreate(cuid(2))` (`PSL_GENERATOR_IN_DEFAULT`).
  - `@updatedAt` and the `temporal.updatedAt()` type: write `DateTime @onCreate(now()) @onUpdate(now())`.

  TypeScript contracts write the same generators with upstream's `gen` helpers, from `@prisma-idb/family-idb/contract-ts`: `defaults: { id: { onCreate: gen.uuid(7) }, updatedAt: { onCreate: gen.now(), onUpdate: gen.now() } }`. Each call resolves through the same functions as PSL. Breaking: `uuidv4()`, `uuidv7()`, `cuid2()` and `updatedAt()` are removed; write `{ onCreate: gen.uuid() }`, `{ onCreate: gen.uuid(7) }`, `{ onCreate: gen.cuid(2) }` and `{ onCreate: gen.now(), onUpdate: gen.now() }`. `now()` and `autoincrement()` are unchanged.

  A primary key never changes, so any `@onUpdate(...)` on a key field is refused. The code `IDB_TEMPORAL_UPDATED_AT_ON_KEY_FIELD` is renamed `IDB_ON_UPDATE_ON_KEY_FIELD`.

  The rewritten schema or contract emits the same contract, so existing databases need no migration. A schema shared with a SQL sync server now means the same thing on both sides. `@default(now())` and `@default(autoincrement())` are unchanged.

- [#438](https://github.com/prisma-idb/prisma-idb/pull/438) [`ef8bf29`](https://github.com/prisma-idb/prisma-idb/commit/ef8bf29bfe1363ba83d6f4469967fc373a127c4b) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - IndexedDB writes and sync now reject non-JSON values in `Json` fields, including `Json[]` elements.

  - **Object properties.** Omit properties with `undefined` values. Use plain objects with enumerable string-keyed data properties.
  - **Arrays.** Supply a JSON value at every index. Remove extra properties, including `toJSON`.
  - **Other JavaScript types.** Convert values such as `Date`, `bigint`, and `Uint8Array` to your application's JSON representation before writing them.
  - **Depth and shared references.** Keep nesting within 1,000 arrays or objects. Shared references can add up to 1,000,000 units of repeated JSON data, counting values, object properties, and UTF-16 code units in strings and property names.
  - **Existing `Json[]` data.** If a stored list has invalid elements, replace the whole list with valid JSON values before calling `push()`, `addToSet()`, or `pull()`.
  - **Pending writes.** The ORM captures JSON input when it prepares the write. Later edits to your input object leave the captured value intact.

- [#416](https://github.com/prisma-idb/prisma-idb/pull/416) [`469f227`](https://github.com/prisma-idb/prisma-idb/commit/469f2278eb357afaa2bf5f8a9243646f70a8b804) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - When a push fails and recording the failed attempt also fails, the worker now reports the push failure, and logs the second failure with `console.error`. Before, the second error replaced the first, so the `error` event and the rejected `forceSync()` named the bookkeeping failure instead of the transport failure. A tracked transaction that queues a very large number of outbox events no longer rejects after it has committed.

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

- Updated dependencies [[`c20ef69`](https://github.com/prisma-idb/prisma-idb/commit/c20ef6934e570fc7f99cf28f9728b167f7dd4fc3), [`89f37da`](https://github.com/prisma-idb/prisma-idb/commit/89f37da3fcf610ab24eaa2b512ec522bab8e9da2), [`f50b91a`](https://github.com/prisma-idb/prisma-idb/commit/f50b91a5681688ba795951a6d2a412e0735b24a0), [`ea12f85`](https://github.com/prisma-idb/prisma-idb/commit/ea12f851c39ebbbc4b0ae6ea4ec35834a138cdda), [`a704570`](https://github.com/prisma-idb/prisma-idb/commit/a7045700eddf6b4341b42dccbc60d0d622984c65), [`9e86b31`](https://github.com/prisma-idb/prisma-idb/commit/9e86b31bd00a598266681f0a23d824cd289a2403), [`fb4b41b`](https://github.com/prisma-idb/prisma-idb/commit/fb4b41b9a17c061da674ae35ebe7a4a1da6ed5ac), [`c5497d2`](https://github.com/prisma-idb/prisma-idb/commit/c5497d28ed9617a09deb964d6863161bef944f54), [`8002946`](https://github.com/prisma-idb/prisma-idb/commit/8002946a5c744528156003c0a8baa5c7fd7f7ec0), [`cb03796`](https://github.com/prisma-idb/prisma-idb/commit/cb03796c0e4805729e8447a485cb359ed6a5e73f), [`e3990c8`](https://github.com/prisma-idb/prisma-idb/commit/e3990c87ad3400f678d34f5273ef060ba0903b8e), [`82fb82f`](https://github.com/prisma-idb/prisma-idb/commit/82fb82f18469cd9cacd0c766ecea93af6ac5ec4a), [`f50b91a`](https://github.com/prisma-idb/prisma-idb/commit/f50b91a5681688ba795951a6d2a412e0735b24a0), [`2c1d478`](https://github.com/prisma-idb/prisma-idb/commit/2c1d4786000aa425e7142af24c93ea97c37f23de), [`404a816`](https://github.com/prisma-idb/prisma-idb/commit/404a8168729072d1de68ffe5593b39634961549d), [`b14c595`](https://github.com/prisma-idb/prisma-idb/commit/b14c595e8fed19dda4974c038993f047e8452818), [`142b1c8`](https://github.com/prisma-idb/prisma-idb/commit/142b1c898035f68bfe0b96cc41c7e630ef021f14), [`142b1c8`](https://github.com/prisma-idb/prisma-idb/commit/142b1c898035f68bfe0b96cc41c7e630ef021f14), [`587cdff`](https://github.com/prisma-idb/prisma-idb/commit/587cdff582b6b4580d3bb1c072375266858e7185), [`125fa58`](https://github.com/prisma-idb/prisma-idb/commit/125fa5809f08b73343e70db7b4e5248a378f6fa6), [`66da188`](https://github.com/prisma-idb/prisma-idb/commit/66da18849081b7cb6ca5fb98b010d551eaf69d7a), [`5df822e`](https://github.com/prisma-idb/prisma-idb/commit/5df822e176381eae26d04ced9aae0b6a39de8ba0), [`ef8bf29`](https://github.com/prisma-idb/prisma-idb/commit/ef8bf29bfe1363ba83d6f4469967fc373a127c4b), [`613616a`](https://github.com/prisma-idb/prisma-idb/commit/613616a95d3210bbdb086e75a71bb6cbe9fbd32b), [`b4495c5`](https://github.com/prisma-idb/prisma-idb/commit/b4495c5285b83d8b116563c72246d9d05e3e513b), [`7efb344`](https://github.com/prisma-idb/prisma-idb/commit/7efb3447687f8bf3cda95225ceb4073432929921), [`24ce30b`](https://github.com/prisma-idb/prisma-idb/commit/24ce30b17656090d1233f83ee749ea2837290e6f), [`05fb7d2`](https://github.com/prisma-idb/prisma-idb/commit/05fb7d2bf717c258fd847630ce2f002c0ea4a2d5), [`2807f86`](https://github.com/prisma-idb/prisma-idb/commit/2807f86a9bbb583f697b2baf49a77b9f655e4af6), [`5697d8c`](https://github.com/prisma-idb/prisma-idb/commit/5697d8cea94c49a2e782d3272c660c38e3e17b04), [`e6a8db4`](https://github.com/prisma-idb/prisma-idb/commit/e6a8db43470c1023a3ae77a94e12d8341fd64d7d), [`9e9cb29`](https://github.com/prisma-idb/prisma-idb/commit/9e9cb290e155fd2af100ded2a0b0a93f78edd7d9), [`d5e1761`](https://github.com/prisma-idb/prisma-idb/commit/d5e176191e3d219451e981af380ce07ba3cb0d4a), [`0175d23`](https://github.com/prisma-idb/prisma-idb/commit/0175d237ec8173cb49bc50f6d07cfb850d594c8b), [`bb4d7ca`](https://github.com/prisma-idb/prisma-idb/commit/bb4d7cad664889834cc32e73e91e4a447ef45dd1), [`4adbabb`](https://github.com/prisma-idb/prisma-idb/commit/4adbabb2e7e34e19f1e00ae442d8ce73673a156f), [`d54ccd3`](https://github.com/prisma-idb/prisma-idb/commit/d54ccd3770718721da672aa475c397b2b7a15b81), [`9233600`](https://github.com/prisma-idb/prisma-idb/commit/9233600ce9b5a7cf580ed92549fd5db9941b96ce), [`20fd8e5`](https://github.com/prisma-idb/prisma-idb/commit/20fd8e50c6c99e4bead6ebfbe1430baf87b9aaaf), [`2684f32`](https://github.com/prisma-idb/prisma-idb/commit/2684f3274ab389fb763b863a51c438b63cc785ea), [`359c4dc`](https://github.com/prisma-idb/prisma-idb/commit/359c4dcc7707df1333b2e0a5aa025845e75f5432), [`c1e8a0e`](https://github.com/prisma-idb/prisma-idb/commit/c1e8a0e1e4b1fe136483679d87544fbe0c0b86c5), [`aa11e3d`](https://github.com/prisma-idb/prisma-idb/commit/aa11e3d252496e5ee39fd8d3301916d90c5a0cff), [`8481a35`](https://github.com/prisma-idb/prisma-idb/commit/8481a35328fd03b9d4b1703c51ec40b4ec47a5af), [`94af73f`](https://github.com/prisma-idb/prisma-idb/commit/94af73f643ec9a6ca730a28c3a78a0b98f95574b), [`e052e44`](https://github.com/prisma-idb/prisma-idb/commit/e052e4429fe932015e61f6c2f486702301f67d66), [`002bac9`](https://github.com/prisma-idb/prisma-idb/commit/002bac9d8d7f39e7006acbaf833f9e8b3729fb74), [`c2d4de8`](https://github.com/prisma-idb/prisma-idb/commit/c2d4de852304b250ab6cb54d03d2596272d84781), [`34d8322`](https://github.com/prisma-idb/prisma-idb/commit/34d83229dfa7b2a909a92b2e4d8066f2930d7edf), [`c59e1f7`](https://github.com/prisma-idb/prisma-idb/commit/c59e1f74e33e900590a753743ca26f937ae970c8), [`6a7d5be`](https://github.com/prisma-idb/prisma-idb/commit/6a7d5be680115ac8621ad8446df24791f7342516), [`c27c2e6`](https://github.com/prisma-idb/prisma-idb/commit/c27c2e6da96ecd3daeaff87ad8fc35c4e9ce872a), [`f50b91a`](https://github.com/prisma-idb/prisma-idb/commit/f50b91a5681688ba795951a6d2a412e0735b24a0), [`7518756`](https://github.com/prisma-idb/prisma-idb/commit/7518756731f3af86e33602fcea3615bc654818d8), [`c1d3b91`](https://github.com/prisma-idb/prisma-idb/commit/c1d3b916c871807af6519266faad874fca5a7578), [`d0ac2ab`](https://github.com/prisma-idb/prisma-idb/commit/d0ac2aba3bfbf3d680c63d2cb89dd98f348754cf), [`6afa10f`](https://github.com/prisma-idb/prisma-idb/commit/6afa10fb07d028e6a508d1b2674fff0dba9957ae)]:
  - @prisma-idb/client-idb@0.18.0
  - @prisma-idb/family-idb@0.18.0
  - @prisma-idb/target-idb@0.18.0
  - @prisma-idb/adapter-idb@0.18.0
  - @prisma-idb/driver-idb@0.18.0
  - @prisma-idb/runtime-idb@0.18.0

## 0.13.0

### Minor Changes

- [#391](https://github.com/prisma-idb/prisma-idb/pull/391) [`7e2c888`](https://github.com/prisma-idb/prisma-idb/commit/7e2c8889fe430d3baf5691e5927e9c63b2607991) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Pull every waiting page in one sync cycle. The pull endpoint now responds with `{ logs, hasMore }` instead of a bare array, and `pull` returns `hasMore` alongside `logs`. While `hasMore` is true, the sync worker pulls the next page right away, pushing any new local edits between pages, instead of waiting `intervalMs` per page. A custom `pullHandler` must now return `{ logs, hasMore }`. Export `PullPage` and `pullResponseSchema`. Update the client and server together: an older client cannot parse the new response.

### Patch Changes

- [#393](https://github.com/prisma-idb/prisma-idb/pull/393) [`d1757bf`](https://github.com/prisma-idb/prisma-idb/commit/d1757bfe4e06fac85980a0afdc750116701ebdd8) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Attach the original error as `cause` when `createSyncServer` rejects a record validator and when contract publication fails and cannot be restored. Remove unused assignments, including one line in the generated client's push handler. Behavior is otherwise unchanged.
- Updated dependencies [[`2b675eb`](https://github.com/prisma-idb/prisma-idb/commit/2b675eb99f97b3e213e0157cd7d93eeb268491a7), [`d1757bf`](https://github.com/prisma-idb/prisma-idb/commit/d1757bfe4e06fac85980a0afdc750116701ebdd8), [`d89e62a`](https://github.com/prisma-idb/prisma-idb/commit/d89e62a662b8965f315326ba5ecee9af1d086cdb)]:
  - @prisma-idb/client-idb@0.17.0
  - @prisma-idb/family-idb@0.17.0
  - @prisma-idb/adapter-idb@0.17.0
  - @prisma-idb/driver-idb@0.17.0
  - @prisma-idb/runtime-idb@0.17.0
  - @prisma-idb/target-idb@0.17.0

## 0.12.1

### Patch Changes

- Updated dependencies [[`6e7ff35`](https://github.com/prisma-idb/prisma-idb/commit/6e7ff3584887e1056715ea9a40f47ad9cb84221d)]:
  - @prisma-idb/client-idb@0.16.1
  - @prisma-idb/target-idb@0.16.1
  - @prisma-idb/adapter-idb@0.16.1
  - @prisma-idb/family-idb@0.16.1
  - @prisma-idb/runtime-idb@0.16.1
  - @prisma-idb/driver-idb@0.16.1

## 0.12.0

### Minor Changes

- [#384](https://github.com/prisma-idb/prisma-idb/pull/384) [`23e8186`](https://github.com/prisma-idb/prisma-idb/commit/23e8186d90c7426e1d998122e2b422eaa2daa901) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Add `forceSync({ overrideBackoff: true })` to retry pending outbox events immediately for one sync cycle. Calls without the option continue to respect event retry delays. Export `ForceSyncOptions` and clarify the default behavior.

## 0.11.0

### Minor Changes

- [#372](https://github.com/prisma-idb/prisma-idb/pull/372) [`3227da2`](https://github.com/prisma-idb/prisma-idb/commit/3227da2debdb89ec80ee48e2d333a17f2fa10a44) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Expose typed enums synchronously on managed sync handles without opening IndexedDB, including during server rendering.

- [#377](https://github.com/prisma-idb/prisma-idb/pull/377) [`5773e88`](https://github.com/prisma-idb/prisma-idb/commit/5773e8838bd6418fb5e7be4934281348fc052c28) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Report applied changelog entries in `pullcompleted` and `applyPull` results as `{ model, key, op }` changes. Use native IndexedDB keys, preserve compound-key order, and report ownership revocations as deletes. Skipped or rolled-back entries are excluded.

  `PullCompletedEvent` and `ApplyPullResult` now require the `changes` field.

- [#375](https://github.com/prisma-idb/prisma-idb/pull/375) [`5075d4d`](https://github.com/prisma-idb/prisma-idb/commit/5075d4d7cf77567ae0bfba9a9907c384cf108fff) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Move the sync storage hash from a custom header into the push JSON body and pull query. Remove `STORAGE_HASH_HEADER` and require the hash in the request schemas. Breaking: deploy the updated client and server together.

- [#374](https://github.com/prisma-idb/prisma-idb/pull/374) [`6fa2057`](https://github.com/prisma-idb/prisma-idb/commit/6fa205759889c0fca9ac273e0bbee222d8b6b383) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Add `outbox.hasPending()`, `outbox.pendingCount()`, and committed `outboxchange` notifications for tracked writes and push results.

  Breaking: contract mismatches now emit only `contractmismatch`, without a duplicate `error` event. `forceSync()` still rejects and the worker still enters the error status.

- [#377](https://github.com/prisma-idb/prisma-idb/pull/377) [`868c2bc`](https://github.com/prisma-idb/prisma-idb/commit/868c2bc77ea6b72cb8bbc3eb7dfbed625c87bf09) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Add the opt-in `syncOnReconnect` worker option to sync on browser online and visible-page events. Overlapping events share the active cycle, and stopping removes the listeners.

- [#374](https://github.com/prisma-idb/prisma-idb/pull/374) [`9731dc5`](https://github.com/prisma-idb/prisma-idb/commit/9731dc571031d131407056bd62ea0feb1a3f6c77) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Make `worker.stop()` wait for the active cycle and suppress later cycle notifications. Await it before resetting on sign-out. Store the pull cursor in IndexedDB so it survives reloads and is cleared by `reset()`; remove `getCursor` and `setCursor` options.

  Replace the sync migration history with one baseline that includes the meta store. Existing browser databases must be recreated. Resetting discards queued local edits, so sync them before upgrading when possible.

### Patch Changes

- Updated dependencies [[`3227da2`](https://github.com/prisma-idb/prisma-idb/commit/3227da2debdb89ec80ee48e2d333a17f2fa10a44), [`f1d3134`](https://github.com/prisma-idb/prisma-idb/commit/f1d31345542f3a67eb7785592bdcf38ed14c23e9), [`e73e50a`](https://github.com/prisma-idb/prisma-idb/commit/e73e50ad12a97c63413b67a69772d7523e33bf4a)]:
  - @prisma-idb/client-idb@0.16.0
  - @prisma-idb/family-idb@0.16.0
  - @prisma-idb/target-idb@0.16.0
  - @prisma-idb/driver-idb@0.16.0
  - @prisma-idb/adapter-idb@0.16.0
  - @prisma-idb/runtime-idb@0.16.0

## 0.10.1

### Patch Changes

- Updated dependencies [[`e12724c`](https://github.com/prisma-idb/prisma-idb/commit/e12724cca4a748d6ae18468c5aa388930254b4da)]:
  - @prisma-idb/client-idb@0.15.1
  - @prisma-idb/target-idb@0.15.1
  - @prisma-idb/driver-idb@0.15.1
  - @prisma-idb/adapter-idb@0.15.1
  - @prisma-idb/runtime-idb@0.15.1
  - @prisma-idb/family-idb@0.15.1

## 0.10.0

### Minor Changes

- [#369](https://github.com/prisma-idb/prisma-idb/pull/369) [`559d040`](https://github.com/prisma-idb/prisma-idb/commit/559d04048d520c008dde8c6cc665a1381ef19d71) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Expose runtime enum accessors through `db.enums` on sync clients, sharing the accessors with `db.rawClient.enums`.

- [#366](https://github.com/prisma-idb/prisma-idb/pull/366) [`03fc5ca`](https://github.com/prisma-idb/prisma-idb/commit/03fc5ca43a7099f478ad7759fa0259318307018d) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Add an `error` event carrying the thrown `Error` when a sync cycle fails. Preserve Error subclasses, stacks, and causes; wrap other thrown values in an Error with the original value as its cause, using a fallback message if string conversion fails. Isolate listener exceptions so all subscribers are notified and sync failures keep their original rejection.

  Failed `forceSync()` calls now set status to `"error"` and emit the event while still rejecting with the original thrown value. Scheduled retries keep their existing backoff. Status values and `statuschange` payloads remain lowercase strings, so this introduces no breaking API change; the legacy generated worker's uppercase status object remains a separate API.

### Patch Changes

- Updated dependencies [[`559d040`](https://github.com/prisma-idb/prisma-idb/commit/559d04048d520c008dde8c6cc665a1381ef19d71)]:
  - @prisma-idb/client-idb@0.15.0
  - @prisma-idb/target-idb@0.15.0
  - @prisma-idb/driver-idb@0.15.0
  - @prisma-idb/adapter-idb@0.15.0
  - @prisma-idb/runtime-idb@0.15.0
  - @prisma-idb/family-idb@0.15.0

## 0.9.0

### Minor Changes

- [#364](https://github.com/prisma-idb/prisma-idb/pull/364) [`f60e74d`](https://github.com/prisma-idb/prisma-idb/commit/f60e74daa5b0dd08b7a84b2d3a3c38fa6fe2e04a) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Add fetch push and pull handlers that send the contract storage hash and throw ContractMismatchError on HTTP 409.

### Patch Changes

- Updated dependencies [[`2cb74ee`](https://github.com/prisma-idb/prisma-idb/commit/2cb74eeb8a4dc247f54f8840e4be68407fb02d8f)]:
  - @prisma-idb/client-idb@0.14.1
  - @prisma-idb/target-idb@0.14.1
  - @prisma-idb/driver-idb@0.14.1
  - @prisma-idb/adapter-idb@0.14.1
  - @prisma-idb/runtime-idb@0.14.1
  - @prisma-idb/family-idb@0.14.1

## 0.8.1

### Patch Changes

- Updated dependencies [[`8e55655`](https://github.com/prisma-idb/prisma-idb/commit/8e55655354a504f8b1458c09f909317fc41281f1), [`0154b39`](https://github.com/prisma-idb/prisma-idb/commit/0154b39c3e4f8795f5d96f9fd17d99b66e1586a4), [`38db64a`](https://github.com/prisma-idb/prisma-idb/commit/38db64a4e0b004237e7672cb1f554669b74a1e92), [`3a15a46`](https://github.com/prisma-idb/prisma-idb/commit/3a15a466cb061de91222b510c57ec1893164368b), [`8940fdf`](https://github.com/prisma-idb/prisma-idb/commit/8940fdfff30365f56de0e1415557a75950dba065), [`f18d6f5`](https://github.com/prisma-idb/prisma-idb/commit/f18d6f55b5d970bad89682fe3fc7292cf07f76ef), [`017de3f`](https://github.com/prisma-idb/prisma-idb/commit/017de3f426b5b5c2f66765256b98d8ea36b5c594), [`fb889c7`](https://github.com/prisma-idb/prisma-idb/commit/fb889c72e65a0b657019de41161fddb3c27e650f), [`1c72afe`](https://github.com/prisma-idb/prisma-idb/commit/1c72afe900a07a13fecdc0e0e8b8f0f0f077f825), [`a92b2f7`](https://github.com/prisma-idb/prisma-idb/commit/a92b2f709e3823efb88dd7e1b65bfbf36ad48fb1), [`1bebea5`](https://github.com/prisma-idb/prisma-idb/commit/1bebea51f01e9f8b3e56c0773d03764c4bb12806), [`1bebea5`](https://github.com/prisma-idb/prisma-idb/commit/1bebea51f01e9f8b3e56c0773d03764c4bb12806), [`1bebea5`](https://github.com/prisma-idb/prisma-idb/commit/1bebea51f01e9f8b3e56c0773d03764c4bb12806), [`1bebea5`](https://github.com/prisma-idb/prisma-idb/commit/1bebea51f01e9f8b3e56c0773d03764c4bb12806), [`92d62c5`](https://github.com/prisma-idb/prisma-idb/commit/92d62c5c869303423185fd1a94a10fbbb33399d0), [`b92a313`](https://github.com/prisma-idb/prisma-idb/commit/b92a3134c7243b1bcbb58756fe8b657e529f899e)]:
  - @prisma-idb/family-idb@0.14.0
  - @prisma-idb/adapter-idb@0.14.0
  - @prisma-idb/client-idb@0.14.0
  - @prisma-idb/target-idb@0.14.0
  - @prisma-idb/runtime-idb@0.14.0
  - @prisma-idb/driver-idb@0.14.0

## 0.8.0

### Minor Changes

- [#313](https://github.com/prisma-idb/prisma-idb/pull/313) [`0a419f0`](https://github.com/prisma-idb/prisma-idb/commit/0a419f0fd7d2e0508bd6666fb5ff118d3fc849df) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Push a queued create with `null` for any nullable field it lacks, so a payload queued before the field existed passes the server's strict validation. Export `readForPush`.

- [#313](https://github.com/prisma-idb/prisma-idb/pull/313) [`4840683`](https://github.com/prisma-idb/prisma-idb/commit/484068399b27c5b2c3404ef1fbd5fa56cd36459e) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Let the server refuse a client on an outdated contract without losing data. `pushHandler` and `pullHandler` get a third argument, `context.storageHash`, to send with the request. Throw the new `ContractMismatchError` from a handler on HTTP 409: the worker keeps the pull cursor and unsent edits, emits `contractmismatch`, and retries with backoff.

- [#297](https://github.com/prisma-idb/prisma-idb/pull/297) [`7967a1c`](https://github.com/prisma-idb/prisma-idb/commit/7967a1c6dd487caddc9b34e5486e5b1070353baf) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Make the pull cursor reliable, keep retryable pushes retryable, and reconcile rejected pushes with the server.

  - A pull applies its rows in order and halts at the first row it cannot apply (a failed write or a pending local change). The cursor stops before that row, and the next pull restarts there. A replayed page of already applied rows now moves the cursor. `ApplyPullResult` and `pullcompleted` gain `halted`.
  - The worker pushes every batch, then pulls only if no retryable outbox event remains. A retryable push failure no longer expires after 10 tries. Each event waits `backoffBaseMs`, doubled per failure up to `backoffMaxMs`, and later events never overtake it. `pushcompleted` gains `stalled` (set once the oldest event has failed 10 times), `pullBlocked` and `unreconciled`.
  - When the server rejects an event for good, the worker replaces the local row with the `record` in the push result (`null` deletes it) in the same transaction as the failure. `pushResultSchema` and `PushResult` gain an optional `record`. Needs `@prisma-idb/sync-server-sql` with the matching change to receive it.
  - Push results affect only events in the submitted batch. Unexpected result IDs leave queued edits and pending flags unchanged.

- [#313](https://github.com/prisma-idb/prisma-idb/pull/313) [`65e24b1`](https://github.com/prisma-idb/prisma-idb/commit/65e24b1d592abf53a3392eac90d07a049d387e08) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Mark rejected outbox events with `migrationError` when a migration cannot convert their payload. Preserve the payload and server rejection reason for recovery. Plan the nullable `migrationError` and `versionMetaId` fields as an empty storage-hash migration; old rows read missing nullable fields as `null` without a backfill. Declare `migrationError` as required and nullable, and derive missing nullable outbox fields from the emitted contract when reading pending events.

- [#305](https://github.com/prisma-idb/prisma-idb/pull/305) [`7b625b0`](https://github.com/prisma-idb/prisma-idb/commit/7b625b047e7fc2ea9bb559422be1bb098d15af4c) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Rewrite unsynced outbox payloads when a migration transforms a model's records. Unsent `create` and `update` events keep working after a rename, retype or backfill, and events the server rejected stay in the current shape so an app can still resurrect them. Synced and other-model events stay unchanged. A failing transform on a pending event rolls back the store and the outbox together. A rejected event that cannot be converted is kept as written.

- [#313](https://github.com/prisma-idb/prisma-idb/pull/313) [`ee9fece`](https://github.com/prisma-idb/prisma-idb/commit/ee9feceab01cc4631218e833094dbadd54b997bf) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Breaking change: rehash the sync contract to include stored field shapes. Bundle a no-op migration from the previous hash so existing outbox and sync metadata remain intact.

- [#310](https://github.com/prisma-idb/prisma-idb/pull/310) [`c320d17`](https://github.com/prisma-idb/prisma-idb/commit/c320d17c13d760544087195391f551b526f6c7cf) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Add `transaction(rootKeys, async (tx) => ...)` to the sync client. It groups several ORM calls in one IndexedDB transaction and records an outbox event for each tracked write in that same transaction. `outboxwrite` listeners run once after the commit, and never after a rollback. `withTransaction()` stays raw and records no outbox events.

### Patch Changes

- [#346](https://github.com/prisma-idb/prisma-idb/pull/346) [`ca732f8`](https://github.com/prisma-idb/prisma-idb/commit/ca732f85663115176b2173665b58d0ff5499e663) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Build on Prisma 8 `8.0.0-rc.18` and re-emit the bundled contract.

- [#343](https://github.com/prisma-idb/prisma-idb/pull/343) [`9147392`](https://github.com/prisma-idb/prisma-idb/commit/91473928c7b9797a5496c495582071da020a6ca2) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Resolve Decimal key aliases before pending-change and staleness checks, pull writes and deletes, and rejected-write reconciliation. Preserve local key spellings and metadata references without changing storage definitions or wire shapes. Enforce numeric unique constraints on applied records and report ambiguous legacy aliases. Reuse a transaction-scoped metadata snapshot for tracked Decimal writes, including bulk operations and delete/recreate sequences.

- [#324](https://github.com/prisma-idb/prisma-idb/pull/324) [`7b236da`](https://github.com/prisma-idb/prisma-idb/commit/7b236da0361a22f2a2a8caa243d0a6f59e3d0686) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Accept promise-like transaction callback results, including ORM queries returned directly without an async wrapper. Preserve the inferred result type.

- [#308](https://github.com/prisma-idb/prisma-idb/pull/308) [`d2e86ab`](https://github.com/prisma-idb/prisma-idb/commit/d2e86abe2cf48e49cdf67eafc936698b893dd78d) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Automatically retain the newest 100 acknowledged outbox events by creation time in the sync worker. Keep all unsent and failed events and version metadata. Direct calls to low-level outbox helpers do not prune history.

- Updated dependencies [[`ac13083`](https://github.com/prisma-idb/prisma-idb/commit/ac13083d3b9fe0493d6212d0a16626f8263aa77f), [`5d109cb`](https://github.com/prisma-idb/prisma-idb/commit/5d109cb0411f600362210960bd77e4fd441e4060), [`21821d3`](https://github.com/prisma-idb/prisma-idb/commit/21821d3b7209f811c836617214be78ad508ee251), [`0a419f0`](https://github.com/prisma-idb/prisma-idb/commit/0a419f0fd7d2e0508bd6666fb5ff118d3fc849df), [`1c9d3e7`](https://github.com/prisma-idb/prisma-idb/commit/1c9d3e7e8cf11ceda15af6ea80e520d8edaa616b), [`b4d0417`](https://github.com/prisma-idb/prisma-idb/commit/b4d041790d95dcdb6050638923d7f7bff4866706), [`627c2d4`](https://github.com/prisma-idb/prisma-idb/commit/627c2d4c8d8238d8c12cb89a0fc46b435f1b722c), [`ac13083`](https://github.com/prisma-idb/prisma-idb/commit/ac13083d3b9fe0493d6212d0a16626f8263aa77f), [`37205e1`](https://github.com/prisma-idb/prisma-idb/commit/37205e1111b6f5ddc144c84ac38e02054bc8b29f), [`7b236da`](https://github.com/prisma-idb/prisma-idb/commit/7b236da0361a22f2a2a8caa243d0a6f59e3d0686), [`e4c317d`](https://github.com/prisma-idb/prisma-idb/commit/e4c317dfe5523909c721eeaa64d0c2254f13e084), [`c320d17`](https://github.com/prisma-idb/prisma-idb/commit/c320d17c13d760544087195391f551b526f6c7cf), [`a7943d1`](https://github.com/prisma-idb/prisma-idb/commit/a7943d138f622b60e64e63729d71036f52bdf348), [`f247400`](https://github.com/prisma-idb/prisma-idb/commit/f247400abb670d8c4b41866ed51f20dc5d8d3c12), [`e9c8575`](https://github.com/prisma-idb/prisma-idb/commit/e9c8575f2e7692121d5acc2d4abe6b9f73719ab6), [`629e68b`](https://github.com/prisma-idb/prisma-idb/commit/629e68b495986ef37454d6f18946a586e8f7c67d), [`a26747e`](https://github.com/prisma-idb/prisma-idb/commit/a26747e5f037a1ef8709a0a8b8cec3bd3f870a6a), [`3892764`](https://github.com/prisma-idb/prisma-idb/commit/38927642b78dcc278276ec9ba42887fbfe233ca3), [`82bc760`](https://github.com/prisma-idb/prisma-idb/commit/82bc760e592f4ad58cbd7eb6592bee1c4d4a276d), [`75f8591`](https://github.com/prisma-idb/prisma-idb/commit/75f859119c1fefe9e1054e1e03f152d140d4ca5a), [`a27967d`](https://github.com/prisma-idb/prisma-idb/commit/a27967d50b37983ea73b7cdf407a35e5975c8eb8), [`f549768`](https://github.com/prisma-idb/prisma-idb/commit/f54976899370799e30fd9447d5cb5e9c4b6747c0), [`ee9fece`](https://github.com/prisma-idb/prisma-idb/commit/ee9feceab01cc4631218e833094dbadd54b997bf), [`e4c317d`](https://github.com/prisma-idb/prisma-idb/commit/e4c317dfe5523909c721eeaa64d0c2254f13e084), [`8b9c47f`](https://github.com/prisma-idb/prisma-idb/commit/8b9c47f721b197fd332bcb0eb07487864507ce0f), [`ca732f8`](https://github.com/prisma-idb/prisma-idb/commit/ca732f85663115176b2173665b58d0ff5499e663), [`ca732f8`](https://github.com/prisma-idb/prisma-idb/commit/ca732f85663115176b2173665b58d0ff5499e663), [`ca732f8`](https://github.com/prisma-idb/prisma-idb/commit/ca732f85663115176b2173665b58d0ff5499e663), [`ca732f8`](https://github.com/prisma-idb/prisma-idb/commit/ca732f85663115176b2173665b58d0ff5499e663), [`ca732f8`](https://github.com/prisma-idb/prisma-idb/commit/ca732f85663115176b2173665b58d0ff5499e663), [`ca732f8`](https://github.com/prisma-idb/prisma-idb/commit/ca732f85663115176b2173665b58d0ff5499e663), [`5d109cb`](https://github.com/prisma-idb/prisma-idb/commit/5d109cb0411f600362210960bd77e4fd441e4060), [`0a419f0`](https://github.com/prisma-idb/prisma-idb/commit/0a419f0fd7d2e0508bd6666fb5ff118d3fc849df), [`4840683`](https://github.com/prisma-idb/prisma-idb/commit/484068399b27c5b2c3404ef1fbd5fa56cd36459e), [`ac13083`](https://github.com/prisma-idb/prisma-idb/commit/ac13083d3b9fe0493d6212d0a16626f8263aa77f), [`15f6f9a`](https://github.com/prisma-idb/prisma-idb/commit/15f6f9a365d3b7c59c26556f5a42a27d28037901), [`629e68b`](https://github.com/prisma-idb/prisma-idb/commit/629e68b495986ef37454d6f18946a586e8f7c67d), [`a26747e`](https://github.com/prisma-idb/prisma-idb/commit/a26747e5f037a1ef8709a0a8b8cec3bd3f870a6a), [`a27967d`](https://github.com/prisma-idb/prisma-idb/commit/a27967d50b37983ea73b7cdf407a35e5975c8eb8), [`f549768`](https://github.com/prisma-idb/prisma-idb/commit/f54976899370799e30fd9447d5cb5e9c4b6747c0), [`d3c16a2`](https://github.com/prisma-idb/prisma-idb/commit/d3c16a2cd8fc72c4c73a6f88032152e24c7cb5b0), [`ee9fece`](https://github.com/prisma-idb/prisma-idb/commit/ee9feceab01cc4631218e833094dbadd54b997bf), [`9c91ff5`](https://github.com/prisma-idb/prisma-idb/commit/9c91ff5d1baa1bf43541d66e0c649d712c0f93fa), [`d46f768`](https://github.com/prisma-idb/prisma-idb/commit/d46f76881756c69e6ffa835d64ed903c4b59f4cb), [`8dafeac`](https://github.com/prisma-idb/prisma-idb/commit/8dafeacf1e7d3a70d97ab4e167d9b2a0837b414f), [`3892764`](https://github.com/prisma-idb/prisma-idb/commit/38927642b78dcc278276ec9ba42887fbfe233ca3)]:
  - @prisma-idb/adapter-idb@0.13.0
  - @prisma-idb/client-idb@0.13.0
  - @prisma-idb/driver-idb@0.13.0
  - @prisma-idb/family-idb@0.13.0
  - @prisma-idb/runtime-idb@0.13.0
  - @prisma-idb/target-idb@0.13.0

## 0.7.5

### Patch Changes

- Updated dependencies [[`a5aa59a`](https://github.com/prisma-idb/prisma-idb/commit/a5aa59a834b43827ce940431481b2db7a49ac99c), [`7d7ba73`](https://github.com/prisma-idb/prisma-idb/commit/7d7ba73cfb0ea8c4d8ef518928febba40a2b9155), [`036ce01`](https://github.com/prisma-idb/prisma-idb/commit/036ce01208cc41851bd420023556756f86fc5da4), [`ef3cfac`](https://github.com/prisma-idb/prisma-idb/commit/ef3cfac839a45353b5df68d4569b0c2effe45f2a), [`7bf9398`](https://github.com/prisma-idb/prisma-idb/commit/7bf9398f141a0f14f5f9146aff69c50250eff850), [`7bf9398`](https://github.com/prisma-idb/prisma-idb/commit/7bf9398f141a0f14f5f9146aff69c50250eff850)]:
  - @prisma-idb/client-idb@0.12.0
  - @prisma-idb/driver-idb@0.12.0
  - @prisma-idb/adapter-idb@0.12.0
  - @prisma-idb/runtime-idb@0.12.0
  - @prisma-idb/target-idb@0.12.0
  - @prisma-idb/family-idb@0.12.0

## 0.7.4

### Patch Changes

- [#281](https://github.com/prisma-idb/prisma-idb/pull/281) [`79e3121`](https://github.com/prisma-idb/prisma-idb/commit/79e3121ed740224b9e1a5b2d721654e83cfa966c) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Follow the `driver-idb` rename of the `index-get` plan to `get-all`.

- Updated dependencies [[`c184161`](https://github.com/prisma-idb/prisma-idb/commit/c1841610c7a6c98cd1d3eec565f54bbc9a414d26), [`e4344ea`](https://github.com/prisma-idb/prisma-idb/commit/e4344ea2092b86e3dd4e0f0f1214575fbda5eee3), [`a3f0591`](https://github.com/prisma-idb/prisma-idb/commit/a3f05913180cfd7f54555d1d369192e0135d34e1), [`79e3121`](https://github.com/prisma-idb/prisma-idb/commit/79e3121ed740224b9e1a5b2d721654e83cfa966c)]:
  - @prisma-idb/client-idb@0.11.0
  - @prisma-idb/driver-idb@0.11.0
  - @prisma-idb/adapter-idb@0.11.0
  - @prisma-idb/runtime-idb@0.11.0
  - @prisma-idb/target-idb@0.11.0
  - @prisma-idb/family-idb@0.11.0

## 0.7.3

### Patch Changes

- [#273](https://github.com/prisma-idb/prisma-idb/pull/273) [`9edee99`](https://github.com/prisma-idb/prisma-idb/commit/9edee9972fe801922f406e4acc93a81454e1a0b1) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Clarify tracked-model selection, key requirements and outbox notification timing in the README.

- [#277](https://github.com/prisma-idb/prisma-idb/pull/277) [`003b273`](https://github.com/prisma-idb/prisma-idb/commit/003b273e820c9c1e035f48b03e1f43ffd1a64934) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Throw an error for hand-built `update`, `updateAll` and `deleteAll` plans on a synced model. These plans were saved locally but never synced. The ORM's own methods are unaffected.

- [#277](https://github.com/prisma-idb/prisma-idb/pull/277) [`36e524d`](https://github.com/prisma-idb/prisma-idb/commit/36e524d41c0f4dbdda5a1e280e5c071dfe0a66f6) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Import shared referential-action helpers from the client's internal subpath. Pull deletes keep the same cascade behavior.

- Updated dependencies [[`f062370`](https://github.com/prisma-idb/prisma-idb/commit/f062370dbc0a87a54f1c80e2b2a6e7b5b1472a51), [`a4fd04b`](https://github.com/prisma-idb/prisma-idb/commit/a4fd04b06cae21eee2ad2d2d02dcb98793725839), [`9a7139a`](https://github.com/prisma-idb/prisma-idb/commit/9a7139a1764b414ebbee44f230fb7e6e7b94ab16), [`3dcdef1`](https://github.com/prisma-idb/prisma-idb/commit/3dcdef142b02d5e246542b2cae2c7db04fefa0cb), [`08ee7c5`](https://github.com/prisma-idb/prisma-idb/commit/08ee7c5bf75eaeb2f40fac8ee83fd4187d473d3e), [`3dcdef1`](https://github.com/prisma-idb/prisma-idb/commit/3dcdef142b02d5e246542b2cae2c7db04fefa0cb)]:
  - @prisma-idb/family-idb@0.10.0
  - @prisma-idb/adapter-idb@0.10.0
  - @prisma-idb/client-idb@0.10.0
  - @prisma-idb/driver-idb@0.10.0
  - @prisma-idb/runtime-idb@0.10.0
  - @prisma-idb/target-idb@0.10.0

## 0.7.2

### Patch Changes

- [#259](https://github.com/prisma-idb/prisma-idb/pull/259) [`df2dc4b`](https://github.com/prisma-idb/prisma-idb/commit/df2dc4b8c41a97fce327d019a6d124781cdea2d4) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Internal cleanup with no behavior change: the outbox and version-meta store access goes through one raw-store module, the sync worker and client share one event emitter, and the executor builds outbox and version-meta writes in one place.

- Updated dependencies [[`8775088`](https://github.com/prisma-idb/prisma-idb/commit/877508838881c9f0e77222458628475d7ffd7a57), [`9ae224d`](https://github.com/prisma-idb/prisma-idb/commit/9ae224d3a576a273bbcccb4ba5bc13d922e8c91d), [`85ce498`](https://github.com/prisma-idb/prisma-idb/commit/85ce498e3be3261f3aec0d2294a94923bb823c15), [`8775088`](https://github.com/prisma-idb/prisma-idb/commit/877508838881c9f0e77222458628475d7ffd7a57), [`27fdc4f`](https://github.com/prisma-idb/prisma-idb/commit/27fdc4fd8a206326d7011b8ece8a04e2de7c8375), [`dc718d0`](https://github.com/prisma-idb/prisma-idb/commit/dc718d016a9659e8026950d04f6df1b513741521)]:
  - @prisma-idb/adapter-idb@0.9.1
  - @prisma-idb/driver-idb@0.9.1
  - @prisma-idb/client-idb@0.9.1
  - @prisma-idb/runtime-idb@0.9.1
  - @prisma-idb/target-idb@0.9.1
  - @prisma-idb/family-idb@0.9.1

## 0.7.1

### Patch Changes

- [#249](https://github.com/prisma-idb/prisma-idb/pull/249) [`7a61070`](https://github.com/prisma-idb/prisma-idb/commit/7a61070ff8b2cbc6d3135c34b8f28fe9e6d15516) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Internal cleanup of the pull path with no behavior change: `applyPull` decodes and validates a log in one place, the pull cursor lives in its own module, and the version-meta id is defined once.

## 0.7.0

### Minor Changes

- [#247](https://github.com/prisma-idb/prisma-idb/pull/247) [`e8146ff`](https://github.com/prisma-idb/prisma-idb/commit/e8146fffb0d5bbc543640ee5e5d25ad05a05e04f) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Validate synced records and keys using cached arktype validators derived from the contract. Extra fields and invalid enum values are rejected without mutating input.

  Push checks now return a `validation-failure` check with `RECORD_VALIDATION_FAILURE` or `KEYPATH_VALIDATION_FAILURE` before ownership work. SQL pushes validate create records and partial update patches, returning non-retryable failures before opening a transaction. Consumers of `validatePush` must handle the new check kind. The exported low-level `validatePush` function now requires the client contract as its third argument; the bound `SyncServer.validatePush` signature is unchanged.

  Pulls validate decoded records and keys before writing, report corrupt rows through `validationFailed` in both `ApplyPullResult` and `pullcompleted`, and advance the cursor past corrupt rows while valid rows in the same batch still apply.

  SQL push validation retains wire-form keys for ownership checks and changelog JSON, while ORM lookups use native keys. BigInt root and scoped keys round-trip through push and pull without getting stuck in the outbox.

  Required JSON scalars accept JSON `null` independently of database nullability, while missing values and `undefined` remain invalid. Pull cursor documentation now explains that advancing past a later applied or corrupt row can also pass an earlier transaction failure; cursor behavior is unchanged.

  SQL pushes encode required Postgres JSON nulls at the ORM write boundary so create and update succeed instead of becoming stuck retryable events.

  SQL validation covers legacy Date/time codecs and native text arrays. Unsupported contract validators fail at server construction instead of rejecting pushes at runtime.

  Push record validation and construction preflight use only client-visible fields. Required server-only fields must be supplied by the server before insertion; key validation and ownership checks retain the full server contract.

  Malformed SQL pull keys now carry an explicit `validationError: "KEYPATH_VALIDATION_FAILURE"` marker without a record. Updated clients consume it as a validation failure without deleting local rows, including delete logs. Ordinary null records still delete revoked ownership. Deploy marker-aware clients before servers emitting the new variant. The client and SQL adapter pull types derive from the shared wire schema.

### Patch Changes

- Updated dependencies [[`e8146ff`](https://github.com/prisma-idb/prisma-idb/commit/e8146fffb0d5bbc543640ee5e5d25ad05a05e04f)]:
  - @prisma-idb/target-idb@0.9.0
  - @prisma-idb/adapter-idb@0.9.0
  - @prisma-idb/client-idb@0.9.0
  - @prisma-idb/family-idb@0.9.0
  - @prisma-idb/runtime-idb@0.9.0
  - @prisma-idb/driver-idb@0.9.0

## 0.6.0

### Minor Changes

- [#239](https://github.com/prisma-idb/prisma-idb/pull/239) [`6ab9c63`](https://github.com/prisma-idb/prisma-idb/commit/6ab9c63486a660ea2761ed0498aa58d96c90945d) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Fix pull cursor ordering and let the cursor survive a reload.

  - Both the pull cursor and the per-record staleness guard compare UUID v7 changelog ids as plain strings. String order is time order, and ordering is covered by tests with real v7-shaped ids.
  - `createSyncWorker` accepts `getCursor` and `setCursor` to persist the pull cursor. `getCursor` runs once before the first pull; `setCursor` runs after a pull advances the cursor.

## 0.5.0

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

- Updated dependencies [[`f89746c`](https://github.com/prisma-idb/prisma-idb/commit/f89746cfdeb2f4055bdc389efd64941f85d0886b), [`1f885dd`](https://github.com/prisma-idb/prisma-idb/commit/1f885dd0c24fa3fb42d23cc1539997915f264288)]:
  - @prisma-idb/target-idb@0.8.0
  - @prisma-idb/driver-idb@0.8.0
  - @prisma-idb/adapter-idb@0.8.0
  - @prisma-idb/runtime-idb@0.8.0
  - @prisma-idb/client-idb@0.8.0
  - @prisma-idb/family-idb@0.8.0

## 0.4.0

### Minor Changes

- [#231](https://github.com/prisma-idb/prisma-idb/pull/231) [`9c30fa9`](https://github.com/prisma-idb/prisma-idb/commit/9c30fa9f696b4d4cc6abf16b88ebcd6e57606994) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `add` and `put` now return the generated key for `autoIncrement` stores. IndexedDB writes the generated key only into its stored copy, so a `create()` that left out an `autoIncrement` key used to return the row without it.

  `createSyncIdbClient` now throws if a synced model's store uses `@default(autoincrement())`. Each device generates its own sequence, so records created offline on two devices get the same key and collide on the server. Use `@default(uuid())` or `@default(cuid())` for synced models, or leave the model out of `trackedModels`.

### Patch Changes

- [#231](https://github.com/prisma-idb/prisma-idb/pull/231) [`78131cf`](https://github.com/prisma-idb/prisma-idb/commit/78131cffdb4bbb02ec91bf6a0a57bb72d193f4a2) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Adds key-only reads. A new `IdbKeysPlan` (`getKey(range)` for a single key, `getAllKeys(range, take)` otherwise) returns `{ key }` rows without deserializing records, with a new `KEYS_FAILED` error code. `client-idb` uses it for lookups that only ask "does a row with this primary key exist": foreign-key validation on create/update, the `setDefault` default-exists check, and `restrict` on shared-primary-key 1:1 relations. Lookups that need row values (cascades, `setNull`, upsert, non-primary-key targets, compound parent keys) are unchanged.

  Fixes a bug on the same path: a valid foreign key pointing at a `DateTime`-keyed parent was rejected with a false "FK violation", because two equal `Date` objects never compare `===`. Key-only lookups compare by IndexedDB key equality, so these now pass. The paths that later join on such a foreign key compare the same way now: referential actions (`cascade`, `restrict`, `setNull`, `setDefault`, `onUpdate` change detection) and `include()`. Without that, the child would have been silently orphaned when its parent was deleted, and never loaded by `include()`.

  `driver-idb` exports `IdbKeysPlan`; anything exhaustively switching over `IdbAtomicPlan` needs a `"keys"` case. `sync-extension-idb` treats `keys` as an untracked read.

- [#231](https://github.com/prisma-idb/prisma-idb/pull/231) [`78131cf`](https://github.com/prisma-idb/prisma-idb/commit/78131cffdb4bbb02ec91bf6a0a57bb72d193f4a2) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - The ORM `.count()` terminal and count-only `aggregate()` now use IndexedDB's native `count()` (`store.count(range)` / `index.count(range)`) through a new `IdbCountPlan`, instead of materializing every matching row just to measure the array. Native count is used only when the result cardinality is fully determined by the store/index and key range: no in-memory filter, no OR-union (which could double-count), and no `multiEntry` or compound index. `skip`/`take` are applied arithmetically to the native total. Everything else keeps the previous materialized behavior, so results are unchanged. Failures surface as `IdbExecuteError` with the new `COUNT_FAILED` code.

  `driver-idb` exports `IdbCountPlan`; anything exhaustively switching over `IdbAtomicPlan` needs a `"count"` case. `sync-extension-idb` treats `count` as an untracked read.

- Updated dependencies [[`efcd242`](https://github.com/prisma-idb/prisma-idb/commit/efcd242c306b51fec92926c91cb5e38dc90488ef), [`7d0902c`](https://github.com/prisma-idb/prisma-idb/commit/7d0902ce756c7f0fcee0a073e4cb46261203860e), [`9c30fa9`](https://github.com/prisma-idb/prisma-idb/commit/9c30fa9f696b4d4cc6abf16b88ebcd6e57606994), [`f48d1f9`](https://github.com/prisma-idb/prisma-idb/commit/f48d1f9c4b34625232c8f933171ffc84f9779854), [`78131cf`](https://github.com/prisma-idb/prisma-idb/commit/78131cffdb4bbb02ec91bf6a0a57bb72d193f4a2), [`2f683ae`](https://github.com/prisma-idb/prisma-idb/commit/2f683ae8b1966be22dd26cd83f9821631eb90500), [`468fa2f`](https://github.com/prisma-idb/prisma-idb/commit/468fa2fc8a1eb36aaf5c3dd555b554da4e2ce6c0), [`2f683ae`](https://github.com/prisma-idb/prisma-idb/commit/2f683ae8b1966be22dd26cd83f9821631eb90500), [`78131cf`](https://github.com/prisma-idb/prisma-idb/commit/78131cffdb4bbb02ec91bf6a0a57bb72d193f4a2), [`dcf7f15`](https://github.com/prisma-idb/prisma-idb/commit/dcf7f159b011c6f6b1b02f3168129784c7fb1aef), [`78131cf`](https://github.com/prisma-idb/prisma-idb/commit/78131cffdb4bbb02ec91bf6a0a57bb72d193f4a2), [`d06e11e`](https://github.com/prisma-idb/prisma-idb/commit/d06e11eb8173d1ce3841a1430ec2c7f5c7b4fca0), [`4ae58cd`](https://github.com/prisma-idb/prisma-idb/commit/4ae58cd37a2dda9a20945bbeb48414de21ec864a), [`80fcda1`](https://github.com/prisma-idb/prisma-idb/commit/80fcda175bc4a54c2044a4a426f05210ae62dba9), [`78131cf`](https://github.com/prisma-idb/prisma-idb/commit/78131cffdb4bbb02ec91bf6a0a57bb72d193f4a2)]:
  - @prisma-idb/client-idb@0.7.0
  - @prisma-idb/family-idb@0.7.0
  - @prisma-idb/target-idb@0.7.0
  - @prisma-idb/driver-idb@0.7.0
  - @prisma-idb/adapter-idb@0.7.0
  - @prisma-idb/runtime-idb@0.7.0

## 0.3.2

### Patch Changes

- [#229](https://github.com/prisma-idb/prisma-idb/pull/229) [`a2d2d04`](https://github.com/prisma-idb/prisma-idb/commit/a2d2d0446ea91f34b68e6113be1f251beae87db1) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Publish the Prisma 8 packages under the `@prisma-idb` scope.

- Updated dependencies [[`88a3b5c`](https://github.com/prisma-idb/prisma-idb/commit/88a3b5cefb16e2940fd0b3a8d017aa41f117fbd1), [`a2d2d04`](https://github.com/prisma-idb/prisma-idb/commit/a2d2d0446ea91f34b68e6113be1f251beae87db1)]:
  - @prisma-idb/family-idb@0.6.1
  - @prisma-idb/adapter-idb@0.6.1
  - @prisma-idb/client-idb@0.6.1
  - @prisma-idb/driver-idb@0.6.1
  - @prisma-idb/runtime-idb@0.6.1
  - @prisma-idb/target-idb@0.6.1

## 0.3.1

### Patch Changes

- [#215](https://github.com/prisma-idb/prisma-idb/pull/215) [`a536222`](https://github.com/prisma-idb/prisma-idb/commit/a536222379c2d16ddd66c75ae0c0e4e948ea67a0) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Moves every package off the archived `@prisma-next/*`-scoped fork onto the packages it merged into upstream: `@prisma/orm-framework`, `@prisma/orm-postgres`, `@prisma/orm-toolchain`, and `@prisma/cli-engine`, all pinned to `8.0.0-rc.5`. This is a mechanical import-path rewrite with no behavior change on its own — the migration content-hash format (bare hex, no `sha256:` prefix) already shipped in an earlier release and is unaffected.

  Config files that consuming apps author now follow the upstream-unified `prisma.config.ts` / `prisma.config.postgres.ts` naming (replacing `prisma-next.config.ts`), matching the same `@prisma/cli-engine` envelope every other ORM family uses.

- Updated dependencies [[`a536222`](https://github.com/prisma-idb/prisma-idb/commit/a536222379c2d16ddd66c75ae0c0e4e948ea67a0), [`a536222`](https://github.com/prisma-idb/prisma-idb/commit/a536222379c2d16ddd66c75ae0c0e4e948ea67a0), [`a536222`](https://github.com/prisma-idb/prisma-idb/commit/a536222379c2d16ddd66c75ae0c0e4e948ea67a0), [`a536222`](https://github.com/prisma-idb/prisma-idb/commit/a536222379c2d16ddd66c75ae0c0e4e948ea67a0), [`a536222`](https://github.com/prisma-idb/prisma-idb/commit/a536222379c2d16ddd66c75ae0c0e4e948ea67a0), [`a536222`](https://github.com/prisma-idb/prisma-idb/commit/a536222379c2d16ddd66c75ae0c0e4e948ea67a0)]:
  - @prisma-next-idb/client-idb@0.6.0
  - @prisma-next-idb/family-idb@0.6.0
  - @prisma-next-idb/target-idb@0.6.0
  - @prisma-next-idb/driver-idb@0.6.0
  - @prisma-next-idb/adapter-idb@0.6.0
  - @prisma-next-idb/runtime-idb@0.6.0

## 0.3.0

### Minor Changes

- [#213](https://github.com/prisma-idb/prisma-idb/pull/213) [`dc9b4ec`](https://github.com/prisma-idb/prisma-idb/commit/dc9b4eceb33e3f94898a4eae28e3f9ba3886bc09) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Closes out the three ADR 009 referential-action follow-ups: recursive (multi-hop) `onDelete` cascade, `onUpdate` referential actions (`@relation(onUpdate: ...)`, defaulting to `cascade`), and `setDefault` support backed by a new `IdbModelStorage.fieldDefaults`/`ModelDef.fieldDefaults` map of literal `@default(...)` values. `update()`/`updateAll()`/`updateCount()`/`upsert()` now enforce `cascade`/`setNull`/`setDefault`/`restrict`/`noAction` the same way delete already did, including transitive multi-hop propagation with cycle-safe recursion.

  Also adds `defineContract` validation rejecting a relation and its reciprocal both declaring the same `onDelete`/`onUpdate` kind — only one side is ever read at runtime, so a conflicting pair on the TS-DSL authoring path is now a build-time error instead of a silently-ignored declaration.

  **Breaking:** `upsert()` now requires a transaction-capable executor (`IdbRuntime`, via `createIdbClient`/`createAutoMigratingIdbClient`) unconditionally, matching `update`/`updateAll`/`deleteAll` (which already required one unconditionally). `create`/`delete` remain conditional — they only require a transaction when the write actually touches nested relations, scalar FK fields, or enforceable child relations. `upsert()` previously kept a non-atomic fallback for a bare `IdbQueryExecutor` (no `.transaction()`) — that fallback couldn't run `onUpdate` referential-action enforcement, so it's been removed rather than special-cased around. The plan-level `IdbUpsertAst` type is also removed (it was only ever produced by that fallback).

### Patch Changes

- Updated dependencies [[`dc9b4ec`](https://github.com/prisma-idb/prisma-idb/commit/dc9b4eceb33e3f94898a4eae28e3f9ba3886bc09)]:
  - @prisma-next-idb/target-idb@0.5.0
  - @prisma-next-idb/family-idb@0.5.0
  - @prisma-next-idb/client-idb@0.5.0
  - @prisma-next-idb/adapter-idb@0.5.0
  - @prisma-next-idb/runtime-idb@0.5.0
  - @prisma-next-idb/driver-idb@0.5.0

## 0.2.1

### Patch Changes

- Updated dependencies [[`d54b62d`](https://github.com/prisma-idb/prisma-idb/commit/d54b62db76c7ff242511c0c010d5f983d9bceb25)]:
  - @prisma-next-idb/target-idb@0.4.0
  - @prisma-next-idb/family-idb@0.4.0
  - @prisma-next-idb/client-idb@0.4.0
  - @prisma-next-idb/adapter-idb@0.4.0
  - @prisma-next-idb/runtime-idb@0.4.0
  - @prisma-next-idb/driver-idb@0.4.0

## 0.2.0

### Minor Changes

- [#208](https://github.com/prisma-idb/prisma-idb/pull/208) [`88bcc88`](https://github.com/prisma-idb/prisma-idb/commit/88bcc8814bfc6b0bcbe1f6c2531382a23faba223) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Initial release. Browser-side outbox sync extension for the Prisma Next IDB family: wraps an IDB ORM client to atomically write outbox events alongside every mutation, then provides a `SyncWorker` that pushes those events to a server and pulls remote changes back, plus a managed IDB client for singleton/race-safe access and retryable outbox event handling with `localChangePending` tracking. `createManagedAutoSyncIdbClient` composes the managed wrapper with `createAutoMigratingSyncIdbClient` in one call, so `dbName` only needs to be written once.

  This package previously shipped with no test coverage. Its first suite (unit + real-browser multi-tab Playwright) surfaced and fixed three bugs that were live in the previous unreleased build: relation traversal always threw, the push query built an invalid boolean `IDBKeyRange`, and pull unconditionally skipped every log entry.

### Patch Changes

- Updated dependencies [[`f91e806`](https://github.com/prisma-idb/prisma-idb/commit/f91e8066fd06d18b3e8fba51ee95116222980a32), [`88bcc88`](https://github.com/prisma-idb/prisma-idb/commit/88bcc8814bfc6b0bcbe1f6c2531382a23faba223), [`f91e806`](https://github.com/prisma-idb/prisma-idb/commit/f91e8066fd06d18b3e8fba51ee95116222980a32)]:
  - @prisma-next-idb/client-idb@0.3.0
  - @prisma-next-idb/family-idb@0.3.0
  - @prisma-next-idb/target-idb@0.3.0
  - @prisma-next-idb/adapter-idb@0.3.0
  - @prisma-next-idb/runtime-idb@0.3.0
  - @prisma-next-idb/driver-idb@0.3.0
