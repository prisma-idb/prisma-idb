# @prisma-idb/family-idb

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

- Updated dependencies [[`c79ca0c`](https://github.com/prisma-idb/prisma-idb/commit/c79ca0c3fc9b0d5ec74ed8f0f23864eac7a23426), [`27adfa2`](https://github.com/prisma-idb/prisma-idb/commit/27adfa29a53f395aa6ecad23111cbaf63a6b94fd)]:
  - @prisma-idb/target-idb@0.18.1

## 0.18.0

### Minor Changes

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

### Patch Changes

- [#520](https://github.com/prisma-idb/prisma-idb/pull/520) [`c20ef69`](https://github.com/prisma-idb/prisma-idb/commit/c20ef6934e570fc7f99cf28f9728b167f7dd4fc3) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Only the relation that holds the foreign key can declare referential actions, as in Prisma.

  - **TypeScript (breaking).** `onDelete` and `onUpdate` are allowed only on a `"N:1"` relation. The `RelationDef` type rejects them on `"1:N"` and `"1:1"`, and contract validation reports `IDB_RELATION_ACTION_NOT_ON_FOREIGN_KEY`. Move each action to the child's `"N:1"` relation, and add that relation if it is missing. For a one-to-one relation, declare the side that holds the foreign key as `"N:1"`.
  - **PSL back-relation lists (breaking).** `posts Post[] @relation(onDelete: Cascade)` fails with `IDB_RELATION_ACTION_NOT_ON_FOREIGN_KEY`, and `fields` or `references` on a list fails with `IDB_INVALID_RELATION`. Before, they were dropped without a warning.
  - **Removed diagnostic.** `IDB_CONFLICTING_RELATION_ACTIONS` is gone, because only one side can declare an action.
  - **Contract format (breaking).** Model storage lists every `"N:1"` relation and its actions in `storage.foreignKeys`, in declaration order. It replaces the `storage.relations` map, and `IdbForeignKeyStorage` replaces `IdbRelationStorage`. Re-emit contracts: the client ignores actions in a `contract.json` emitted by an older version and applies `Restrict`.

- [#486](https://github.com/prisma-idb/prisma-idb/pull/486) [`9e86b31`](https://github.com/prisma-idb/prisma-idb/commit/9e86b31bd00a598266681f0a23d824cd289a2403) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - PSL now decodes escape sequences in `@@map`, `name:` and `map:` strings, as upstream Prisma does. For example, `@@map("a\\b")` now names the store `a\b`. Unknown escapes, such as `\q`, stay as written.

  **Breaking:** a name that contains a valid escape sequence now decodes to a different name. The next migration you plan reflects the new name, and the browser applies it when the app opens. Depending on the schema, the migration can:

  - **Index names:** drop the old index and create the new one. Records are kept.
  - **Store names:** create an empty store under the new name and drop the old store with its records. If the new name is another model's old store name, the planner either reuses that store and its records or refuses the migration because the key paths differ.

  To keep the old names, write each one as a PSL string again: escape every backslash as `\\` and every double quote as `\"`. For example, a store emitted as `a\nb` needs `@@map("a\\nb")`. Compare the emitted contract with the previous one, and review the planned migration for dropped stores, before you ship it.

- [#362](https://github.com/prisma-idb/prisma-idb/pull/362) [`f50b91a`](https://github.com/prisma-idb/prisma-idb/commit/f50b91a5681688ba795951a6d2a412e0735b24a0) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Accept tagged `date` defaults on PSL `DateTime` fields, such as ``@default(date`2024-01-01T09:30:00Z`)``. The field's codec reads the literal, so a date that does not exist, a calendar date with no time, a time without a UTC offset, an unknown tag or a tagged default on a non-`DateTime` field is reported at the schema.

- [#490](https://github.com/prisma-idb/prisma-idb/pull/490) [`2c1d478`](https://github.com/prisma-idb/prisma-idb/commit/2c1d4786000aa425e7142af24c93ea97c37f23de) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Schema authoring rejects a non-finite `Float` default before writing the contract. This applies to PSL and to TypeScript `defaults` and `fieldDefaults`. Use a finite number for the default.

  A client build now checks the defaults of fields and models it excludes, so it refuses what a full build refuses:

  - A non-finite `Float` default.
  - An `Int` default outside the int32 range.
  - A quoted `Decimal` default in PSL, or a non-finite `Decimal` default in TypeScript.

- [#437](https://github.com/prisma-idb/prisma-idb/pull/437) [`66da188`](https://github.com/prisma-idb/prisma-idb/commit/66da18849081b7cb6ca5fb98b010d551eaf69d7a) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `Int` and `Decimal` literal defaults now keep the values every write accepts:

  - An `Int` literal default must be a whole number from -2147483648 to 2147483647, in PSL and TypeScript. PSL reads the digits as written, so `@default(1.0)` and `@default(2147483647.00000001)` are refused instead of rounding to a valid `Int`. Before, `@default(1.5)` or `@default(2147483648)` emitted a contract, and every create that relied on the default then failed its `Int` check.
  - A `Decimal` literal default keeps its digits and is stored as a decimal string, like every other Decimal value. Before, PSL read it as a JavaScript number, so `@default(1234567890123456789.123)` became `1234567890123456800`. PSL requires an unquoted number. TypeScript accepts a decimal string as a `Decimal` default, and a number is stored as its string form.
  - The migration planner no longer copies an invalid `Decimal` default from a hand-built contract into a backfill. It scaffolds a placeholder backfill for you to fill in instead. A `Decimal` default that isn't finite decimal text fails with `IDB_INVALID_DEFAULT_VALUE`.

- [#441](https://github.com/prisma-idb/prisma-idb/pull/441) [`5697d8c`](https://github.com/prisma-idb/prisma-idb/commit/5697d8cea94c49a2e782d3272c660c38e3e17b04) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `prisma-idb migration preflight` replays the chain through the browser's own upgrade, which also writes each migration's marker. The upgrade fails if the chain omits the `_prisma_next_marker` store or creates it with a key path other than `space`.

  Breaking: `prisma-idb migration preflight` now exits 2 with `IDB-CLI.PREFLIGHT_FAILED` and prints "No migration packages found" when the migrations directory has no packages. Before, it exited 0 with "Nothing to preflight". A CI job that runs preflight before the first `migration plan` must now plan the baseline first, or skip the step. The `prisma-orm-usage` and `prisma-orm-kanban-example` apps already have migration chains, so their scripts are unaffected.

  Generating the contract space reports the file name when `migration.json` or `ops.json` is missing, cannot be read, or contains invalid JSON syntax. It also reports `ops.json` when its top-level value is anything other than an array.

- [#419](https://github.com/prisma-idb/prisma-idb/pull/419) [`bb4d7ca`](https://github.com/prisma-idb/prisma-idb/commit/bb4d7cad664889834cc32e73e91e4a447ef45dd1) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - PSL pairs backrelations with their foreign keys as upstream Prisma does, and refuses the backrelation declarations upstream refuses.

  - A backrelation pairs with the foreign key that has the same `@relation("...")` name. Before, the name was ignored and every backrelation between two models joined through the last foreign key declared, so `written Post[] @relation("Written")` and `edited Post[] @relation("Edited")` both joined on `editorId`. An empty name, `@relation("")`, counts as no name.
  - PSL accepts a singular backrelation as the other side of a one-to-one. `profile Profile?` on `User` pairs with `user User @relation(fields: [userId], references: [id])` on `Profile` and lowers to the same `1:1` relation as TypeScript. Before, it failed with `IDB_MISSING_RELATION_ATTRIBUTE`, or with `IDB_INVALID_RELATION` when it had `@relation("...")`.
  - A singular backrelation must be optional, and its foreign key must be unique, or it fails with `IDB_INVALID_RELATION`. Several singular backrelations can point to the same unambiguous foreign key, as list backrelations already could.
  - A named backrelation that matches no relation name reports `IDB_UNRESOLVED_BACKRELATION` with the names it found. When the owning relation is refused, for example because it omits `fields` or `references`, references a navigation field or has an invalid attribute, the owning relation reports its own diagnostic, and one backrelation that matches it stays quiet: the one with the same relation name, or an unnamed one when both are unnamed. A second backrelation that matches the same refused relation still reports `IDB_UNRESOLVED_BACKRELATION`.
  - Breaking: a backrelation that matches several foreign keys fails with `IDB_AMBIGUOUS_BACKRELATION`, for example an unnamed `posts Post[]` when `Post` has both an `author` and an `editor` relation to `User`. Name both sides with the same `@relation("...")`.
  - Breaking: a backrelation with `@map` fails with `PSL_UNSUPPORTED_FIELD_ATTRIBUTE`. Before, the interpreter ignored it. A singular backrelation that declares `onDelete` or `onUpdate` fails with `IDB_RELATION_ACTION_NOT_ON_FOREIGN_KEY`, as a list backrelation already did.

- [#491](https://github.com/prisma-idb/prisma-idb/pull/491) [`4adbabb`](https://github.com/prisma-idb/prisma-idb/commit/4adbabb2e7e34e19f1e00ae442d8ce73673a156f) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `defineContract` validates and lowers one captured copy of each model's `defaults` and `fieldDefaults`, so an accessor can no longer pass a check with one value and store another. A model class that defines `exclude`, `excludeFields` or `defaults` as prototype getters, and a non-enumerable default entry that a field declares, work as before.

- [#538](https://github.com/prisma-idb/prisma-idb/pull/538) [`359c4dc`](https://github.com/prisma-idb/prisma-idb/commit/359c4dcc7707df1333b2e0a5aa025845e75f5432) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Contract validation refuses a `"1:1"` or `"1:N"` relation that no `"N:1"` relation pairs with, so every relation has a foreign key that the client checks.

  - **Breaking: unpaired relations.** In TypeScript, a `"1:1"` or `"1:N"` relation must pair with an `"N:1"` relation on the other model that points back over the same fields, as a backrelation must in PSL. Without one it fails with `IDB_UNRESOLVED_BACKRELATION`. This includes a `"1:1"` written on the side that holds the foreign key, and two relations that point at each other without an `"N:1"`. Before, such a contract built, but the client checked no writes to the foreign key. Declare the foreign key on one side with cardinality `"N:1"`.
  - **Breaking: undeclared fields.** A `"1:N"` relation whose `on.target` names a field the other model doesn't declare now fails with `IDB_INVALID_RELATION`, as a `"1:1"` does.
  - **Breaking: one code for PSL and TypeScript.** A PSL singular backrelation without `@relation` that no relation points back at now reports `IDB_UNRESOLVED_BACKRELATION`, as a list backrelation does. Before, it reported `IDB_MISSING_RELATION_ATTRIBUTE`, which is removed.
  - **Messages.** The `IDB_UNRESOLVED_BACKRELATION` message now shows the fix in both PSL and TypeScript. The messages for a required `"1:1"`, for a non-unique reference and for `onDelete` or `onUpdate` on a `"1:1"` no longer suggest turning the `"1:1"` into the side that holds the foreign key, since a `"1:1"` now always pairs with one.
  - **Client.** The client no longer runs default `NoAction` checks for an unpaired relation, since authoring no longer emits one. A contract emitted before this release still loads without those checks, so deleting a parent, or changing a field its children point at, leaves the children unchanged. Emit the contract again to see the error, and declare the `"N:1"` side.

- [#406](https://github.com/prisma-idb/prisma-idb/pull/406) [`c1e8a0e`](https://github.com/prisma-idb/prisma-idb/commit/c1e8a0e1e4b1fe136483679d87544fbe0c0b86c5) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - PSL attributes that IDB would drop are now refused instead of ignored:

  - A field attribute IDB doesn't support, such as `@madeUp`, fails with `PSL_UNSUPPORTED_FIELD_ATTRIBUTE`. A model attribute IDB doesn't support, such as `@@fulltext`, fails with `PSL_UNSUPPORTED_MODEL_ATTRIBUTE`. `@map` is still accepted, so one schema can serve IndexedDB and SQL.
  - `@db.*` and `@@schema` are refused with the same two codes. Before, IDB ignored them. Prisma 8 refuses both for SQL too, so remove them from the schema.
  - An enum attribute other than `@@type`, such as `@@schema`, fails with `PSL_EXTENSION_UNKNOWN_BLOCK_ATTRIBUTE`. IDB ignores `@@type`, because it stores every enum as a string.
  - A repeated `@default`, `@id`, `@unique`, `@relation`, `@onCreate`, `@onUpdate`, `@idb.exclude`, `@@map`, `@@id` or `@@idb.exclude` fails with `PSL_DUPLICATE_ATTRIBUTE`. Before, the first one won silently. A repeated `@onCreate` or `@onUpdate` is reported even when the first one fails to bind.
  - `@relation` on a field whose type isn't a model fails with `IDB_INVALID_RELATION`.
  - `@id`, `@unique`, `@default`, `@onCreate` or `@onUpdate` on a relation field fails with `PSL_UNSUPPORTED_FIELD_ATTRIBUTE`. Relation-field `@id`, `@unique` and `@default` previously had no effect. A generator on a relation field now reports the placement error.

  These checks, and the refusal of `@updatedAt`, also cover fields and models marked `@idb.exclude` or `@@idb.exclude`, so a schema fails the same way when you emit the client contract and the full one.

  This narrows the PSL that compiles: a schema that compiled before can now fail. Remove the attribute IDB reports.

- [#455](https://github.com/prisma-idb/prisma-idb/pull/455) [`aa11e3d`](https://github.com/prisma-idb/prisma-idb/commit/aa11e3d252496e5ee39fd8d3301916d90c5a0cff) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - In PSL, two indexes with the same name, such as `@@unique([a], name: "both")` and `@@index([b], name: "both")`, now fail with `IDB_INVALID_INDEX`. Before, the later index replaced the earlier one, which could drop a uniqueness constraint. The same applies when a declared name matches a name generated on other fields, such as `@@index([other], name: "email_unique")` next to `email String @unique`; the error says which attribute generated the name. Two declarations with the same name over the same fields still merge into one index, unique if either one is, as upstream Prisma's Mongo authoring does. Give each index in a model its own name.

  PSL and TypeScript authoring also reject an index named `__proto__` because contract emission drops it. Rename the index to keep its constraint.

- [#405](https://github.com/prisma-idb/prisma-idb/pull/405) [`8481a35`](https://github.com/prisma-idb/prisma-idb/commit/8481a35328fd03b9d4b1703c51ec40b4ec47a5af) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Breaking: two models with the same store name now fail with `IDB_DUPLICATE_STORE_NAME` in PSL and TypeScript. Before, the second model's store replaced the first, so `model Todo` and `model todo` compiled to one store with the wrong layout for one of them. Give each model its own store name, with `@@map` in PSL or `store` in TypeScript.

  Moving a model to a new store name creates an empty store. If one model keeps the old store name, the planner can rewrite every row there to match that model's record shape. It cannot tell which rows belong to the model that moved. A changed key path or auto-increment setting prevents the planner from reusing the store, and a new unique index can fail on rows from the other model. In those cases, give both models new store names. The migration drops the old store and deletes its rows when neither model keeps its name.

  A hand-authored `migration.ts` can rewrite rows within a store. Copying rows between stores requires app code. Run the recovery on each device before resuming normal writes.

  1. Pause writes from the app, other tabs, and sync. Keep other tabs from starting an upgrade until the backup is saved. On a device still at the old migration, open the database without requesting a new version and export the rows you need and their primary keys before calling `createAutoMigratingIdbClient`. Identify each row's destination using your app's data. Save the backup and a pending-import flag somewhere the upgrade cannot touch, such as a separate IndexedDB database. Recover rows that were already overwritten from another source if you have one.
  2. Apply the schema upgrade. Convert the saved rows to their destination models' record shapes and import them into the intended stores. If a model kept the old store, remove the moved model's old copies after verifying their import. Use the keys recorded in the backup to identify those copies.
  3. Make the restore safe to rerun. On reload, check for a pending import even if the schema is already current. Clear the flag and resume writes only after verifying the restored rows and any cleanup. If you use the sync client to import, account for the new outbox events it queues.

- [#435](https://github.com/prisma-idb/prisma-idb/pull/435) [`94af73f`](https://github.com/prisma-idb/prisma-idb/commit/94af73f643ec9a6ca730a28c3a78a0b98f95574b) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Reject incomplete PSL arguments for `@default`, `@onCreate` and `@onUpdate` after parser recovery, including on excluded fields and models. Use a decimal literal such as `100000` for a numeric default. Exponent notation such as `1e5` does not produce a default of `1`.

- [#418](https://github.com/prisma-idb/prisma-idb/pull/418) [`002bac9`](https://github.com/prisma-idb/prisma-idb/commit/002bac9d8d7f39e7006acbaf833f9e8b3729fb74) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Breaking: PSL and TypeScript authoring now refuse a to-one relation, `SetNull` or `SetDefault` action that contradicts its foreign key, as upstream Prisma does. Most cases report `IDB_INVALID_RELATION`. Before, such a contract built, and the client could return `null` for a required relation or fail at runtime when an action had no valid value to write.

  - **Nullability.** A relation that holds the foreign key must be optional when any foreign-key field is optional, and required when every foreign-key field is required. In TypeScript, an explicit `nullable` on an `"N:1"` must agree.
  - **`SetNull`.** `onDelete: SetNull` or `onUpdate: SetNull` fails when a foreign-key field is required. Make the foreign-key fields and the relation optional, or choose another action.
  - **`SetDefault`.** `onDelete: SetDefault` or `onUpdate: SetDefault` fails when a required foreign-key field has no literal default. A generated default, such as `autoincrement()`, doesn't count. Add a literal default, or choose another action.
  - **One-to-one.** In TypeScript, a `"1:1"` relation is the referenced side and now defaults to optional. `nullable: false` on it fails. The foreign key it pairs with, on the other model, needs a primary key or a unique, non-`multiEntry` index over exactly its fields.
  - **Indexes.** A `"1:1"` relation no longer gets a foreign-key index over its own fields, since it holds no foreign key. A contract whose `"1:1"` relation added that index gets a new storage hash, and its next migration drops the index.

- [#454](https://github.com/prisma-idb/prisma-idb/pull/454) [`c2d4de8`](https://github.com/prisma-idb/prisma-idb/commit/c2d4de852304b250ab6cb54d03d2596272d84781) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Breaking: a model, store, field, relation, index, enum or enum member named `__proto__` or `_generated` fails with `IDB_RESERVED_NAME` in PSL and TypeScript, and so does a store named `_prisma_next_marker`. JavaScript reads `__proto__` as an object's prototype rather than as a key, so it can't be kept as a name. Contract emission drops every key named `_generated`, so before, a field or relation with that name silently vanished from the emitted contract. The client always creates the `_prisma_next_marker` store for the contract marker, so a model stored under that name collided with it. Rename the model, field or store.

  An index named `__proto__` previously reported `IDB_INVALID_INDEX`. It now reports `IDB_RESERVED_NAME` like the other reserved names.

- [#485](https://github.com/prisma-idb/prisma-idb/pull/485) [`34d8322`](https://github.com/prisma-idb/prisma-idb/commit/34d83229dfa7b2a909a92b2e4d8066f2930d7edf) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Migration planning and `prisma-idb migration preflight` now handle store and index names that match `Object.prototype` members, such as `toString` or `constructor`. Before, both treated these names as always present:

  - Planning skipped creating or dropping such a store or index, or failed with a `TypeError`.
  - Preflight missed an extra store or index with such a name, and failed with a `TypeError` when one was missing.

  `__proto__` is still a reserved name, and authoring refuses it.

- [#547](https://github.com/prisma-idb/prisma-idb/pull/547) [`c59e1f7`](https://github.com/prisma-idb/prisma-idb/commit/c59e1f74e33e900590a753743ca26f937ae970c8) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Schema verification messages say "the database" instead of "manifest" when a store or index is missing or extra. The checks and their codes are unchanged.

- [#436](https://github.com/prisma-idb/prisma-idb/pull/436) [`6a7d5be`](https://github.com/prisma-idb/prisma-idb/commit/6a7d5be680115ac8621ad8446df24791f7342516) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `stripIdbExcludeAttributes`, which the sync server uses to load an IDB schema, now finds `@idb.exclude` and `@@idb.exclude` in the parser's syntax tree instead of matching text:

  - Look-alike `@idb.exclude` and `@@idb.exclude` text in string literals and comments remains unchanged.
  - A model with CRLF line endings no longer keeps a stray blank line where `@@idb.exclude` was.
  - `@@idb.exclude` followed by another attribute on the same line, such as `@@map("a")`, no longer takes that attribute with it.

- [#519](https://github.com/prisma-idb/prisma-idb/pull/519) [`7518756`](https://github.com/prisma-idb/prisma-idb/commit/7518756731f3af86e33602fcea3615bc654818d8) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Contract emission rejects a relation that references parent fields that aren't unique.

  A relation must reference the parent's primary key, or fields that one unique index covers exactly, as a Postgres foreign key must. Before, such a contract was accepted, and a referential action applied to every child that matched the old value, including children of another parent with the same value.

  - **Breaking.** Emission now fails with `IDB_NON_UNIQUE_RELATION_REFERENCE` on the relation that holds the foreign key. Add `@unique` or `@@unique([...])` in PSL, or `unique: true` on a TypeScript index, or reference the primary key.
  - **What counts.** The fields of the unique index can be listed in any order. A wider unique index or a `multiEntry` index doesn't count.
  - **Existing data.** A new unique index fails to build in a browser whose store already holds duplicate values, and the client can't open that database. Make the values distinct in an earlier release, or reference the primary key instead.

- [#406](https://github.com/prisma-idb/prisma-idb/pull/406) [`d0ac2ab`](https://github.com/prisma-idb/prisma-idb/commit/d0ac2aba3bfbf3d680c63d2cb89dd98f348754cf) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - <!-- coderabbit-ai-generated:v1 -->

  Report missing required arguments for bare `@default`, `@onCreate`, and `@onUpdate` on fields excluded from the client projection.

  Supply the required value or remove the bare attribute.

- Updated dependencies [[`c20ef69`](https://github.com/prisma-idb/prisma-idb/commit/c20ef6934e570fc7f99cf28f9728b167f7dd4fc3), [`ea12f85`](https://github.com/prisma-idb/prisma-idb/commit/ea12f851c39ebbbc4b0ae6ea4ec35834a138cdda), [`a704570`](https://github.com/prisma-idb/prisma-idb/commit/a7045700eddf6b4341b42dccbc60d0d622984c65), [`fb4b41b`](https://github.com/prisma-idb/prisma-idb/commit/fb4b41b9a17c061da674ae35ebe7a4a1da6ed5ac), [`8002946`](https://github.com/prisma-idb/prisma-idb/commit/8002946a5c744528156003c0a8baa5c7fd7f7ec0), [`404a816`](https://github.com/prisma-idb/prisma-idb/commit/404a8168729072d1de68ffe5593b39634961549d), [`142b1c8`](https://github.com/prisma-idb/prisma-idb/commit/142b1c898035f68bfe0b96cc41c7e630ef021f14), [`587cdff`](https://github.com/prisma-idb/prisma-idb/commit/587cdff582b6b4580d3bb1c072375266858e7185), [`66da188`](https://github.com/prisma-idb/prisma-idb/commit/66da18849081b7cb6ca5fb98b010d551eaf69d7a), [`ef8bf29`](https://github.com/prisma-idb/prisma-idb/commit/ef8bf29bfe1363ba83d6f4469967fc373a127c4b), [`b4495c5`](https://github.com/prisma-idb/prisma-idb/commit/b4495c5285b83d8b116563c72246d9d05e3e513b), [`7efb344`](https://github.com/prisma-idb/prisma-idb/commit/7efb3447687f8bf3cda95225ceb4073432929921), [`24ce30b`](https://github.com/prisma-idb/prisma-idb/commit/24ce30b17656090d1233f83ee749ea2837290e6f), [`05fb7d2`](https://github.com/prisma-idb/prisma-idb/commit/05fb7d2bf717c258fd847630ce2f002c0ea4a2d5), [`2807f86`](https://github.com/prisma-idb/prisma-idb/commit/2807f86a9bbb583f697b2baf49a77b9f655e4af6), [`5697d8c`](https://github.com/prisma-idb/prisma-idb/commit/5697d8cea94c49a2e782d3272c660c38e3e17b04), [`e6a8db4`](https://github.com/prisma-idb/prisma-idb/commit/e6a8db43470c1023a3ae77a94e12d8341fd64d7d), [`d5e1761`](https://github.com/prisma-idb/prisma-idb/commit/d5e176191e3d219451e981af380ce07ba3cb0d4a), [`34d8322`](https://github.com/prisma-idb/prisma-idb/commit/34d83229dfa7b2a909a92b2e4d8066f2930d7edf), [`c27c2e6`](https://github.com/prisma-idb/prisma-idb/commit/c27c2e6da96ecd3daeaff87ad8fc35c4e9ce872a), [`f50b91a`](https://github.com/prisma-idb/prisma-idb/commit/f50b91a5681688ba795951a6d2a412e0735b24a0)]:
  - @prisma-idb/target-idb@0.18.0

## 0.17.0

### Patch Changes

- [#393](https://github.com/prisma-idb/prisma-idb/pull/393) [`d1757bf`](https://github.com/prisma-idb/prisma-idb/commit/d1757bfe4e06fac85980a0afdc750116701ebdd8) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Attach the original error as `cause` when `createSyncServer` rejects a record validator and when contract publication fails and cannot be restored. Remove unused assignments, including one line in the generated client's push handler. Behavior is otherwise unchanged.
- Updated dependencies []:
  - @prisma-idb/target-idb@0.17.0

## 0.16.1

### Patch Changes

- Updated dependencies [[`6e7ff35`](https://github.com/prisma-idb/prisma-idb/commit/6e7ff3584887e1056715ea9a40f47ad9cb84221d)]:
  - @prisma-idb/target-idb@0.16.1

## 0.16.0

### Minor Changes

- [#375](https://github.com/prisma-idb/prisma-idb/pull/375) [`f1d3134`](https://github.com/prisma-idb/prisma-idb/commit/f1d31345542f3a67eb7785592bdcf38ed14c23e9) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Add `prisma-idb contract emit` for IDB and SQL configs. It uses upstream emission and publishes JSON, declarations, and a typed `.runtime.ts` default export together, with rollback on failure. Use this command to generate contracts for cast-free runtime setup.

- [#377](https://github.com/prisma-idb/prisma-idb/pull/377) [`e73e50a`](https://github.com/prisma-idb/prisma-idb/commit/e73e50ad12a97c63413b67a69772d7523e33bf4a) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Regenerate the app contract-space bundle after planning a migration, keeping the browser migration chain current. Write beside the resolved contract by default, or use `migration plan --out` for a custom path. Extension-space planning is unchanged.

  Refuse an app schema revert to an earlier contract hash before writing a cyclic package or updating the bundle, with a clear error and exit code 1.

### Patch Changes

- Updated dependencies []:
  - @prisma-idb/target-idb@0.16.0

## 0.15.1

### Patch Changes

- Updated dependencies []:
  - @prisma-idb/target-idb@0.15.1

## 0.15.0

### Patch Changes

- Updated dependencies []:
  - @prisma-idb/target-idb@0.15.0

## 0.14.1

### Patch Changes

- Updated dependencies []:
  - @prisma-idb/target-idb@0.14.1

## 0.14.0

### Minor Changes

- [#351](https://github.com/prisma-idb/prisma-idb/pull/351) [`fb889c7`](https://github.com/prisma-idb/prisma-idb/commit/fb889c72e65a0b657019de41161fddb3c27e650f) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Validate PSL and TypeScript contract definitions with the same rules and diagnostic wording. TypeScript `defineContract` now throws the public `IdbContractError`, whose `diagnostics` array and message include every shared validation error with its `IDB_*` code. PSL diagnostics retain source spans.

  PSL now rejects optional enum lists (`Role[]?`), scalar lists (`String[]`), enum names that conflict with scalar types (`enum String`), unknown fields in `@@index` and `@@id`, and `@idb.exclude` on back-relation lists in client projections. A scalar field's `@unique` keeps its uniqueness when declared after `@relation`. Optional `temporal.updatedAt()?` fields are rejected. Shared errors use one wording on both authoring surfaces.

- [#353](https://github.com/prisma-idb/prisma-idb/pull/353) [`1c72afe`](https://github.com/prisma-idb/prisma-idb/commit/1c72afe900a07a13fecdc0e0e8b8f0f0f077f825) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Add create-time defaults to `defineContract`, and index foreign keys by default.

  - A model's new `defaults` map takes `autoincrement()`, `now()`, `uuidv4()`, `uuidv7()`, `cuid2()` and `updatedAt()` from `@prisma-idb/family-idb/contract-ts`, or a literal value. They match PSL `@default(...)` and `@updatedAt`. A contract that uses them now carries an `executionHash`, and `create()` fills them as it does for PSL contracts. `fieldDefaults` still feeds only the `setDefault` referential action.
  - Every to-one relation (`N:1` and `1:1`) now indexes its foreign-key fields, for TypeScript contracts as well as PSL. A TypeScript contract with relations therefore gets a new `storageHash`, and its next migration adds one index per foreign key. A declared index named like the foreign-key field replaces the implicit one. To keep a relation unindexed, set `index: false` on it. PSL contracts keep their `storageHash` and have no opt-out. The one exception is a foreign-key field named like an inherited object key, such as `constructor`, which PSL previously left unindexed and now indexes.
  - A foreign-key field whose type IndexedDB cannot index, such as `Boolean`, is now rejected in TypeScript contracts, as it already was in PSL. Set `index: false` on the relation to keep it.

- [#356](https://github.com/prisma-idb/prisma-idb/pull/356) [`1bebea5`](https://github.com/prisma-idb/prisma-idb/commit/1bebea51f01e9f8b3e56c0773d03764c4bb12806) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Support required scalar lists and empty-list defaults in PSL and TypeScript contracts. Reject list fields in primary keys and all indexes, including compound and multiEntry indexes.

### Patch Changes

- [#352](https://github.com/prisma-idb/prisma-idb/pull/352) [`8e55655`](https://github.com/prisma-idb/prisma-idb/commit/8e55655354a504f8b1458c09f909317fc41281f1) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Skip server-only scalar attribute binding in client projections while retaining exclusion validation for keys and indexes.

- [#355](https://github.com/prisma-idb/prisma-idb/pull/355) [`0154b39`](https://github.com/prisma-idb/prisma-idb/commit/0154b39c3e4f8795f5d96f9fd17d99b66e1586a4) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Document PSL and TypeScript contract authoring, execution defaults, structured diagnostics, and the foreign-key index migration path in the package README.

- [#348](https://github.com/prisma-idb/prisma-idb/pull/348) [`38db64a`](https://github.com/prisma-idb/prisma-idb/commit/38db64a4e0b004237e7672cb1f554669b74a1e92) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Build `defineContract` contracts through a shared contract definition and builder. The contract, its hashes and its errors are unchanged.

- [#361](https://github.com/prisma-idb/prisma-idb/pull/361) [`3a15a46`](https://github.com/prisma-idb/prisma-idb/commit/3a15a466cb061de91222b510c57ec1893164368b) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Expose scalar types and PSL attribute specs through the IDB control family descriptor so editor tooling can resolve all nine supported scalars and discover attribute signatures, argument types, and documentation, including `@idb.exclude` and `@@idb.exclude`. Document the leading `// use prisma-8` directive required to select the Prisma 8 language server in the Prisma VS Code extension.

- [#354](https://github.com/prisma-idb/prisma-idb/pull/354) [`8940fdf`](https://github.com/prisma-idb/prisma-idb/commit/8940fdfff30365f56de0e1415557a75950dba065) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Expose the framework's PSL interpreter capability on the IDB contract source so editor tooling can report IDB diagnostics from cached schema text. Editor interpretation uses the same binder, definition, and validator pipeline as contract loading, with the configured projection and original source spans.

- [#352](https://github.com/prisma-idb/prisma-idb/pull/352) [`f18d6f5`](https://github.com/prisma-idb/prisma-idb/commit/f18d6f55b5d970bad89682fe3fc7292cf07f76ef) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Read PSL attribute arguments through the framework's attribute-spec binder instead of hand-written parsing. Valid schemas produce the same contract and hashes. A malformed attribute, such as `@@map(name)` or `@@id` without a field list, now fails with a binder diagnostic that points at the attribute.

- [#350](https://github.com/prisma-idb/prisma-idb/pull/350) [`017de3f`](https://github.com/prisma-idb/prisma-idb/commit/017de3f426b5b5c2f66765256b98d8ea36b5c594) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Build PSL contracts through the shared contract definition and builder. Contract output, hashes, and diagnostic spans are unchanged.

- [#348](https://github.com/prisma-idb/prisma-idb/pull/348) [`a92b2f7`](https://github.com/prisma-idb/prisma-idb/commit/a92b2f709e3823efb88dd7e1b65bfbf36ad48fb1) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Preserve definition-controlled names such as `__proto__` in contract maps.

- [#353](https://github.com/prisma-idb/prisma-idb/pull/353) [`92d62c5`](https://github.com/prisma-idb/prisma-idb/commit/92d62c5c869303423185fd1a94a10fbbb33399d0) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Validate create-time default generators against their field types and codecs, rejecting timestamp helpers on non-DateTime fields and ID helpers on non-String fields.

- [#353](https://github.com/prisma-idb/prisma-idb/pull/353) [`b92a313`](https://github.com/prisma-idb/prisma-idb/commit/b92a3134c7243b1bcbb58756fe8b657e529f899e) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Report invalid TypeScript default values and foreign-key index name conflicts as contract diagnostics. Reuse a declared foreign-key index only when its keyPath indexes that field alone.

- Updated dependencies [[`1bebea5`](https://github.com/prisma-idb/prisma-idb/commit/1bebea51f01e9f8b3e56c0773d03764c4bb12806)]:
  - @prisma-idb/target-idb@0.14.0

## 0.13.0

### Minor Changes

- [#313](https://github.com/prisma-idb/prisma-idb/pull/313) [`ee9fece`](https://github.com/prisma-idb/prisma-idb/commit/ee9feceab01cc4631218e833094dbadd54b997bf) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Breaking change: include stored model and field shapes in IDB storage hashes. Re-emit contracts and plan a migration even when stores and indexes are unchanged. Field and enum declaration order, defaults, and documentation do not change the hash.

- [#305](https://github.com/prisma-idb/prisma-idb/pull/305) [`e4c317d`](https://github.com/prisma-idb/prisma-idb/commit/e4c317dfe5523909c721eeaa64d0c2254f13e084) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Add an optional `onTransformRecords` hook to `IdbExtensionSpace`. An extension uses it to rewrite its own data when a migration transforms an app model's records.

- [#346](https://github.com/prisma-idb/prisma-idb/pull/346) [`ca732f8`](https://github.com/prisma-idb/prisma-idb/commit/ca732f85663115176b2173665b58d0ff5499e663) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Build on Prisma 8 `8.0.0-rc.18`. The PSL reader uses the namespaced symbol table and reads enum members from block entries, so enum diagnostics point at the member when the provider passes the parsed `sources`. Contract sources declare `format`. The control instance implements `signSpaces` (a refusal, like `sign` before it) and `storageNameOf`. List fields are emitted as `many: { elementNullable: false }`, and execution defaults as `{ namespace, entry, field }`. `migration plan` passes `origin` and `statements` to the planner.

### Patch Changes

- [#313](https://github.com/prisma-idb/prisma-idb/pull/313) [`629e68b`](https://github.com/prisma-idb/prisma-idb/commit/629e68b495986ef37454d6f18946a586e8f7c67d) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Report all unfilled migration backfill slots during preflight, including slots on empty stores.

- [#313](https://github.com/prisma-idb/prisma-idb/pull/313) [`a26747e`](https://github.com/prisma-idb/prisma-idb/commit/a26747e5f037a1ef8709a0a8b8cec3bd3f870a6a) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Generate record backfills and field removals in migration plans, including field data-loss warnings and explicit no-operation migrations.

- [#323](https://github.com/prisma-idb/prisma-idb/pull/323) [`3892764`](https://github.com/prisma-idb/prisma-idb/commit/38927642b78dcc278276ec9ba42887fbfe233ca3) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Document the helper that reads the emitted contract's storage hash during preflight.

- [#313](https://github.com/prisma-idb/prisma-idb/pull/313) [`82bc760`](https://github.com/prisma-idb/prisma-idb/commit/82bc760e592f4ad58cbd7eb6592bee1c4d4a276d) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Fail `prisma-idb migration preflight` when the emitted `contract.json` is not the target of the last migration. A contract change with no `migration plan` used to pass preflight, and the app then refused to open. The error names both hashes and the command to run.

- [#328](https://github.com/prisma-idb/prisma-idb/pull/328) [`75f8591`](https://github.com/prisma-idb/prisma-idb/commit/75f859119c1fefe9e1054e1e03f152d140d4ca5a) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Preserve the structured error code and explanation in migration preflight output so unfilled placeholder diagnostics include every slot name.

- [#305](https://github.com/prisma-idb/prisma-idb/pull/305) [`a27967d`](https://github.com/prisma-idb/prisma-idb/commit/a27967d50b37983ea73b7cdf407a35e5975c8eb8) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Preflight hand-authored record transforms in sequence with structural operations. Abort failed upgrades and report the original transform error.

- [#322](https://github.com/prisma-idb/prisma-idb/pull/322) [`f549768`](https://github.com/prisma-idb/prisma-idb/commit/f54976899370799e30fd9447d5cb5e9c4b6747c0) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Reject unsupported union fields in models and value objects during contract validation and record-shape construction. Errors name the owning model or value object and field.

- Updated dependencies [[`ca732f8`](https://github.com/prisma-idb/prisma-idb/commit/ca732f85663115176b2173665b58d0ff5499e663), [`0a419f0`](https://github.com/prisma-idb/prisma-idb/commit/0a419f0fd7d2e0508bd6666fb5ff118d3fc849df), [`4840683`](https://github.com/prisma-idb/prisma-idb/commit/484068399b27c5b2c3404ef1fbd5fa56cd36459e), [`ac13083`](https://github.com/prisma-idb/prisma-idb/commit/ac13083d3b9fe0493d6212d0a16626f8263aa77f), [`15f6f9a`](https://github.com/prisma-idb/prisma-idb/commit/15f6f9a365d3b7c59c26556f5a42a27d28037901), [`629e68b`](https://github.com/prisma-idb/prisma-idb/commit/629e68b495986ef37454d6f18946a586e8f7c67d), [`a26747e`](https://github.com/prisma-idb/prisma-idb/commit/a26747e5f037a1ef8709a0a8b8cec3bd3f870a6a), [`a27967d`](https://github.com/prisma-idb/prisma-idb/commit/a27967d50b37983ea73b7cdf407a35e5975c8eb8), [`f549768`](https://github.com/prisma-idb/prisma-idb/commit/f54976899370799e30fd9447d5cb5e9c4b6747c0), [`d3c16a2`](https://github.com/prisma-idb/prisma-idb/commit/d3c16a2cd8fc72c4c73a6f88032152e24c7cb5b0), [`ee9fece`](https://github.com/prisma-idb/prisma-idb/commit/ee9feceab01cc4631218e833094dbadd54b997bf), [`9c91ff5`](https://github.com/prisma-idb/prisma-idb/commit/9c91ff5d1baa1bf43541d66e0c649d712c0f93fa), [`d46f768`](https://github.com/prisma-idb/prisma-idb/commit/d46f76881756c69e6ffa835d64ed903c4b59f4cb), [`8dafeac`](https://github.com/prisma-idb/prisma-idb/commit/8dafeacf1e7d3a70d97ab4e167d9b2a0837b414f), [`3892764`](https://github.com/prisma-idb/prisma-idb/commit/38927642b78dcc278276ec9ba42887fbfe233ca3)]:
  - @prisma-idb/target-idb@0.13.0

## 0.12.0

### Patch Changes

- Updated dependencies []:
  - @prisma-idb/target-idb@0.12.0

## 0.11.0

### Patch Changes

- Updated dependencies []:
  - @prisma-idb/target-idb@0.11.0

## 0.10.0

### Minor Changes

- [#277](https://github.com/prisma-idb/prisma-idb/pull/277) [`f062370`](https://github.com/prisma-idb/prisma-idb/commit/f062370dbc0a87a54f1c80e2b2a6e7b5b1472a51) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Verify the replayed migration schema against the head contract snapshot during preflight. Fail with a readable diff on drift, or a recovery hint when the snapshot is missing, invalid, or does not match the head migration's target hash.

### Patch Changes

- Updated dependencies [[`3dcdef1`](https://github.com/prisma-idb/prisma-idb/commit/3dcdef142b02d5e246542b2cae2c7db04fefa0cb)]:
  - @prisma-idb/target-idb@0.10.0

## 0.9.1

### Patch Changes

- Updated dependencies [[`27fdc4f`](https://github.com/prisma-idb/prisma-idb/commit/27fdc4fd8a206326d7011b8ece8a04e2de7c8375)]:
  - @prisma-idb/target-idb@0.9.1

## 0.9.0

### Patch Changes

- Updated dependencies [[`e8146ff`](https://github.com/prisma-idb/prisma-idb/commit/e8146fffb0d5bbc543640ee5e5d25ad05a05e04f)]:
  - @prisma-idb/target-idb@0.9.0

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

## 0.7.0

### Minor Changes

- [#231](https://github.com/prisma-idb/prisma-idb/pull/231) [`78131cf`](https://github.com/prisma-idb/prisma-idb/commit/78131cffdb4bbb02ec91bf6a0a57bb72d193f4a2) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Adds compound primary keys and compound secondary indexes. `@@id([a, b])`, `@@unique([a, b])` and `@@index([a, b])` (PSL) and the equivalent TS-DSL `keyPath`/`IndexDef.keyPath` arrays now map directly to IndexedDB array `keyPath`s (`createObjectStore(name, { keyPath: [...] })` / `createIndex(name, [...])`). Previously `@@id([...])` was rejected with a claim that IndexedDB doesn't support compound keys, which is not true, so schemas with join tables or composite natural keys couldn't target the IDB family at all. Default compound index names join the member fields (`byUserId_effectiveFrom`-style), and schema diffing/verification and DDL emission are array-aware.

  `client-idb` builds and compares keys through shared helpers (`extractKeyFromRow`, `keyEquals`, `keyToken`), so compound keys work across `findUnique`, `update`, `delete`, `upsert`, cascades and `include()`. `keyEquals`/`keyToken` also compare `Date` and binary keys by value (including inside compound keys) rather than by reference. `CreateInput` now only makes the primary key optional when something actually fills it: a single-field `@default(autoincrement())` key (IndexedDB's key generator) or a key with its own `@default` such as `uuid()`/`cuid()`. A plain `@id` with no default, and every compound-key member without its own `@default`, is now required, since IndexedDB can't generate those keys and `create()` would otherwise fail at runtime with a `DataError`. Compound and `multiEntry` indexes are deliberately not used for single-field equality acceleration; accelerating them is left to the query planner.

  **Breaking (`client-idb`):** `getKeyPath` now throws when a model has no `storage.keyPath` instead of silently falling back to `"id"`, which used to mask malformed contracts.

  `sync-server` doesn't support compound-key models yet; `createSyncServer` now says so explicitly (and how to work around it) instead of reporting a generic "not a string keyPath" error.

### Patch Changes

- [#231](https://github.com/prisma-idb/prisma-idb/pull/231) [`efcd242`](https://github.com/prisma-idb/prisma-idb/commit/efcd242c306b51fec92926c91cb5e38dc90488ef) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `createAutoMigratingIdbClient` now applies every pending migration exactly as planned, destructive operations included. The `policy` option and the `MigrationPolicy` type are removed.

  The old default refused destructive operations at runtime, so shipping a migration that dropped a store or an index (even just to change an index definition) stopped the app from opening for every user until the app passed `onDestructive: 'allow'`. Operations outside `allowedOperationClasses` were also skipped silently while the marker still advanced, leaving the database claiming a schema it didn't have.

  The review now happens where the developer is: `prisma-idb migration plan` warns on stderr when a migration drops a store, listing each store whose records will be deleted.

- [#231](https://github.com/prisma-idb/prisma-idb/pull/231) [`dcf7f15`](https://github.com/prisma-idb/prisma-idb/commit/dcf7f159b011c6f6b1b02f3168129784c7fb1aef) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - - Running a hand-edited `migration.ts` to re-emit its artifacts now warns on stderr when the migration drops a store, like `prisma-idb migration plan` does. The warning text is exported from `@prisma-idb/target-idb/migration` as `deletedDataWarning`.
  - A migration whose marker write fails after the schema changes, for example on a quota or constraint error, now rejects with that error instead of a generic `AbortError`.

- [#231](https://github.com/prisma-idb/prisma-idb/pull/231) [`4ae58cd`](https://github.com/prisma-idb/prisma-idb/commit/4ae58cd37a2dda9a20945bbeb48414de21ec864a) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `contract emit` warnings and errors about `@idb.exclude`, and the `migration plan --space` help text, no longer point at design documents. They now say what happened and what to do in the message itself.

- Updated dependencies [[`7d0902c`](https://github.com/prisma-idb/prisma-idb/commit/7d0902ce756c7f0fcee0a073e4cb46261203860e), [`78131cf`](https://github.com/prisma-idb/prisma-idb/commit/78131cffdb4bbb02ec91bf6a0a57bb72d193f4a2), [`468fa2f`](https://github.com/prisma-idb/prisma-idb/commit/468fa2fc8a1eb36aaf5c3dd555b554da4e2ce6c0), [`2f683ae`](https://github.com/prisma-idb/prisma-idb/commit/2f683ae8b1966be22dd26cd83f9821631eb90500), [`dcf7f15`](https://github.com/prisma-idb/prisma-idb/commit/dcf7f159b011c6f6b1b02f3168129784c7fb1aef), [`80fcda1`](https://github.com/prisma-idb/prisma-idb/commit/80fcda175bc4a54c2044a4a426f05210ae62dba9)]:
  - @prisma-idb/target-idb@0.7.0

## 0.6.1

### Patch Changes

- [#229](https://github.com/prisma-idb/prisma-idb/pull/229) [`88a3b5c`](https://github.com/prisma-idb/prisma-idb/commit/88a3b5cefb16e2940fd0b3a8d017aa41f117fbd1) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Expose `prisma-idb` as the Prisma 8 IDB CLI command.

- [#229](https://github.com/prisma-idb/prisma-idb/pull/229) [`a2d2d04`](https://github.com/prisma-idb/prisma-idb/commit/a2d2d0446ea91f34b68e6113be1f251beae87db1) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Publish the Prisma 8 packages under the `@prisma-idb` scope.

- Updated dependencies [[`a2d2d04`](https://github.com/prisma-idb/prisma-idb/commit/a2d2d0446ea91f34b68e6113be1f251beae87db1)]:
  - @prisma-idb/target-idb@0.6.1

## 0.6.0

### Minor Changes

- [#215](https://github.com/prisma-idb/prisma-idb/pull/215) [`a536222`](https://github.com/prisma-idb/prisma-idb/commit/a536222379c2d16ddd66c75ae0c0e4e948ea67a0) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `migration plan` now writes each distinct contract exactly once per migrations root, in a content-addressed store at `migrations/snapshots/<storageHash>/contract.{json,d.ts}` (ADR 240), instead of a `start-contract.*`/`end-contract.*` copy inside every migration package directory. Writes are write-if-absent (contract emission is already deterministic) and go through a temp-dir-then-rename so an interrupted write can never leave a partial store entry visible under its real hash. `snapshots` is now a reserved space id — `migration plan` refuses it, and the existing-package directory scan for extension spaces (which share `migrationsDir` directly, with no `app/` subdirectory) no longer mistakes the shared store for a migration package.

  **Breaking:** any tooling reading a migration package's `end-contract.json`/`end-contract.d.ts` directly needs to resolve `migrations/snapshots/<head migration's "to" hash>/contract.json` instead. `migration plan`'s head-consistency check is also simpler now: since the file's address _is_ the hash, the only failure mode left is a missing store entry, which now fails with its own explicit error message.

### Patch Changes

- [#215](https://github.com/prisma-idb/prisma-idb/pull/215) [`a536222`](https://github.com/prisma-idb/prisma-idb/commit/a536222379c2d16ddd66c75ae0c0e4e948ea67a0) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `prisma-next-idb`'s CLI is rebuilt on `@prisma/cli-engine`'s command-definition primitives instead of a hand-rolled argument parser and output writer. The command surface is unchanged (`migration plan`, `migration contract-space`, `migration preflight`, same flags, same `--json` mode), but every command now goes through the same sink-collection and error-presentation path the engine gives every other ORM family's CLI, instead of writing to `process.stdout`/`process.stderr` directly.

- [#215](https://github.com/prisma-idb/prisma-idb/pull/215) [`a536222`](https://github.com/prisma-idb/prisma-idb/commit/a536222379c2d16ddd66c75ae0c0e4e948ea67a0) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Fixes two gaps found in review of the `@prisma/cli-engine` CLI shell:

  - `migration contract-space --out <path>` now resolves a relative path against the command's own `cwd`, matching `--contract`/`--migrations-dir` — previously it was passed straight to `writeFile` unresolved, which happened to work only because the shipped binary always has `cwd === process.cwd()`.
  - A contract-snapshot store entry that was written before its source `contract.d.ts` existed (see the existing warning) now gets `contract.d.ts` backfilled on the next `migration plan` for the same hash, instead of staying permanently `contract.json`-only.

- [#215](https://github.com/prisma-idb/prisma-idb/pull/215) [`a536222`](https://github.com/prisma-idb/prisma-idb/commit/a536222379c2d16ddd66c75ae0c0e4e948ea67a0) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Moves every package off the archived `@prisma-next/*`-scoped fork onto the packages it merged into upstream: `@prisma/orm-framework`, `@prisma/orm-postgres`, `@prisma/orm-toolchain`, and `@prisma/cli-engine`, all pinned to `8.0.0-rc.5`. This is a mechanical import-path rewrite with no behavior change on its own — the migration content-hash format (bare hex, no `sha256:` prefix) already shipped in an earlier release and is unaffected.

  Config files that consuming apps author now follow the upstream-unified `prisma.config.ts` / `prisma.config.postgres.ts` naming (replacing `prisma-next.config.ts`), matching the same `@prisma/cli-engine` envelope every other ORM family uses.

- Updated dependencies [[`a536222`](https://github.com/prisma-idb/prisma-idb/commit/a536222379c2d16ddd66c75ae0c0e4e948ea67a0)]:
  - @prisma-next-idb/target-idb@0.6.0

## 0.5.0

### Minor Changes

- [#213](https://github.com/prisma-idb/prisma-idb/pull/213) [`dc9b4ec`](https://github.com/prisma-idb/prisma-idb/commit/dc9b4eceb33e3f94898a4eae28e3f9ba3886bc09) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Closes out the three ADR 009 referential-action follow-ups: recursive (multi-hop) `onDelete` cascade, `onUpdate` referential actions (`@relation(onUpdate: ...)`, defaulting to `cascade`), and `setDefault` support backed by a new `IdbModelStorage.fieldDefaults`/`ModelDef.fieldDefaults` map of literal `@default(...)` values. `update()`/`updateAll()`/`updateCount()`/`upsert()` now enforce `cascade`/`setNull`/`setDefault`/`restrict`/`noAction` the same way delete already did, including transitive multi-hop propagation with cycle-safe recursion.

  Also adds `defineContract` validation rejecting a relation and its reciprocal both declaring the same `onDelete`/`onUpdate` kind — only one side is ever read at runtime, so a conflicting pair on the TS-DSL authoring path is now a build-time error instead of a silently-ignored declaration.

  **Breaking:** `upsert()` now requires a transaction-capable executor (`IdbRuntime`, via `createIdbClient`/`createAutoMigratingIdbClient`) unconditionally, matching `update`/`updateAll`/`deleteAll` (which already required one unconditionally). `create`/`delete` remain conditional — they only require a transaction when the write actually touches nested relations, scalar FK fields, or enforceable child relations. `upsert()` previously kept a non-atomic fallback for a bare `IdbQueryExecutor` (no `.transaction()`) — that fallback couldn't run `onUpdate` referential-action enforcement, so it's been removed rather than special-cased around. The plan-level `IdbUpsertAst` type is also removed (it was only ever produced by that fallback).

### Patch Changes

- Updated dependencies [[`dc9b4ec`](https://github.com/prisma-idb/prisma-idb/commit/dc9b4eceb33e3f94898a4eae28e3f9ba3886bc09)]:
  - @prisma-next-idb/target-idb@0.5.0

## 0.4.0

### Minor Changes

- [#211](https://github.com/prisma-idb/prisma-idb/pull/211) [`d54b62d`](https://github.com/prisma-idb/prisma-idb/commit/d54b62db76c7ff242511c0c010d5f983d9bceb25) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Add `@default(...)` and bare `@updatedAt` support to the IDB family's PSL interpreter: literal defaults, `now()`, `uuid()`/`uuid(7)`, `cuid()`, and `autoincrement()` (mapped to IndexedDB's native auto-incrementing keys). Fields with an `onCreate` default — including `temporal.updatedAt()` from the previous release — are now correctly optional in `create()`'s input type, not just the primary key.

### Patch Changes

- Updated dependencies [[`d54b62d`](https://github.com/prisma-idb/prisma-idb/commit/d54b62db76c7ff242511c0c010d5f983d9bceb25)]:
  - @prisma-next-idb/target-idb@0.4.0

## 0.3.0

### Minor Changes

- [#208](https://github.com/prisma-idb/prisma-idb/pull/208) [`88bcc88`](https://github.com/prisma-idb/prisma-idb/commit/88bcc8814bfc6b0bcbe1f6c2531382a23faba223) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `prisma-next-idb` now resolves `--contract` and `--migrations-dir` from `prisma-next.config.ts` (via `@prisma-next/config-loader`, the same loader `prisma-next contract emit` uses) instead of hardcoded `src/lib/prisma/...` paths — projects with a non-default `contract.output` or `migrations.dir` no longer need to pass those flags on every invocation.

  The command surface is also restructured to mirror `prisma-next`'s own `<group> <verb>` shape:

  - `generate-baseline` and `generate-migration` are merged into a single auto-detecting `migration plan`, which picks greenfield vs. incremental based on whether the target space already has migration packages on disk (and prints a warning if it falls back to greenfield unexpectedly).
  - `generate-contract-space` is renamed to `migration contract-space`.
  - `preflight` is renamed to `migration preflight`.

  **Breaking:** the old flat command names (`generate-baseline`, `generate-migration`, `generate-contract-space`, `preflight`) no longer exist — update any `package.json` scripts or CI invocations to the `migration <verb>` form.

### Patch Changes

- Updated dependencies [[`f91e806`](https://github.com/prisma-idb/prisma-idb/commit/f91e8066fd06d18b3e8fba51ee95116222980a32)]:
  - @prisma-next-idb/target-idb@0.3.0

## 0.2.0

### Patch Changes

- [#205](https://github.com/prisma-idb/prisma-idb/pull/205) [`fcb4aca`](https://github.com/prisma-idb/prisma-idb/commit/fcb4aca55f17b3940a6737b3588256429b62ac3c) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Improved index utilisation on FK-targets and logical conditions; ported PSL parsing and schema verification to the updated @prisma-next APIs, and fixed schema-verify reporting the dotted contract path instead of the plain store name for index-level drift issues.

- Updated dependencies []:
  - @prisma-next-idb/target-idb@0.2.0

## 0.1.2

### Patch Changes

- [#201](https://github.com/prisma-idb/prisma-idb/pull/201) [`d7b767b`](https://github.com/prisma-idb/prisma-idb/commit/d7b767b74dd113f9f8758ef7718c0272a8ddc247) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Better create operations using separate "add" plan instead of overwriting with "put", improved migration hash validation, better onDelete referential actions handling, improved auto-migration client behavior

- Updated dependencies []:
  - @prisma-next-idb/target-idb@0.1.2

## 0.1.1

### Patch Changes

- [#195](https://github.com/prisma-idb/prisma-idb/pull/195) [`52183bd`](https://github.com/prisma-idb/prisma-idb/commit/52183bdf47848eec028daae53b7328db945dbb78) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - add README files to all packages

- Updated dependencies [[`52183bd`](https://github.com/prisma-idb/prisma-idb/commit/52183bdf47848eec028daae53b7328db945dbb78)]:
  - @prisma-next-idb/target-idb@0.1.1

## 0.1.0

### Minor Changes

- Initial release of the @prisma-next-idb family — a ground-up rewrite using the Prisma extension framework with ContractSpace-driven runtime, replacing the manifest-based generator approach.

### Patch Changes

- Updated dependencies []:
  - @prisma-next-idb/target-idb@0.1.0
