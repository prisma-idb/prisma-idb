# @prisma-idb/sync-server

## 0.10.1

### Patch Changes

- Updated dependencies [[`c79ca0c`](https://github.com/prisma-idb/prisma-idb/commit/c79ca0c3fc9b0d5ec74ed8f0f23864eac7a23426), [`27adfa2`](https://github.com/prisma-idb/prisma-idb/commit/27adfa29a53f395aa6ecad23111cbaf63a6b94fd)]:
  - @prisma-idb/family-idb@0.18.1
  - @prisma-idb/target-idb@0.18.1

## 0.10.0

### Minor Changes

- [#417](https://github.com/prisma-idb/prisma-idb/pull/417) [`142b1c8`](https://github.com/prisma-idb/prisma-idb/commit/142b1c898035f68bfe0b96cc41c7e630ef021f14) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Sync validation accepts `Infinity` and `-Infinity` in `Float` keys, records and list elements, and rejects `NaN`.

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

- [#515](https://github.com/prisma-idb/prisma-idb/pull/515) [`8574aa6`](https://github.com/prisma-idb/prisma-idb/commit/8574aa6896c1e2ba33fdb212d9dbfd1915cd50b5) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `createSyncServer` now checks `rootModel` against the contract types, so a wrong root model is a type error instead of a startup error.

  - With emitted contract types, `rootModel` must name a model in both the server contract and the client contract. A misspelled name, or a model that exists only on the server, no longer compiles.
  - Contracts typed as the plain `Contract` or `SyncServerContract` still accept any string, and the startup check still throws for an unknown root model.
  - `SyncServer` now takes the client contract type as an optional type parameter, so code that receives a sync server can read its client model names.
  - New exported types `SyncModelName`, `SyncFieldName`, `SyncRootModelName` and `SyncModelsOf` give the model and field names of a contract type.

### Patch Changes

- [#432](https://github.com/prisma-idb/prisma-idb/pull/432) [`0b8bba2`](https://github.com/prisma-idb/prisma-idb/commit/0b8bba21b19826062fd2944a784cde07ec098112) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Numeric tenant keys match their string scope keys, and a PostgreSQL `float4` key keeps the exact value the client stores.

  - **Scope keys.** A numeric root key matches the scope string that spells it, so key `7` matches scope `"7"`.
  - **Pull.** The server restores numeric keys from changelog text before it reads records, and sends numbers so IndexedDB can apply creates, updates and deletes. A `float4` primary key and the foreign keys that reference it carry the same exact value in pulled and rejected-push records.
  - **Push.** The server rejects a `float4` primary key that PostgreSQL would round. For a finite key that would round to another `float4` value, a rejected push returns `record: null`. The client then removes its rejected local key, and the server doesn't read or change the rounded row.
  - **Upgrade: changelog keys.** Existing entries work when they use the canonical string for the stored key. Pull skips a legacy `float4` entry whose recorded key would round, such as `"0.1"`, and advances the cursor. Before you upgrade, reconcile these keys against PostgreSQL and correct the stored scope keys of affected `float4` roots.
  - **Upgrade: clients already past them.** Reconcile the affected IndexedDB rows and foreign keys from current server data, or rebuild those clients from a corrected history.
  - **PostgreSQL setting.** Keep `extra_float_digits` at 1 or higher.

- [#430](https://github.com/prisma-idb/prisma-idb/pull/430) [`c417c0c`](https://github.com/prisma-idb/prisma-idb/commit/c417c0c3bf1c248929a0a15047e0943b4bb7b673) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `createSqlSyncAdapter` and `createSqlSync` now require a PostgreSQL contract and throw at startup for other targets. The adapter uses PostgreSQL's public schema, codecs and transaction locks.

- [#428](https://github.com/prisma-idb/prisma-idb/pull/428) [`2f3e771`](https://github.com/prisma-idb/prisma-idb/commit/2f3e771dbf46a78dddba28de6cb1e59b0090b69a) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - A synced model whose primary key is mapped to another column, such as `id String @id @map("user_id")`, now syncs. `sqlGetKeyField` returned the column name, so push and pull looked the key up under `user_id` in records and ORM queries that use the field name `id`. It now returns the field name.

  The sync server checks the key resolver for every synced model at startup. Unsupported compound keys fail when the server is created, and the error says to exclude the model from the client contract, or, for the sync root model, to give it a single-field primary key.

- [#429](https://github.com/prisma-idb/prisma-idb/pull/429) [`1742b9c`](https://github.com/prisma-idb/prisma-idb/commit/1742b9c819b4512effa8f9e6f398e3422f1c78d4) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - A one-to-one relation that owns its foreign key, such as `UserProfile.user` with `userId String @unique`, now carries sync ownership to the root. Before, only many-to-one relations did, so such a model had no path to the root and `createSyncServer` refused the schema. The owning side is the one whose SQL table declares the foreign key.

- [#429](https://github.com/prisma-idb/prisma-idb/pull/429) [`ab4ab49`](https://github.com/prisma-idb/prisma-idb/commit/ab4ab493be00cd4c2b2fed93a4ce6737d32fd2e7) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Sync now refuses an ownership relation that joins its parent on a column other than the parent's primary key, for every operation and for pulls. Before, `validatePush` refused it only for creates and updates. The SQL adapter's ownership walk reads each parent by primary key using the foreign key's value, so a delete or a pull through such a join could authorize the wrong row when you used the adapter with your own check or server. (`createSqlSyncAdapter` already refused such a contract at startup when you passed it a `syncServer`.)

  `validatePush` and `buildPullQueries` now throw `Unsupported tenant parent join "Profile.user": expected a single-field FK to the parent's key.` for such a relation. The SQL adapter's `applyPushEvent`, `resolvePullRecord`, pull and push reconciliation throw it before they walk ownership, even when you pass your own check or server. `applyPushEvent` still returns `KEYPATH_VALIDATION_FAILURE` first when the event's key differs from the check's key. To fix the error, make the relation reference the parent's single-field primary key.

- [#407](https://github.com/prisma-idb/prisma-idb/pull/407) [`c27c2e6`](https://github.com/prisma-idb/prisma-idb/commit/c27c2e6da96ecd3daeaff87ad8fc35c4e9ce872a) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - The server validators accept PostgreSQL timestamps stored without a time zone and represented as JavaScript `Date` values, including list elements.
- Updated dependencies [[`c20ef69`](https://github.com/prisma-idb/prisma-idb/commit/c20ef6934e570fc7f99cf28f9728b167f7dd4fc3), [`ea12f85`](https://github.com/prisma-idb/prisma-idb/commit/ea12f851c39ebbbc4b0ae6ea4ec35834a138cdda), [`a704570`](https://github.com/prisma-idb/prisma-idb/commit/a7045700eddf6b4341b42dccbc60d0d622984c65), [`9e86b31`](https://github.com/prisma-idb/prisma-idb/commit/9e86b31bd00a598266681f0a23d824cd289a2403), [`fb4b41b`](https://github.com/prisma-idb/prisma-idb/commit/fb4b41b9a17c061da674ae35ebe7a4a1da6ed5ac), [`8002946`](https://github.com/prisma-idb/prisma-idb/commit/8002946a5c744528156003c0a8baa5c7fd7f7ec0), [`f50b91a`](https://github.com/prisma-idb/prisma-idb/commit/f50b91a5681688ba795951a6d2a412e0735b24a0), [`2c1d478`](https://github.com/prisma-idb/prisma-idb/commit/2c1d4786000aa425e7142af24c93ea97c37f23de), [`404a816`](https://github.com/prisma-idb/prisma-idb/commit/404a8168729072d1de68ffe5593b39634961549d), [`142b1c8`](https://github.com/prisma-idb/prisma-idb/commit/142b1c898035f68bfe0b96cc41c7e630ef021f14), [`587cdff`](https://github.com/prisma-idb/prisma-idb/commit/587cdff582b6b4580d3bb1c072375266858e7185), [`66da188`](https://github.com/prisma-idb/prisma-idb/commit/66da18849081b7cb6ca5fb98b010d551eaf69d7a), [`ef8bf29`](https://github.com/prisma-idb/prisma-idb/commit/ef8bf29bfe1363ba83d6f4469967fc373a127c4b), [`b4495c5`](https://github.com/prisma-idb/prisma-idb/commit/b4495c5285b83d8b116563c72246d9d05e3e513b), [`7efb344`](https://github.com/prisma-idb/prisma-idb/commit/7efb3447687f8bf3cda95225ceb4073432929921), [`24ce30b`](https://github.com/prisma-idb/prisma-idb/commit/24ce30b17656090d1233f83ee749ea2837290e6f), [`05fb7d2`](https://github.com/prisma-idb/prisma-idb/commit/05fb7d2bf717c258fd847630ce2f002c0ea4a2d5), [`2807f86`](https://github.com/prisma-idb/prisma-idb/commit/2807f86a9bbb583f697b2baf49a77b9f655e4af6), [`5697d8c`](https://github.com/prisma-idb/prisma-idb/commit/5697d8cea94c49a2e782d3272c660c38e3e17b04), [`e6a8db4`](https://github.com/prisma-idb/prisma-idb/commit/e6a8db43470c1023a3ae77a94e12d8341fd64d7d), [`d5e1761`](https://github.com/prisma-idb/prisma-idb/commit/d5e176191e3d219451e981af380ce07ba3cb0d4a), [`bb4d7ca`](https://github.com/prisma-idb/prisma-idb/commit/bb4d7cad664889834cc32e73e91e4a447ef45dd1), [`4adbabb`](https://github.com/prisma-idb/prisma-idb/commit/4adbabb2e7e34e19f1e00ae442d8ce73673a156f), [`359c4dc`](https://github.com/prisma-idb/prisma-idb/commit/359c4dcc7707df1333b2e0a5aa025845e75f5432), [`c1e8a0e`](https://github.com/prisma-idb/prisma-idb/commit/c1e8a0e1e4b1fe136483679d87544fbe0c0b86c5), [`aa11e3d`](https://github.com/prisma-idb/prisma-idb/commit/aa11e3d252496e5ee39fd8d3301916d90c5a0cff), [`8481a35`](https://github.com/prisma-idb/prisma-idb/commit/8481a35328fd03b9d4b1703c51ec40b4ec47a5af), [`94af73f`](https://github.com/prisma-idb/prisma-idb/commit/94af73f643ec9a6ca730a28c3a78a0b98f95574b), [`002bac9`](https://github.com/prisma-idb/prisma-idb/commit/002bac9d8d7f39e7006acbaf833f9e8b3729fb74), [`c2d4de8`](https://github.com/prisma-idb/prisma-idb/commit/c2d4de852304b250ab6cb54d03d2596272d84781), [`34d8322`](https://github.com/prisma-idb/prisma-idb/commit/34d83229dfa7b2a909a92b2e4d8066f2930d7edf), [`c59e1f7`](https://github.com/prisma-idb/prisma-idb/commit/c59e1f74e33e900590a753743ca26f937ae970c8), [`6a7d5be`](https://github.com/prisma-idb/prisma-idb/commit/6a7d5be680115ac8621ad8446df24791f7342516), [`c27c2e6`](https://github.com/prisma-idb/prisma-idb/commit/c27c2e6da96ecd3daeaff87ad8fc35c4e9ce872a), [`f50b91a`](https://github.com/prisma-idb/prisma-idb/commit/f50b91a5681688ba795951a6d2a412e0735b24a0), [`7518756`](https://github.com/prisma-idb/prisma-idb/commit/7518756731f3af86e33602fcea3615bc654818d8), [`d0ac2ab`](https://github.com/prisma-idb/prisma-idb/commit/d0ac2aba3bfbf3d680c63d2cb89dd98f348754cf)]:
  - @prisma-idb/family-idb@0.18.0
  - @prisma-idb/target-idb@0.18.0

## 0.9.2

### Patch Changes

- [#393](https://github.com/prisma-idb/prisma-idb/pull/393) [`d1757bf`](https://github.com/prisma-idb/prisma-idb/commit/d1757bfe4e06fac85980a0afdc750116701ebdd8) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Attach the original error as `cause` when `createSyncServer` rejects a record validator and when contract publication fails and cannot be restored. Remove unused assignments, including one line in the generated client's push handler. Behavior is otherwise unchanged.
- Updated dependencies [[`d1757bf`](https://github.com/prisma-idb/prisma-idb/commit/d1757bfe4e06fac85980a0afdc750116701ebdd8)]:
  - @prisma-idb/family-idb@0.17.0
  - @prisma-idb/target-idb@0.17.0

## 0.9.1

### Patch Changes

- Updated dependencies [[`6e7ff35`](https://github.com/prisma-idb/prisma-idb/commit/6e7ff3584887e1056715ea9a40f47ad9cb84221d)]:
  - @prisma-idb/target-idb@0.16.1
  - @prisma-idb/family-idb@0.16.1

## 0.9.0

### Minor Changes

- [#375](https://github.com/prisma-idb/prisma-idb/pull/375) [`f1d3134`](https://github.com/prisma-idb/prisma-idb/commit/f1d31345542f3a67eb7785592bdcf38ed14c23e9) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Document typed Postgres contract emission through `prisma-idb contract emit`. Import the emitted `.runtime.ts` module directly for sync setup without casting JSON to the generated contract type. Release with the companion sync packages' breaking transport update.

### Patch Changes

- Updated dependencies [[`f1d3134`](https://github.com/prisma-idb/prisma-idb/commit/f1d31345542f3a67eb7785592bdcf38ed14c23e9), [`e73e50a`](https://github.com/prisma-idb/prisma-idb/commit/e73e50ad12a97c63413b67a69772d7523e33bf4a)]:
  - @prisma-idb/family-idb@0.16.0
  - @prisma-idb/target-idb@0.16.0

## 0.8.4

### Patch Changes

- Updated dependencies []:
  - @prisma-idb/target-idb@0.15.1
  - @prisma-idb/family-idb@0.15.1

## 0.8.3

### Patch Changes

- Updated dependencies []:
  - @prisma-idb/target-idb@0.15.0
  - @prisma-idb/family-idb@0.15.0

## 0.8.2

### Patch Changes

- Updated dependencies []:
  - @prisma-idb/target-idb@0.14.1
  - @prisma-idb/family-idb@0.14.1

## 0.8.1

### Patch Changes

- Updated dependencies [[`8e55655`](https://github.com/prisma-idb/prisma-idb/commit/8e55655354a504f8b1458c09f909317fc41281f1), [`0154b39`](https://github.com/prisma-idb/prisma-idb/commit/0154b39c3e4f8795f5d96f9fd17d99b66e1586a4), [`38db64a`](https://github.com/prisma-idb/prisma-idb/commit/38db64a4e0b004237e7672cb1f554669b74a1e92), [`3a15a46`](https://github.com/prisma-idb/prisma-idb/commit/3a15a466cb061de91222b510c57ec1893164368b), [`8940fdf`](https://github.com/prisma-idb/prisma-idb/commit/8940fdfff30365f56de0e1415557a75950dba065), [`f18d6f5`](https://github.com/prisma-idb/prisma-idb/commit/f18d6f55b5d970bad89682fe3fc7292cf07f76ef), [`017de3f`](https://github.com/prisma-idb/prisma-idb/commit/017de3f426b5b5c2f66765256b98d8ea36b5c594), [`fb889c7`](https://github.com/prisma-idb/prisma-idb/commit/fb889c72e65a0b657019de41161fddb3c27e650f), [`1c72afe`](https://github.com/prisma-idb/prisma-idb/commit/1c72afe900a07a13fecdc0e0e8b8f0f0f077f825), [`a92b2f7`](https://github.com/prisma-idb/prisma-idb/commit/a92b2f709e3823efb88dd7e1b65bfbf36ad48fb1), [`1bebea5`](https://github.com/prisma-idb/prisma-idb/commit/1bebea51f01e9f8b3e56c0773d03764c4bb12806), [`1bebea5`](https://github.com/prisma-idb/prisma-idb/commit/1bebea51f01e9f8b3e56c0773d03764c4bb12806), [`92d62c5`](https://github.com/prisma-idb/prisma-idb/commit/92d62c5c869303423185fd1a94a10fbbb33399d0), [`b92a313`](https://github.com/prisma-idb/prisma-idb/commit/b92a3134c7243b1bcbb58756fe8b657e529f899e)]:
  - @prisma-idb/family-idb@0.14.0
  - @prisma-idb/target-idb@0.14.0

## 0.8.0

### Minor Changes

- [#346](https://github.com/prisma-idb/prisma-idb/pull/346) [`ca732f8`](https://github.com/prisma-idb/prisma-idb/commit/ca732f85663115176b2173665b58d0ff5499e663) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Build on Prisma 8 `8.0.0-rc.18`. `sqlContractWithSync` creates the PSL binder and passes the target's default namespace. The Postgres sync config declares its `DateTime` constructor by codec only, because contract columns store a data type instead of a native type.

- [#326](https://github.com/prisma-idb/prisma-idb/pull/326) [`1304429`](https://github.com/prisma-idb/prisma-idb/commit/130442951ef302e18259e595847ee7a7887d741e) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Add `SyncServer.projectRecord(model, row)` to copy only top-level client-contract fields. The method preserves native values and throws for models absent from the client contract.

- [#313](https://github.com/prisma-idb/prisma-idb/pull/313) [`4840683`](https://github.com/prisma-idb/prisma-idb/commit/484068399b27c5b2c3404ef1fbd5fa56cd36459e) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Expose `SyncServer.clientStorageHash` from the emitted client contract so adapters can check whether a client is on the same contract.

- [#303](https://github.com/prisma-idb/prisma-idb/pull/303) [`0202333`](https://github.com/prisma-idb/prisma-idb/commit/020233367b702ea86103a4d7b0a5313185c87b72) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Add automatic tenant parent checks so adapters can reject creates and updates that reference another user's rows. Reads and deletes retain access through any matching ownership path.

### Patch Changes

- Updated dependencies [[`629e68b`](https://github.com/prisma-idb/prisma-idb/commit/629e68b495986ef37454d6f18946a586e8f7c67d), [`a26747e`](https://github.com/prisma-idb/prisma-idb/commit/a26747e5f037a1ef8709a0a8b8cec3bd3f870a6a), [`3892764`](https://github.com/prisma-idb/prisma-idb/commit/38927642b78dcc278276ec9ba42887fbfe233ca3), [`82bc760`](https://github.com/prisma-idb/prisma-idb/commit/82bc760e592f4ad58cbd7eb6592bee1c4d4a276d), [`75f8591`](https://github.com/prisma-idb/prisma-idb/commit/75f859119c1fefe9e1054e1e03f152d140d4ca5a), [`a27967d`](https://github.com/prisma-idb/prisma-idb/commit/a27967d50b37983ea73b7cdf407a35e5975c8eb8), [`f549768`](https://github.com/prisma-idb/prisma-idb/commit/f54976899370799e30fd9447d5cb5e9c4b6747c0), [`ee9fece`](https://github.com/prisma-idb/prisma-idb/commit/ee9feceab01cc4631218e833094dbadd54b997bf), [`e4c317d`](https://github.com/prisma-idb/prisma-idb/commit/e4c317dfe5523909c721eeaa64d0c2254f13e084), [`ca732f8`](https://github.com/prisma-idb/prisma-idb/commit/ca732f85663115176b2173665b58d0ff5499e663), [`ca732f8`](https://github.com/prisma-idb/prisma-idb/commit/ca732f85663115176b2173665b58d0ff5499e663), [`0a419f0`](https://github.com/prisma-idb/prisma-idb/commit/0a419f0fd7d2e0508bd6666fb5ff118d3fc849df), [`4840683`](https://github.com/prisma-idb/prisma-idb/commit/484068399b27c5b2c3404ef1fbd5fa56cd36459e), [`ac13083`](https://github.com/prisma-idb/prisma-idb/commit/ac13083d3b9fe0493d6212d0a16626f8263aa77f), [`15f6f9a`](https://github.com/prisma-idb/prisma-idb/commit/15f6f9a365d3b7c59c26556f5a42a27d28037901), [`629e68b`](https://github.com/prisma-idb/prisma-idb/commit/629e68b495986ef37454d6f18946a586e8f7c67d), [`a26747e`](https://github.com/prisma-idb/prisma-idb/commit/a26747e5f037a1ef8709a0a8b8cec3bd3f870a6a), [`a27967d`](https://github.com/prisma-idb/prisma-idb/commit/a27967d50b37983ea73b7cdf407a35e5975c8eb8), [`f549768`](https://github.com/prisma-idb/prisma-idb/commit/f54976899370799e30fd9447d5cb5e9c4b6747c0), [`d3c16a2`](https://github.com/prisma-idb/prisma-idb/commit/d3c16a2cd8fc72c4c73a6f88032152e24c7cb5b0), [`ee9fece`](https://github.com/prisma-idb/prisma-idb/commit/ee9feceab01cc4631218e833094dbadd54b997bf), [`9c91ff5`](https://github.com/prisma-idb/prisma-idb/commit/9c91ff5d1baa1bf43541d66e0c649d712c0f93fa), [`d46f768`](https://github.com/prisma-idb/prisma-idb/commit/d46f76881756c69e6ffa835d64ed903c4b59f4cb), [`8dafeac`](https://github.com/prisma-idb/prisma-idb/commit/8dafeacf1e7d3a70d97ab4e167d9b2a0837b414f), [`3892764`](https://github.com/prisma-idb/prisma-idb/commit/38927642b78dcc278276ec9ba42887fbfe233ca3)]:
  - @prisma-idb/family-idb@0.13.0
  - @prisma-idb/target-idb@0.13.0

## 0.7.2

### Patch Changes

- Updated dependencies []:
  - @prisma-idb/target-idb@0.12.0
  - @prisma-idb/family-idb@0.12.0

## 0.7.1

### Patch Changes

- Updated dependencies []:
  - @prisma-idb/target-idb@0.11.0
  - @prisma-idb/family-idb@0.11.0

## 0.7.0

### Minor Changes

- [#277](https://github.com/prisma-idb/prisma-idb/pull/277) [`c1f6605`](https://github.com/prisma-idb/prisma-idb/commit/c1f6605f16647d86ee696bf90c77a66b6358d6b4) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Breaking: `SyncPushEvent` replaces the optional `wirePayload` with a required `wireKey`, the record's primary key in its JSON wire form. The ownership check uses it, and a call to `validatePush` without it is now a type error. Pass `wireKey: payload[keyField]` when your keys are strings.

### Patch Changes

- Updated dependencies [[`f062370`](https://github.com/prisma-idb/prisma-idb/commit/f062370dbc0a87a54f1c80e2b2a6e7b5b1472a51), [`3dcdef1`](https://github.com/prisma-idb/prisma-idb/commit/3dcdef142b02d5e246542b2cae2c7db04fefa0cb)]:
  - @prisma-idb/family-idb@0.10.0
  - @prisma-idb/target-idb@0.10.0

## 0.6.2

### Patch Changes

- Updated dependencies [[`27fdc4f`](https://github.com/prisma-idb/prisma-idb/commit/27fdc4fd8a206326d7011b8ece8a04e2de7c8375)]:
  - @prisma-idb/target-idb@0.9.1
  - @prisma-idb/family-idb@0.9.1

## 0.6.1

### Patch Changes

- [#249](https://github.com/prisma-idb/prisma-idb/pull/249) [`b2e3619`](https://github.com/prisma-idb/prisma-idb/commit/b2e3619e49417e3cdf23528bc3cfda6d44c9f7d5) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Internal cleanup of `validatePush` with no behavior change: the per-event key, record and ownership checks read as one short function, and the repeated validation-failure results are built once.

## 0.6.0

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
  - @prisma-idb/family-idb@0.9.0

## 0.5.0

### Minor Changes

- [#240](https://github.com/prisma-idb/prisma-idb/pull/240) [`44b605f`](https://github.com/prisma-idb/prisma-idb/commit/44b605fb9c04373e43e3366dc538737646f2a624) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - The synthetic `Changelog` model now uses a UUID v7 id (`String @id @default(uuid(7))`) instead of an integer autoincrement. Ids sort correctly as plain strings, so the pull cursor stays an opaque string and no numeric comparison is needed. This changes the `Changelog` table: regenerate the contract and migrate (or recreate) any existing `Changelog` table, and reset stored pull cursors, which were integers.

## 0.4.0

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
  - @prisma-idb/family-idb@0.8.0

## 0.3.2

### Patch Changes

- [#231](https://github.com/prisma-idb/prisma-idb/pull/231) [`78131cf`](https://github.com/prisma-idb/prisma-idb/commit/78131cffdb4bbb02ec91bf6a0a57bb72d193f4a2) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Adds compound primary keys and compound secondary indexes. `@@id([a, b])`, `@@unique([a, b])` and `@@index([a, b])` (PSL) and the equivalent TS-DSL `keyPath`/`IndexDef.keyPath` arrays now map directly to IndexedDB array `keyPath`s (`createObjectStore(name, { keyPath: [...] })` / `createIndex(name, [...])`). Previously `@@id([...])` was rejected with a claim that IndexedDB doesn't support compound keys, which is not true, so schemas with join tables or composite natural keys couldn't target the IDB family at all. Default compound index names join the member fields (`byUserId_effectiveFrom`-style), and schema diffing/verification and DDL emission are array-aware.

  `client-idb` builds and compares keys through shared helpers (`extractKeyFromRow`, `keyEquals`, `keyToken`), so compound keys work across `findUnique`, `update`, `delete`, `upsert`, cascades and `include()`. `keyEquals`/`keyToken` also compare `Date` and binary keys by value (including inside compound keys) rather than by reference. `CreateInput` now only makes the primary key optional when something actually fills it: a single-field `@default(autoincrement())` key (IndexedDB's key generator) or a key with its own `@default` such as `uuid()`/`cuid()`. A plain `@id` with no default, and every compound-key member without its own `@default`, is now required, since IndexedDB can't generate those keys and `create()` would otherwise fail at runtime with a `DataError`. Compound and `multiEntry` indexes are deliberately not used for single-field equality acceleration; accelerating them is left to the query planner.

  **Breaking (`client-idb`):** `getKeyPath` now throws when a model has no `storage.keyPath` instead of silently falling back to `"id"`, which used to mask malformed contracts.

  `sync-server` doesn't support compound-key models yet; `createSyncServer` now says so explicitly (and how to work around it) instead of reporting a generic "not a string keyPath" error.

- Updated dependencies [[`efcd242`](https://github.com/prisma-idb/prisma-idb/commit/efcd242c306b51fec92926c91cb5e38dc90488ef), [`78131cf`](https://github.com/prisma-idb/prisma-idb/commit/78131cffdb4bbb02ec91bf6a0a57bb72d193f4a2), [`dcf7f15`](https://github.com/prisma-idb/prisma-idb/commit/dcf7f159b011c6f6b1b02f3168129784c7fb1aef), [`4ae58cd`](https://github.com/prisma-idb/prisma-idb/commit/4ae58cd37a2dda9a20945bbeb48414de21ec864a)]:
  - @prisma-idb/family-idb@0.7.0

## 0.3.1

### Patch Changes

- [#229](https://github.com/prisma-idb/prisma-idb/pull/229) [`a2d2d04`](https://github.com/prisma-idb/prisma-idb/commit/a2d2d0446ea91f34b68e6113be1f251beae87db1) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Publish the Prisma 8 packages under the `@prisma-idb` scope.

- Updated dependencies [[`88a3b5c`](https://github.com/prisma-idb/prisma-idb/commit/88a3b5cefb16e2940fd0b3a8d017aa41f117fbd1), [`a2d2d04`](https://github.com/prisma-idb/prisma-idb/commit/a2d2d0446ea91f34b68e6113be1f251beae87db1)]:
  - @prisma-idb/family-idb@0.6.1

## 0.3.0

### Minor Changes

- [#227](https://github.com/prisma-idb/prisma-idb/pull/227) [`46376ac`](https://github.com/prisma-idb/prisma-idb/commit/46376acf221ca837f0caadf616c45c285a2dc16a) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Replace `writeSqlSchemaWithSync` with `sqlContractWithSync`, a file-free version of the same transform: it decomposes the SQL family's `prismaContract()` into its component parts and substitutes an in-memory `load()`, so the sync `Changelog` model can be injected into a real server schema without ever writing a generated `.prisma` file to disk (see [prisma/orm#30115](https://github.com/prisma/orm/issues/30115)). It needs the core `defineConfig` wired by hand rather than a target's convenience wrapper (which only accepts a schema path for `contract`) — see the README for the full example.

  Also adds `@prisma-next-idb/sync-server/postgres`, a `defineConfig({ schema, output?, db?, migrations? })` facade that hides that wiring for the common Postgres case — mirroring the pattern `@prisma/orm-postgres/config` itself uses.

  **Breaking:** `writeSqlSchemaWithSync` is removed. Pre-1.0, so this ships as a minor bump rather than major.

  **Migration note:** if your `schema.prisma` still has a hand-authored `Changelog` model or `ChangeOperation` enum from before either helper existed, delete them — `sqlContractWithSync`/`@prisma-next-idb/sync-server/postgres` append both, and leaving your own declarations in place produces duplicate PSL declarations that fail contract generation.

## 0.2.3

### Patch Changes

- [#215](https://github.com/prisma-idb/prisma-idb/pull/215) [`a536222`](https://github.com/prisma-idb/prisma-idb/commit/a536222379c2d16ddd66c75ae0c0e4e948ea67a0) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Moves every package off the archived `@prisma-next/*`-scoped fork onto the packages it merged into upstream: `@prisma/orm-framework`, `@prisma/orm-postgres`, `@prisma/orm-toolchain`, and `@prisma/cli-engine`, all pinned to `8.0.0-rc.5`. This is a mechanical import-path rewrite with no behavior change on its own — the migration content-hash format (bare hex, no `sha256:` prefix) already shipped in an earlier release and is unaffected.

  Config files that consuming apps author now follow the upstream-unified `prisma.config.ts` / `prisma.config.postgres.ts` naming (replacing `prisma-next.config.ts`), matching the same `@prisma/cli-engine` envelope every other ORM family uses.

- Updated dependencies [[`a536222`](https://github.com/prisma-idb/prisma-idb/commit/a536222379c2d16ddd66c75ae0c0e4e948ea67a0), [`a536222`](https://github.com/prisma-idb/prisma-idb/commit/a536222379c2d16ddd66c75ae0c0e4e948ea67a0), [`a536222`](https://github.com/prisma-idb/prisma-idb/commit/a536222379c2d16ddd66c75ae0c0e4e948ea67a0), [`a536222`](https://github.com/prisma-idb/prisma-idb/commit/a536222379c2d16ddd66c75ae0c0e4e948ea67a0)]:
  - @prisma-next-idb/family-idb@0.6.0

## 0.2.2

### Patch Changes

- Updated dependencies [[`dc9b4ec`](https://github.com/prisma-idb/prisma-idb/commit/dc9b4eceb33e3f94898a4eae28e3f9ba3886bc09)]:
  - @prisma-next-idb/family-idb@0.5.0

## 0.2.1

### Patch Changes

- Updated dependencies [[`d54b62d`](https://github.com/prisma-idb/prisma-idb/commit/d54b62db76c7ff242511c0c010d5f983d9bceb25)]:
  - @prisma-next-idb/family-idb@0.4.0

## 0.2.0

### Minor Changes

- [#208](https://github.com/prisma-idb/prisma-idb/pull/208) [`88bcc88`](https://github.com/prisma-idb/prisma-idb/commit/88bcc8814bfc6b0bcbe1f6c2531382a23faba223) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Initial release. Server-side sync ownership DAG (ADR 014): given a `rootModel`, builds an authorization graph from the contract's relations at startup, then resolves per-record ownership checks for push validation and pull scoping. Transport- and storage-agnostic — `validatePush`/`buildPullQueries` return descriptions of what to check, and the caller executes them. Family-agnostic aside from one pluggable primary-key resolution point (`getKeyField`), defaulting to IDB's shape.

### Patch Changes

- Updated dependencies [[`88bcc88`](https://github.com/prisma-idb/prisma-idb/commit/88bcc8814bfc6b0bcbe1f6c2531382a23faba223)]:
  - @prisma-next-idb/family-idb@0.3.0
