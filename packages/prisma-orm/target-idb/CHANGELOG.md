# @prisma-idb/target-idb

## 0.18.1

### Patch Changes

- [#569](https://github.com/prisma-idb/prisma-idb/pull/569) [`c79ca0c`](https://github.com/prisma-idb/prisma-idb/commit/c79ca0c3fc9b0d5ec74ed8f0f23864eac7a23426) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `prisma-idb migration new --name <slug>` creates an empty migration for you to write by hand, for changes `migration plan` refuses.

  - The migration starts at the newest one on disk and ends at the emitted contract. The command fills in both hashes and saves the contract snapshot.
  - It doesn't update the generated contract-space module. `migration plan` and `migration contract-space` refuse to run until you add the operations and run `migration.ts`, so the app can't apply the empty migration. If it needs no operations, delete the comment that asks for them.
  - It prints the remaining steps, with paths quoted for POSIX shells.
  - It writes nothing if there are no migrations yet, or if the newest migration already ends at the emitted contract.
  - `migration plan` and `migration new` refuse to overwrite a migration created in the same minute with the same name. Pass a different `--name`.
  - With `--space`, `migration plan` now refuses a contract that returns to an earlier one. Before, it wrote a migration that broke the chain.
  - The empty `migration.ts` now has a comment that says where to add operations, also when `prisma migration new` creates it.

- [#568](https://github.com/prisma-idb/prisma-idb/pull/568) [`27adfa2`](https://github.com/prisma-idb/prisma-idb/commit/27adfa29a53f395aa6ecad23111cbaf63a6b94fd) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Hand-written migrations can now change a store's key path or auto-increment setting without losing its rows, with `rebuildObjectStoreOp`.

  - `rebuildObjectStoreOp("todos", { keyPath: "seq", autoIncrement: true, orderBy: "createdAt" })` copies every row into a store with the new key and keeps the indexes. Rows are numbered in `orderBy` order.
  - The upgrade aborts and keeps the old data if a row has no valid value for the new key or for `orderBy`, or if two rows have the same key.
  - `migration plan` still refuses a key change. Its error now names this operation and `prisma-idb migration new`, which creates the migration to write it in.
  - Don't use it on the store of a synced model. Edits waiting to be sent still use the old key.

## 0.18.0

### Minor Changes

- [#417](https://github.com/prisma-idb/prisma-idb/pull/417) [`142b1c8`](https://github.com/prisma-idb/prisma-idb/commit/142b1c898035f68bfe0b96cc41c7e630ef021f14) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `Float` fields and `Float` list elements accept `Infinity` and `-Infinity`. `NaN` stays invalid for stored records.

- [#401](https://github.com/prisma-idb/prisma-idb/pull/401) [`587cdff`](https://github.com/prisma-idb/prisma-idb/commit/587cdff582b6b4580d3bb1c072375266858e7185) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - PSL schemas take `@onCreate(fn())` and `@onUpdate(fn())`, as in upstream Prisma 8. The client runs the generator function when a record is created or updated. The functions are `now()` on `DateTime` fields, and `uuid()`, `uuid(7)`, `cuid(2)`, `ulid()`, `nanoid(size?)` and `ksuid()` on `String` fields. Generated values may now sit on optional fields; an explicit `null` still wins.

  Breaking: Prisma 8 removed some Prisma 6 forms, and `contract emit` now refuses them, naming what to write instead:

  - `@default(uuid())` and `@default(cuid())`: write `@onCreate(uuid())` and `@onCreate(cuid(2))` (`PSL_GENERATOR_IN_DEFAULT`).
  - `@updatedAt` and the `temporal.updatedAt()` type: write `DateTime @onCreate(now()) @onUpdate(now())`.

  TypeScript contracts write the same generators with upstream's `gen` helpers, from `@prisma-idb/family-idb/contract-ts`: `defaults: { id: { onCreate: gen.uuid(7) }, updatedAt: { onCreate: gen.now(), onUpdate: gen.now() } }`. Each call resolves through the same functions as PSL. Breaking: `uuidv4()`, `uuidv7()`, `cuid2()` and `updatedAt()` are removed; write `{ onCreate: gen.uuid() }`, `{ onCreate: gen.uuid(7) }`, `{ onCreate: gen.cuid(2) }` and `{ onCreate: gen.now(), onUpdate: gen.now() }`. `now()` and `autoincrement()` are unchanged.

  A primary key never changes, so any `@onUpdate(...)` on a key field is refused. The code `IDB_TEMPORAL_UPDATED_AT_ON_KEY_FIELD` is renamed `IDB_ON_UPDATE_ON_KEY_FIELD`.

  The rewritten schema or contract emits the same contract, so existing databases need no migration. A schema shared with a SQL sync server now means the same thing on both sides. `@default(now())` and `@default(autoincrement())` are unchanged.

- [#412](https://github.com/prisma-idb/prisma-idb/pull/412) [`7efb344`](https://github.com/prisma-idb/prisma-idb/commit/7efb3447687f8bf3cda95225ceb4073432929921) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `prisma-idb migration plan` now accepts upstream's `--rename`, `--backfill` and `--convert` statements.

  - `--rename Model.old:Model.new` moves a renamed field's values (planned as `renameFields`) instead of dropping the field and adding a new one. Repeat it for several renames.
  - `--backfill Model.field` and `--convert Model.field` leave a placeholder for you to fill when the model keeps its existing store. Omit `--backfill` for a new required field with a supported literal default, because that default fills existing records.
  - Planning refuses a statement that names a missing model or field, a primary-key field, a model that moves to another store, a repeated rename source or destination, or a namespace, enum value or value object.
  - New and changed indexes on a rewritten store are built after the rewrite, so a unique index checks the transformed values.

- [#410](https://github.com/prisma-idb/prisma-idb/pull/410) [`24ce30b`](https://github.com/prisma-idb/prisma-idb/commit/24ce30b17656090d1233f83ee749ea2837290e6f) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - List fields accept nonempty literal defaults, as upstream Prisma does: `tags String[] @default(["new", "unverified"])` in PSL, or `defaults: { tags: ["new", "unverified"] }` in a TypeScript model.

  - Each element must be a value a scalar default of the element type accepts: a String, Int, Float, Decimal or Boolean literal, or an enum member. A Float element must be finite, since the contract stores defaults as JSON. PSL reads an Int element from its digits as written, so `2147483647.00000001` is refused instead of rounded.
  - Each created row gets its own copy, and a migration that adds the field backfills existing rows with the default.
  - BigInt, DateTime, Bytes and Json lists still default only to `[]`.
  - `IDB_LIST_DEFAULT_UNSUPPORTED` now only reports a list field listed in `fieldDefaults`.
  - An invalid TypeScript default element, such as a `bigint` or a cyclic object, is reported as `IDB_INVALID_DEFAULT_VALUE` instead of throwing a `TypeError`.

  Creates and updates now apply the default of a field named like an inherited object member, such as `toString` or `constructor`. Before, the client read the inherited member and left the field unset.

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

- [#407](https://github.com/prisma-idb/prisma-idb/pull/407) [`c27c2e6`](https://github.com/prisma-idb/prisma-idb/commit/c27c2e6da96ecd3daeaff87ad8fc35c4e9ce872a) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Wire encoding of `Json` values refuses the values that `Json` writes refuse, and the runtime exports `encodeJsonRecord` and `encodeJsonFieldValue` next to `decodeJsonRecord`.

  - **Negative zero.** The wire encoder writes negative zero as zero, as JSON serialization does.
  - **Arrays.** The wire encoder handles dense JSON arrays and scalar lists with a custom or missing prototype.
  - **Own fields only.** The record codecs read only the fields a record holds itself. A sparse patch that omits a field named `toString` or `constructor` no longer picks one up from `Object.prototype`.
  - **Partial validation.** A supplied `undefined` is invalid even when the declared field is non-enumerable.
  - **Supplied nulls.** The record encoder writes a supplied null, non-enumerable included, as an own field, so a sparse patch keeps an explicit clear. Absent fields stay absent.

### Patch Changes

- [#520](https://github.com/prisma-idb/prisma-idb/pull/520) [`c20ef69`](https://github.com/prisma-idb/prisma-idb/commit/c20ef6934e570fc7f99cf28f9728b167f7dd4fc3) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Only the relation that holds the foreign key can declare referential actions, as in Prisma.

  - **TypeScript (breaking).** `onDelete` and `onUpdate` are allowed only on a `"N:1"` relation. The `RelationDef` type rejects them on `"1:N"` and `"1:1"`, and contract validation reports `IDB_RELATION_ACTION_NOT_ON_FOREIGN_KEY`. Move each action to the child's `"N:1"` relation, and add that relation if it is missing. For a one-to-one relation, declare the side that holds the foreign key as `"N:1"`.
  - **PSL back-relation lists (breaking).** `posts Post[] @relation(onDelete: Cascade)` fails with `IDB_RELATION_ACTION_NOT_ON_FOREIGN_KEY`, and `fields` or `references` on a list fails with `IDB_INVALID_RELATION`. Before, they were dropped without a warning.
  - **Removed diagnostic.** `IDB_CONFLICTING_RELATION_ACTIONS` is gone, because only one side can declare an action.
  - **Contract format (breaking).** Model storage lists every `"N:1"` relation and its actions in `storage.foreignKeys`, in declaration order. It replaces the `storage.relations` map, and `IdbForeignKeyStorage` replaces `IdbRelationStorage`. Re-emit contracts: the client ignores actions in a `contract.json` emitted by an older version and applies `Restrict`.

- [#452](https://github.com/prisma-idb/prisma-idb/pull/452) [`ea12f85`](https://github.com/prisma-idb/prisma-idb/commit/ea12f851c39ebbbc4b0ae6ea4ec35834a138cdda) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `coerce("int")` in a record transform now accepts only values that convert to a whole number in the `Int` range, from -2147483648 to 2147483647. Any other value aborts the upgrade. `null` and `undefined` still pass through unchanged. A string must be decimal text with an all-zero fraction, if any.

  Before, the transform stored values it should have refused:

  - `"1.5"` became `1.5`, which isn't a valid `Int`.
  - `""` became `0`, and `"0x10"` became `16`. These are valid `Int`s, but almost certainly not the intended values.

- [#423](https://github.com/prisma-idb/prisma-idb/pull/423) [`a704570`](https://github.com/prisma-idb/prisma-idb/commit/a7045700eddf6b4341b42dccbc60d0d622984c65) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Relation includes and `groupBy` now treat numerically equal `Decimal` spellings as one value, as foreign-key checks, filters and unique constraints already did. Before, a child with foreign key `"1.00"` passed the foreign-key check against parent `"1"` but its include returned `null`, and grouping `"1"`, `"1.0"` and `"1e0"` gave three groups. `@prisma-idb/target-idb/runtime` exports `decimalIdentityToken`, which gives each Decimal value one spelling for use as a key.

  `groupBy` compares Decimal lists element by element, preserving their order and length. The group key keeps the first matching row's stored spellings.

  Updating a referenced `Decimal` field to a numerically equal spelling, such as `"5"` to `"5.0"`, is no longer treated as a change to the key. Before, `onUpdate: Restrict` refused it when children existed and `onUpdate: Cascade` rewrote the children. Comparing very long Decimal text with long runs of zeros is also linear instead of quadratic.

- [#537](https://github.com/prisma-idb/prisma-idb/pull/537) [`fb4b41b`](https://github.com/prisma-idb/prisma-idb/commit/fb4b41b9a17c061da674ae35ebe7a4a1da6ed5ac) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - A delete-side `SetDefault` can take a unique value that another row removed by the same delete holds, as in Postgres.

  - **Freed values.** The holding row leaves its store early, after the rows that reference it, so the child's update doesn't fail with a `ConstraintError`. Removing a node from a linked list whose unique `prevId` resets to a default works. Decimal values match by number, so a row holding `"1.00"` frees the value `1`. `-0` and `0` also count as the same value.
  - **Known difference.** When a row still references the holding row, or a deleted row below it, through an action that hasn't run yet, the delete fails with an error that names the row whose references you need to change or delete first. Postgres accepts some of these deletes, for example when a `SetNull` action or a `Cascade` handles that reference.
  - **Rollback under `fake-indexeddb`.** When a write inside a transaction scope fails after an earlier write, `fake-indexeddb` no longer throws a second, unhandled `ConstraintError` while it undoes the transaction. Browsers roll back as before.

- [#499](https://github.com/prisma-idb/prisma-idb/pull/499) [`8002946`](https://github.com/prisma-idb/prisma-idb/commit/8002946a5c744528156003c0a8baa5c7fd7f7ec0) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - A client whose connection another upgrade closed now reconnects, and a migration's blocked timeout no longer rejects a running upgrade or lets a timed-out one apply later.

  - When another connection upgrades the database, the driver opens a new connection on its next query or transaction if the contract markers it last verified are unchanged. This covers two clients opened at once, where the second adds a sync space. Before, every later query failed with `IdbExecuteError: IDB store "..." not found`.
  - If a verified marker changed, the `app` marker appeared, or a marker can't be read, the query rejects with `contract markers changed or can't be read. Create a client with the current contract.` The driver stays rejected, so create the client again.
  - If the new connection fails to open for an ordinary IndexedDB reason, that query rejects and the next one tries again.
  - A closed driver stays closed.
  - If the driver sees its database deleted, while it is connected or while it reconnects, every later query rejects with `was deleted while the driver was disconnected`. The driver doesn't recreate an empty database. Before, a query after such a deletion failed with `IDB store "..." not found`.
  - A deletion the driver can't see isn't detected. If another client deletes and recreates the database while this driver has no open connection, and the contract markers match, the driver reconnects to the new database.
  - The 30-second blocked timeout stops once the upgrade starts. Before, a slow upgrade could still reject with "blocked" while it committed, so creating the auto-migrating client threw although the database had migrated. An upgrade whose blocked timeout already rejected no longer runs when it is unblocked later.

- [#433](https://github.com/prisma-idb/prisma-idb/pull/433) [`404a816`](https://github.com/prisma-idb/prisma-idb/commit/404a8168729072d1de68ffe5593b39634961549d) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - IndexedDB migrations reject non-finite numeric literals before emit or application, including hand-written transforms and values inside pipes. JSON would otherwise store the non-finite value as null.

- [#437](https://github.com/prisma-idb/prisma-idb/pull/437) [`66da188`](https://github.com/prisma-idb/prisma-idb/commit/66da18849081b7cb6ca5fb98b010d551eaf69d7a) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `Int` and `Decimal` literal defaults now keep the values every write accepts:

  - An `Int` literal default must be a whole number from -2147483648 to 2147483647, in PSL and TypeScript. PSL reads the digits as written, so `@default(1.0)` and `@default(2147483647.00000001)` are refused instead of rounding to a valid `Int`. Before, `@default(1.5)` or `@default(2147483648)` emitted a contract, and every create that relied on the default then failed its `Int` check.
  - A `Decimal` literal default keeps its digits and is stored as a decimal string, like every other Decimal value. Before, PSL read it as a JavaScript number, so `@default(1234567890123456789.123)` became `1234567890123456800`. PSL requires an unquoted number. TypeScript accepts a decimal string as a `Decimal` default, and a number is stored as its string form.
  - The migration planner no longer copies an invalid `Decimal` default from a hand-built contract into a backfill. It scaffolds a placeholder backfill for you to fill in instead. A `Decimal` default that isn't finite decimal text fails with `IDB_INVALID_DEFAULT_VALUE`.

- [#438](https://github.com/prisma-idb/prisma-idb/pull/438) [`ef8bf29`](https://github.com/prisma-idb/prisma-idb/commit/ef8bf29bfe1363ba83d6f4469967fc373a127c4b) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - IndexedDB writes and sync now reject non-JSON values in `Json` fields, including `Json[]` elements.

  - **Object properties.** Omit properties with `undefined` values. Use plain objects with enumerable string-keyed data properties.
  - **Arrays.** Supply a JSON value at every index. Remove extra properties, including `toJSON`.
  - **Other JavaScript types.** Convert values such as `Date`, `bigint`, and `Uint8Array` to your application's JSON representation before writing them.
  - **Depth and shared references.** Keep nesting within 1,000 arrays or objects. Shared references can add up to 1,000,000 units of repeated JSON data, counting values, object properties, and UTF-16 code units in strings and property names.
  - **Existing `Json[]` data.** If a stored list has invalid elements, replace the whole list with valid JSON values before calling `push()`, `addToSet()`, or `pull()`.
  - **Pending writes.** The ORM captures JSON input when it prepares the write. Later edits to your input object leave the captured value intact.

- [#487](https://github.com/prisma-idb/prisma-idb/pull/487) [`b4495c5`](https://github.com/prisma-idb/prisma-idb/commit/b4495c5285b83d8b116563c72246d9d05e3e513b) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `createAutoMigratingIdbClient` now finishes migrating when a tab with an older build upgrades the database at the same moment, for example during a deploy. Before, the client could open with the older build's schema, and queries on new stores or indexes failed.

  The client reads all migration markers in one transaction. After each upgrade, it reads them again and applies whatever is still pending. If other tabs keep upgrading the database, it stops with an error that asks you to close them.

- [#488](https://github.com/prisma-idb/prisma-idb/pull/488) [`05fb7d2`](https://github.com/prisma-idb/prisma-idb/commit/05fb7d2bf717c258fd847630ce2f002c0ea4a2d5) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `createAutoMigratingIdbClient` now refuses to open when the app and an extension, or two extensions, use the same store name. This includes an upgrade in which one space drops a store and another creates a store with the same name. Before, one space's migration could drop or rewrite the other's store. Extension migrations also can't change the `_prisma_next_marker` store, which holds every space's migration marker.

  The error names the store and both contract spaces. The client checks this each time it opens, against the extensions you pass and their pending migrations, before it creates or changes any store. It keeps no record of earlier owners, so it can't protect the stores of an extension you no longer pass.

- [#441](https://github.com/prisma-idb/prisma-idb/pull/441) [`5697d8c`](https://github.com/prisma-idb/prisma-idb/commit/5697d8cea94c49a2e782d3272c660c38e3e17b04) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `prisma-idb migration preflight` replays the chain through the browser's own upgrade, which also writes each migration's marker. The upgrade fails if the chain omits the `_prisma_next_marker` store or creates it with a key path other than `space`.

  Breaking: `prisma-idb migration preflight` now exits 2 with `IDB-CLI.PREFLIGHT_FAILED` and prints "No migration packages found" when the migrations directory has no packages. Before, it exited 0 with "Nothing to preflight". A CI job that runs preflight before the first `migration plan` must now plan the baseline first, or skip the step. The `prisma-orm-usage` and `prisma-orm-kanban-example` apps already have migration chains, so their scripts are unaffected.

  Generating the contract space reports the file name when `migration.json` or `ops.json` is missing, cannot be read, or contains invalid JSON syntax. It also reports `ops.json` when its top-level value is anything other than an array.

- [#485](https://github.com/prisma-idb/prisma-idb/pull/485) [`34d8322`](https://github.com/prisma-idb/prisma-idb/commit/34d83229dfa7b2a909a92b2e4d8066f2930d7edf) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Migration planning and `prisma-idb migration preflight` now handle store and index names that match `Object.prototype` members, such as `toString` or `constructor`. Before, both treated these names as always present:

  - Planning skipped creating or dropping such a store or index, or failed with a `TypeError`.
  - Preflight missed an extra store or index with such a name, and failed with a `TypeError` when one was missing.

  `__proto__` is still a reserved name, and authoring refuses it.

- [#362](https://github.com/prisma-idb/prisma-idb/pull/362) [`f50b91a`](https://github.com/prisma-idb/prisma-idb/commit/f50b91a5681688ba795951a6d2a412e0735b24a0) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Register the PSL `date` tag for `idb/date`. Like upstream's `mongo/date`, it reads an ISO 8601 instant with a UTC offset and stores it as `Date.prototype.toISOString()` writes it.

## 0.17.0

No changes in this release.

## 0.16.1

### Patch Changes

- [#389](https://github.com/prisma-idb/prisma-idb/pull/389) [`6e7ff35`](https://github.com/prisma-idb/prisma-idb/commit/6e7ff3584887e1056715ea9a40f47ad9cb84221d) Thanks [@jarrodldavis](https://github.com/jarrodldavis)! - Make `unique` optional in `IdbIndexDefinition` to match the canonicalised contract, which omits `unique: false`.

## 0.16.0

## 0.15.1

## 0.15.0

## 0.14.1

## 0.14.0

### Minor Changes

- [#356](https://github.com/prisma-idb/prisma-idb/pull/356) [`1bebea5`](https://github.com/prisma-idb/prisma-idb/commit/1bebea51f01e9f8b3e56c0773d03764c4bb12806) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Plan empty-list backfills, validate list elements, and share codec-aware list comparison. Preserve literal default values during contract emission.

## 0.13.0

### Minor Changes

- [#346](https://github.com/prisma-idb/prisma-idb/pull/346) [`ca732f8`](https://github.com/prisma-idb/prisma-idb/commit/ca732f85663115176b2173665b58d0ff5499e663) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Build on Prisma 8 `8.0.0-rc.18`. Execution defaults name `{ namespace, entry, field }`. Contract list fields store `many: { elementNullable }`, and record validation accepts `null` elements when the field allows them. The migration planner takes `origin` and `statements`, refuses every statement, and reports operations that lose data as `dataLoss`. The `migration plan` command does not prompt on `dataLoss`; it keeps its existing warning after writing the package. List-element nullability can widen without transforming existing records. `dropIndexOp` is now a `widening` operation because it removes no rows. The `/control` target declares `defaultNamespaceId`. `ValidationCodecLookup` keeps `targetTypesFor`, now a prisma-idb type rather than a `CodecLookup` member.

- [#313](https://github.com/prisma-idb/prisma-idb/pull/313) [`0a419f0`](https://github.com/prisma-idb/prisma-idb/commit/0a419f0fd7d2e0508bd6666fb5ff118d3fc849df) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Add `absentAsNull(contract, modelName)`. It reads a stored record as the contract describes it: a nullable field the record lacks is `null`. `validateRecord` stays strict.

- [#313](https://github.com/prisma-idb/prisma-idb/pull/313) [`4840683`](https://github.com/prisma-idb/prisma-idb/commit/484068399b27c5b2c3404ef1fbd5fa56cd36459e) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Use the emitted `storage.storageHash` for sync contract checks. The hash includes stores, indexes, and stored record shapes; no separate runtime hashing helper is needed.

- [#305](https://github.com/prisma-idb/prisma-idb/pull/305) [`a27967d`](https://github.com/prisma-idb/prisma-idb/commit/a27967d50b37983ea73b7cdf407a35e5975c8eb8) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Add declarative record transforms to migrations and export a pure transformer for full records and patches. Apply transforms in order inside the upgrade transaction and reject key changes.

- [#313](https://github.com/prisma-idb/prisma-idb/pull/313) [`ee9fece`](https://github.com/prisma-idb/prisma-idb/commit/ee9feceab01cc4631218e833094dbadd54b997bf) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Breaking change: generated IDB store definitions include record shapes in storage hashes. Export the record shape types for scalar codecs, enums, and nested value objects. DDL continues to use only store and index options. Generated baseline and added-store migrations preserve operations and migration hashes when re-emitted; marker-store scaffolds retain their factory identity.

- [#305](https://github.com/prisma-idb/prisma-idb/pull/305) [`8dafeac`](https://github.com/prisma-idb/prisma-idb/commit/8dafeacf1e7d3a70d97ab4e167d9b2a0837b414f) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Add an optional `onTransformRecords` callback to `openAndUpgrade`. It runs in the upgrade transaction after each store transform, so callers can rewrite related data atomically. Call `onDone(error)` to abort the upgrade with that error.

### Patch Changes

- [#343](https://github.com/prisma-idb/prisma-idb/pull/343) [`ac13083`](https://github.com/prisma-idb/prisma-idb/commit/ac13083d3b9fe0493d6212d0a16626f8263aa77f) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Add exact comparison of finite Decimal strings without number conversion. Reject malformed and non-finite Decimal text during record validation while preserving valid input strings.

- [#313](https://github.com/prisma-idb/prisma-idb/pull/313) [`15f6f9a`](https://github.com/prisma-idb/prisma-idb/commit/15f6f9a365d3b7c59c26556f5a42a27d28037901) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Document stored record shape as storage identity and planner-generated record transforms. Add a field-change guide covering nullable additions, backfills, placeholders, explicit renames, and sync reloads.

- [#313](https://github.com/prisma-idb/prisma-idb/pull/313) [`629e68b`](https://github.com/prisma-idb/prisma-idb/commit/629e68b495986ef37454d6f18946a586e8f7c67d) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Scaffold named placeholder slots for record backfills that the planner cannot infer. Reject unfilled slots during migration emit and before applying operations.

  Return a planning conflict when an incompatible field change would require transforming an existing primary key.

- [#313](https://github.com/prisma-idb/prisma-idb/pull/313) [`a26747e`](https://github.com/prisma-idb/prisma-idb/commit/a26747e5f037a1ef8709a0a8b8cec3bd3f870a6a) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Normalize Decimal literal defaults to stored strings and reject incompatible codec defaults. Plan literal-default backfills and removed fields from stored record shapes. Render these operations in migration files and warn about field data loss.

  Allow compatible nested record changes without operations, including nullable additions, widened nullability, and enum additions. Keep unsafe nested changes rejected for authored transforms.

  Read missing nullable fields as null inside embedded value objects, lists, dictionaries, and union members without changing strict record validation.

- [#322](https://github.com/prisma-idb/prisma-idb/pull/322) [`f549768`](https://github.com/prisma-idb/prisma-idb/commit/f54976899370799e30fd9447d5cb5e9c4b6747c0) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Fail closed for unsupported union fields during record validation, JSON decoding, nullable-field normalization and migration planning. Union values can no longer pass through without decoding.

- [#336](https://github.com/prisma-idb/prisma-idb/pull/336) [`d3c16a2`](https://github.com/prisma-idb/prisma-idb/commit/d3c16a2cd8fc72c4c73a6f88032152e24c7cb5b0) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Split the record-shape diff in the migration planner and the version-change loop in `openAndUpgrade` into named helpers. Behavior is unchanged.

- [#328](https://github.com/prisma-idb/prisma-idb/pull/328) [`9c91ff5`](https://github.com/prisma-idb/prisma-idb/commit/9c91ff5d1baa1bf43541d66e0c649d712c0f93fa) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Use the framework's structured `MIGRATION.UNFILLED_PLACEHOLDER` error when emitting or applying unfilled migration placeholders. Report all distinct slots in one error during validation. Update the migration field-change guide and ADRs to describe the structured diagnostic.

- [#313](https://github.com/prisma-idb/prisma-idb/pull/313) [`d46f768`](https://github.com/prisma-idb/prisma-idb/commit/d46f76881756c69e6ffa835d64ed903c4b59f4cb) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Avoid checking every migration placeholder again for each record in a store walk. Migration application still rejects unfilled placeholders before applying operations.

- [#323](https://github.com/prisma-idb/prisma-idb/pull/323) [`3892764`](https://github.com/prisma-idb/prisma-idb/commit/38927642b78dcc278276ec9ba42887fbfe233ca3) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Document the value-transform helper used for record rewrites.

## 0.12.0

## 0.11.0

## 0.10.0

### Minor Changes

- [#277](https://github.com/prisma-idb/prisma-idb/pull/277) [`3dcdef1`](https://github.com/prisma-idb/prisma-idb/commit/3dcdef142b02d5e246542b2cae2c7db04fefa0cb) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Remove `IdbMigrationControlDriver`, `IdbMigrationControlDriverDescriptor`, and `extractMigrationDriver` from `/control` and `/migration`. Use the stub driver from `@prisma-idb/driver-idb/control` in CLI configuration; migrations apply in the browser through the client factories.

## 0.9.1

### Patch Changes

- [#259](https://github.com/prisma-idb/prisma-idb/pull/259) [`27fdc4f`](https://github.com/prisma-idb/prisma-idb/commit/27fdc4fd8a206326d7011b8ece8a04e2de7c8375) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Tidy codecs and migration planning. No behavior change.

  - Move the `idb/bytes@1` base64 code into named helpers that build their lookup table once.
  - Share one contract `storage` lookup between `contractToIdbSchema` and the storage hash extraction.
  - Remove helper re-exports from the migration runner module that no package entry point used.
  - Correct comments that described behavior the code no longer has.

## 0.9.0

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

## 0.7.0

### Minor Changes

- [#231](https://github.com/prisma-idb/prisma-idb/pull/231) [`7d0902c`](https://github.com/prisma-idb/prisma-idb/commit/7d0902ce756c7f0fcee0a073e4cb46261203860e) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Migrations now write their contract markers inside the same `upgradeneeded` transaction as their schema changes, so the two commit together or not at all. Previously the markers were written in a separate transaction after the upgrade. If the app was closed in between, the database kept the new schema with the old marker, and the next open replayed the migration.

  A failed upgrade now rejects with the error that caused it, instead of IndexedDB's generic `AbortError`. If the marker store is missing when markers need writing, the upgrade fails and rolls back. It used to log a warning and commit the schema without a marker. `writeMarkers` likewise rejects when the marker store is missing, instead of warning and resolving.

- [#231](https://github.com/prisma-idb/prisma-idb/pull/231) [`78131cf`](https://github.com/prisma-idb/prisma-idb/commit/78131cffdb4bbb02ec91bf6a0a57bb72d193f4a2) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Adds compound primary keys and compound secondary indexes. `@@id([a, b])`, `@@unique([a, b])` and `@@index([a, b])` (PSL) and the equivalent TS-DSL `keyPath`/`IndexDef.keyPath` arrays now map directly to IndexedDB array `keyPath`s (`createObjectStore(name, { keyPath: [...] })` / `createIndex(name, [...])`). Previously `@@id([...])` was rejected with a claim that IndexedDB doesn't support compound keys, which is not true, so schemas with join tables or composite natural keys couldn't target the IDB family at all. Default compound index names join the member fields (`byUserId_effectiveFrom`-style), and schema diffing/verification and DDL emission are array-aware.

  `client-idb` builds and compares keys through shared helpers (`extractKeyFromRow`, `keyEquals`, `keyToken`), so compound keys work across `findUnique`, `update`, `delete`, `upsert`, cascades and `include()`. `keyEquals`/`keyToken` also compare `Date` and binary keys by value (including inside compound keys) rather than by reference. `CreateInput` now only makes the primary key optional when something actually fills it: a single-field `@default(autoincrement())` key (IndexedDB's key generator) or a key with its own `@default` such as `uuid()`/`cuid()`. A plain `@id` with no default, and every compound-key member without its own `@default`, is now required, since IndexedDB can't generate those keys and `create()` would otherwise fail at runtime with a `DataError`. Compound and `multiEntry` indexes are deliberately not used for single-field equality acceleration; accelerating them is left to the query planner.

  **Breaking (`client-idb`):** `getKeyPath` now throws when a model has no `storage.keyPath` instead of silently falling back to `"id"`, which used to mask malformed contracts.

  `sync-server` doesn't support compound-key models yet; `createSyncServer` now says so explicitly (and how to work around it) instead of reporting a generic "not a string keyPath" error.

- [#231](https://github.com/prisma-idb/prisma-idb/pull/231) [`468fa2f`](https://github.com/prisma-idb/prisma-idb/commit/468fa2fc8a1eb36aaf5c3dd555b554da4e2ce6c0) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Fixes filters and sorting on `DateTime` and `Bytes` fields that aren't indexed. Values read back from IndexedDB are fresh objects, so the in-memory filter's `===` never matched two equal dates: `where({ createdAt: date })`, `eq` and `in` returned nothing, and `neq` returned the matching rows. The same query on a key or an indexed field worked, because it went through a key range. Filters now compare values the way IndexedDB compares keys, so the result no longer depends on whether a field is indexed.

  `orderBy` had the same problem. Equal dates never tied, so a second `orderBy` field was never used to break the tie. Sorting now follows IndexedDB's key order, with `null` last (first when descending).

  `target-idb/runtime` now exports the shared comparison helpers: `compareFieldValues`, `fieldValuesEqual`, `fieldValueToken`, `isValidIdbKey`, `keyEquals` and `keyToken`. `client-idb` still re-exports `keyEquals` and `keyToken`.

- [#231](https://github.com/prisma-idb/prisma-idb/pull/231) [`dcf7f15`](https://github.com/prisma-idb/prisma-idb/commit/dcf7f159b011c6f6b1b02f3168129784c7fb1aef) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - - Running a hand-edited `migration.ts` to re-emit its artifacts now warns on stderr when the migration drops a store, like `prisma-idb migration plan` does. The warning text is exported from `@prisma-idb/target-idb/migration` as `deletedDataWarning`.
  - A migration whose marker write fails after the schema changes, for example on a quota or constraint error, now rejects with that error instead of a generic `AbortError`.

### Patch Changes

- [#231](https://github.com/prisma-idb/prisma-idb/pull/231) [`2f683ae`](https://github.com/prisma-idb/prisma-idb/commit/2f683ae8b1966be22dd26cd83f9821631eb90500) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - - `isValidIdbKey` now rejects invalid `Date`s and arrays with holes or repeated (including cyclic) references, matching what IndexedDB accepts. A cyclic array used to overflow the stack.
  - `fieldValueToken` now gives strings their own prefix, so no string can share a token with a `Date`, binary or array value.

- [#231](https://github.com/prisma-idb/prisma-idb/pull/231) [`80fcda1`](https://github.com/prisma-idb/prisma-idb/commit/80fcda175bc4a54c2044a4a426f05210ae62dba9) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Referential actions now match what Postgres does with the same Prisma 8 schema, so a synced app's client and server allow the same changes.

  - **`onUpdate` defaults to `restrict`**, not `cascade`. Changing a value that children refer to now throws unless the relation declares `onUpdate: Cascade`, `SetNull` or `SetDefault`. Prisma 8 emits no `ON UPDATE` clause for an undeclared action, so Postgres rejects the change; the client used to cascade it locally and then fail on push.
  - **`noAction` behaves like `restrict`**, as `NO ACTION` does in SQL. It used to turn enforcement off, so the client would delete or change a parent that the server refused to, leaving dangling references locally.

## 0.6.1

### Patch Changes

- [#229](https://github.com/prisma-idb/prisma-idb/pull/229) [`a2d2d04`](https://github.com/prisma-idb/prisma-idb/commit/a2d2d0446ea91f34b68e6113be1f251beae87db1) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Publish the Prisma 8 packages under the `@prisma-idb` scope.

## 0.6.0

### Patch Changes

- [#215](https://github.com/prisma-idb/prisma-idb/pull/215) [`a536222`](https://github.com/prisma-idb/prisma-idb/commit/a536222379c2d16ddd66c75ae0c0e4e948ea67a0) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Moves every package off the archived `@prisma-next/*`-scoped fork onto the packages it merged into upstream: `@prisma/orm-framework`, `@prisma/orm-postgres`, `@prisma/orm-toolchain`, and `@prisma/cli-engine`, all pinned to `8.0.0-rc.5`. This is a mechanical import-path rewrite with no behavior change on its own — the migration content-hash format (bare hex, no `sha256:` prefix) already shipped in an earlier release and is unaffected.

  Config files that consuming apps author now follow the upstream-unified `prisma.config.ts` / `prisma.config.postgres.ts` naming (replacing `prisma-next.config.ts`), matching the same `@prisma/cli-engine` envelope every other ORM family uses.

## 0.5.0

### Minor Changes

- [#213](https://github.com/prisma-idb/prisma-idb/pull/213) [`dc9b4ec`](https://github.com/prisma-idb/prisma-idb/commit/dc9b4eceb33e3f94898a4eae28e3f9ba3886bc09) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Closes out the three ADR 009 referential-action follow-ups: recursive (multi-hop) `onDelete` cascade, `onUpdate` referential actions (`@relation(onUpdate: ...)`, defaulting to `cascade`), and `setDefault` support backed by a new `IdbModelStorage.fieldDefaults`/`ModelDef.fieldDefaults` map of literal `@default(...)` values. `update()`/`updateAll()`/`updateCount()`/`upsert()` now enforce `cascade`/`setNull`/`setDefault`/`restrict`/`noAction` the same way delete already did, including transitive multi-hop propagation with cycle-safe recursion.

  Also adds `defineContract` validation rejecting a relation and its reciprocal both declaring the same `onDelete`/`onUpdate` kind — only one side is ever read at runtime, so a conflicting pair on the TS-DSL authoring path is now a build-time error instead of a silently-ignored declaration.

  **Breaking:** `upsert()` now requires a transaction-capable executor (`IdbRuntime`, via `createIdbClient`/`createAutoMigratingIdbClient`) unconditionally, matching `update`/`updateAll`/`deleteAll` (which already required one unconditionally). `create`/`delete` remain conditional — they only require a transaction when the write actually touches nested relations, scalar FK fields, or enforceable child relations. `upsert()` previously kept a non-atomic fallback for a bare `IdbQueryExecutor` (no `.transaction()`) — that fallback couldn't run `onUpdate` referential-action enforcement, so it's been removed rather than special-cased around. The plan-level `IdbUpsertAst` type is also removed (it was only ever produced by that fallback).

## 0.4.0

### Minor Changes

- [#211](https://github.com/prisma-idb/prisma-idb/pull/211) [`d54b62d`](https://github.com/prisma-idb/prisma-idb/commit/d54b62db76c7ff242511c0c010d5f983d9bceb25) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Add `@default(...)` and bare `@updatedAt` support to the IDB family's PSL interpreter: literal defaults, `now()`, `uuid()`/`uuid(7)`, `cuid()`, and `autoincrement()` (mapped to IndexedDB's native auto-incrementing keys). Fields with an `onCreate` default — including `temporal.updatedAt()` from the previous release — are now correctly optional in `create()`'s input type, not just the primary key.

## 0.3.0

### Minor Changes

- [#208](https://github.com/prisma-idb/prisma-idb/pull/208) [`f91e806`](https://github.com/prisma-idb/prisma-idb/commit/f91e8066fd06d18b3e8fba51ee95116222980a32) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Fix `openAndUpgrade` not rejecting when batched marker writes fail mid-upgrade, which left callers hanging indefinitely instead of surfacing the error. Apply multi-space migrations within a single transaction. Expose `writeMarkers`, `renderMigrationTs`, and `decodeJsonRecord` from the browser-safe runtime/migration export surfaces.

## 0.2.0

## 0.1.2

## 0.1.1

### Patch Changes

- [#195](https://github.com/prisma-idb/prisma-idb/pull/195) [`52183bd`](https://github.com/prisma-idb/prisma-idb/commit/52183bdf47848eec028daae53b7328db945dbb78) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - add README files to all packages

## 0.1.0

### Minor Changes

- Initial release of the @prisma-next-idb family — a ground-up rewrite using the Prisma extension framework with ContractSpace-driven runtime, replacing the manifest-based generator approach.
