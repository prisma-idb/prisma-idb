# @prisma-idb/sync-server-sql

## 0.12.1

### Patch Changes

- Updated dependencies [[`be0c935`](https://github.com/prisma-idb/prisma-idb/commit/be0c935c0102fc0a7ead00a7929a84f0ca617670), [`bddc7cf`](https://github.com/prisma-idb/prisma-idb/commit/bddc7cfa8e895e3e86fb1768336aba1e6cb15215), [`c79ca0c`](https://github.com/prisma-idb/prisma-idb/commit/c79ca0c3fc9b0d5ec74ed8f0f23864eac7a23426), [`27adfa2`](https://github.com/prisma-idb/prisma-idb/commit/27adfa29a53f395aa6ecad23111cbaf63a6b94fd)]:
  - @prisma-idb/sync-extension-idb@0.14.1
  - @prisma-idb/target-idb@0.18.1
  - @prisma-idb/sync-server@0.10.1

## 0.12.0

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

- [#398](https://github.com/prisma-idb/prisma-idb/pull/398) [`d5e1761`](https://github.com/prisma-idb/prisma-idb/commit/d5e176191e3d219451e981af380ce07ba3cb0d4a) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Follow the API changes Prisma made up to `8.0.0-rc.24`.

  - IDB codecs follow the new codec model: each data type reads and spells its own JSON form, and `codecValueToJson` and `codecValueFromJson` from `@prisma-idb/target-idb/runtime` replace a codec's `encodeJson` and `decodeJson`.
  - Value objects live in storage, as Prisma now stores them. `decodeJsonRecord` takes the whole contract instead of its domain.
  - The CLI migration runner refuses with `MIGRATION.IDB_CLI_UNSUPPORTED`, replacing `IDB-RUNNER-CLI-UNSUPPORTED`.
  - The Postgres sync config uses Prisma's own `DateTime`, which is now `timestamptz(3)` read as a JavaScript `Date`. An existing server database needs a one-time migration of each `DateTime` column to `timestamptz(3)`; see "Upgrade a database created before 0.10" in the sync server docs. The injected `Changelog.id` uses `@onCreate(uuid(7))`, because SQL `@default` now sets database defaults only.
  - Postgres clients take `contract: contractFromJson<Contract>(json)` in place of `contractJson`.

- [#427](https://github.com/prisma-idb/prisma-idb/pull/427) [`b9ca13e`](https://github.com/prisma-idb/prisma-idb/commit/b9ca13ea8a196e34314d62498dafb07e7dcb46de) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Pass the top-level SQL client to `pull` and `resolvePullRecord`. A custom client must open a top-level transaction and honor `{ isolationLevel: "RepeatableRead" }`. A Prisma transaction scope cannot open the required snapshot.

  A pull now reads its changelog page, the rows and their ownership chains in one transaction, at `REPEATABLE READ` on PostgreSQL. Custom pulls through `resolvePullRecord` and records returned with rejected pushes use the same isolation. Before, each read was a separate statement, so a write committed during the pull could pair a row with an ownership graph that never existed at the same time.

  The reads in that transaction run one after another, and hold one connection for the page. The number of queries grows with the page size and the number of ownership hops. The default page size is 50. Lower `pullLimit` (or `limit`) if pages are slow or you have a small connection pool.

- [#430](https://github.com/prisma-idb/prisma-idb/pull/430) [`c417c0c`](https://github.com/prisma-idb/prisma-idb/commit/c417c0c3bf1c248929a0a15047e0943b4bb7b673) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `createSqlSyncAdapter` and `createSqlSync` now require a PostgreSQL contract and throw at startup for other targets. The adapter uses PostgreSQL's public schema, codecs and transaction locks.

- [#517](https://github.com/prisma-idb/prisma-idb/pull/517) [`3bb54d3`](https://github.com/prisma-idb/prisma-idb/commit/3bb54d3fb05b43e723ee0905d86e6ec62166ffc5) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `createSqlSync` and `createSqlSyncAdapter` now check `writePolicies` against the contract types, and `createSqlSync` also checks `rootModel`.

  - With emitted contract types, each `writePolicies` key must be a model in the client contract, and each `writableFields` entry must be a field of that model. In an inline object, a misspelled name no longer compiles. A model that exists only on the server also fails in `createSqlSync`, and in `createSqlSyncAdapter` when you pass a typed client `syncServer`.
  - `createSqlSync` requires `rootModel` to name a model in both contracts.
  - `createSqlSyncAdapter` reads the client contract type from `syncServer`. Without `syncServer`, policies use the server contract's names.
  - If you declare policies in a separate variable, add `satisfies ModelWritePolicies<typeof clientContract>` to the declaration. TypeScript doesn't check extra keys on a separate variable otherwise. A policy annotated as `ModelWritePolicy` now fails to compile against a typed contract, because its fields widen to `string`; use `satisfies` instead of the annotation.
  - Contracts typed as the plain `SyncServerContract` still accept any string. Adapter construction still throws when a policy names a model absent from the server contract, or lists a `writableFields` entry that is not a field of its model.

### Patch Changes

- [#434](https://github.com/prisma-idb/prisma-idb/pull/434) [`9076d17`](https://github.com/prisma-idb/prisma-idb/commit/9076d1704286c734975ca685adfcfcf959def635) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `createSqlSync` sends non-finite PostgreSQL `Float` values as exact text on the sync wire, and refuses overflowing JSON number literals.

  - **Wire form.** Fields, keys and list members use `"Infinity"`, `"-Infinity"` and `"NaN"` for non-finite values. Finite values stay JSON numbers.
  - **Refused input.** The server refuses a JSON number literal that overflows to infinity, and numeric strings such as `"5"`, before validation or a changelog write.
  - **Upgrade order.** Deploy this server change and upgrade every pulling client to a version that accepts Float infinities before you write them to synced fields. Older clients reject these rows and permanently advance their cursor past them, even though the storage hash matches.

- [#432](https://github.com/prisma-idb/prisma-idb/pull/432) [`0b8bba2`](https://github.com/prisma-idb/prisma-idb/commit/0b8bba21b19826062fd2944a784cde07ec098112) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Numeric tenant keys match their string scope keys, and a PostgreSQL `float4` key keeps the exact value the client stores.

  - **Scope keys.** A numeric root key matches the scope string that spells it, so key `7` matches scope `"7"`.
  - **Pull.** The server restores numeric keys from changelog text before it reads records, and sends numbers so IndexedDB can apply creates, updates and deletes. A `float4` primary key and the foreign keys that reference it carry the same exact value in pulled and rejected-push records.
  - **Push.** The server rejects a `float4` primary key that PostgreSQL would round. For a finite key that would round to another `float4` value, a rejected push returns `record: null`. The client then removes its rejected local key, and the server doesn't read or change the rounded row.
  - **Upgrade: changelog keys.** Existing entries work when they use the canonical string for the stored key. Pull skips a legacy `float4` entry whose recorded key would round, such as `"0.1"`, and advances the cursor. Before you upgrade, reconcile these keys against PostgreSQL and correct the stored scope keys of affected `float4` roots.
  - **Upgrade: clients already past them.** Reconcile the affected IndexedDB rows and foreign keys from current server data, or rebuild those clients from a corrected history.
  - **PostgreSQL setting.** Keep `extra_float_digits` at 1 or higher.

- [#502](https://github.com/prisma-idb/prisma-idb/pull/502) [`c1702e5`](https://github.com/prisma-idb/prisma-idb/commit/c1702e5accdf93181338f267263905658c227e72) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - A retried push now waits for its first request, so it no longer reports a failure for a write that request applied, as long as every server takes the new event lock.

  - Each push now takes a PostgreSQL advisory lock on its event id before it checks whether the event already applied. A retry that arrives while the first request is still running waits for it to finish, then returns `success: true` if the first request committed.
  - Before, a retried delete or ownership change could find its row already gone or moved and return a non-retryable `SCOPE_VIOLATION`, so the client marked a write the server kept as failed.
  - The lock covers only servers that take it. During a rolling deploy from an older version, that race can still happen.
  - A push in a REPEATABLE READ or SERIALIZABLE transaction now fails when it takes the event lock, before it checks the changelog.

- [#428](https://github.com/prisma-idb/prisma-idb/pull/428) [`2f3e771`](https://github.com/prisma-idb/prisma-idb/commit/2f3e771dbf46a78dddba28de6cb1e59b0090b69a) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - A synced model whose primary key is mapped to another column, such as `id String @id @map("user_id")`, now syncs. `sqlGetKeyField` returned the column name, so push and pull looked the key up under `user_id` in records and ORM queries that use the field name `id`. It now returns the field name.

  The sync server checks the key resolver for every synced model at startup. Unsupported compound keys fail when the server is created, and the error says to exclude the model from the client contract, or, for the sync root model, to give it a single-field primary key.

- [#429](https://github.com/prisma-idb/prisma-idb/pull/429) [`ab4ab49`](https://github.com/prisma-idb/prisma-idb/commit/ab4ab493be00cd4c2b2fed93a4ce6737d32fd2e7) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Sync now refuses an ownership relation that joins its parent on a column other than the parent's primary key, for every operation and for pulls. Before, `validatePush` refused it only for creates and updates. The SQL adapter's ownership walk reads each parent by primary key using the foreign key's value, so a delete or a pull through such a join could authorize the wrong row when you used the adapter with your own check or server. (`createSqlSyncAdapter` already refused such a contract at startup when you passed it a `syncServer`.)

  `validatePush` and `buildPullQueries` now throw `Unsupported tenant parent join "Profile.user": expected a single-field FK to the parent's key.` for such a relation. The SQL adapter's `applyPushEvent`, `resolvePullRecord`, pull and push reconciliation throw it before they walk ownership, even when you pass your own check or server. `applyPushEvent` still returns `KEYPATH_VALIDATION_FAILURE` first when the event's key differs from the check's key. To fix the error, make the relation reference the parent's single-field primary key.

- [#407](https://github.com/prisma-idb/prisma-idb/pull/407) [`c27c2e6`](https://github.com/prisma-idb/prisma-idb/commit/c27c2e6da96ecd3daeaff87ad8fc35c4e9ce872a) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `createSqlSync` encodes and revives `BigInt`, `Bytes` and `DateTime` values on its HTTP sync routes, including scalar list elements.

  - **PostgreSQL timestamps.** A timestamp without a time zone, represented as a JavaScript `Date`, works like any other date.
  - **`Json` and `Jsonb` columns.** The server checks them like client `Json` writes. A row whose value JSON can't represent fails every pull page that includes it with HTTP 500, until you fix the row.
  - **Rejected push records.** If encoding or serializing a rejected record fails, the push still reports every applied result. The response leaves that record out and the server logs the error.
  - **Pull logs.** A log that fails to encode or serialize returns HTTP 500 and names the changelog entry.

- [#516](https://github.com/prisma-idb/prisma-idb/pull/516) [`1820926`](https://github.com/prisma-idb/prisma-idb/commit/1820926c9eb0e12243b1be6be0ccd444749c9426) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - `createSqlSyncAdapter` and `createSqlSync` now throw at construction when a write policy's `writableFields` lists a name that is not a field of its model in the server contract.

  - Before, a misspelled field let the server start, and every push that wrote the intended field returned `write-policy-violation`. Now the server fails to start.
  - Apps with a stale or misspelled field name in a policy fail to start after upgrading. Correct or remove the name in `writableFields` before you upgrade.

- Updated dependencies [[`c20ef69`](https://github.com/prisma-idb/prisma-idb/commit/c20ef6934e570fc7f99cf28f9728b167f7dd4fc3), [`89f37da`](https://github.com/prisma-idb/prisma-idb/commit/89f37da3fcf610ab24eaa2b512ec522bab8e9da2), [`ea12f85`](https://github.com/prisma-idb/prisma-idb/commit/ea12f851c39ebbbc4b0ae6ea4ec35834a138cdda), [`ce452a9`](https://github.com/prisma-idb/prisma-idb/commit/ce452a9510d0bee55183cb1a10b19620297f77aa), [`a704570`](https://github.com/prisma-idb/prisma-idb/commit/a7045700eddf6b4341b42dccbc60d0d622984c65), [`fb4b41b`](https://github.com/prisma-idb/prisma-idb/commit/fb4b41b9a17c061da674ae35ebe7a4a1da6ed5ac), [`c5497d2`](https://github.com/prisma-idb/prisma-idb/commit/c5497d28ed9617a09deb964d6863161bef944f54), [`8002946`](https://github.com/prisma-idb/prisma-idb/commit/8002946a5c744528156003c0a8baa5c7fd7f7ec0), [`e3990c8`](https://github.com/prisma-idb/prisma-idb/commit/e3990c87ad3400f678d34f5273ef060ba0903b8e), [`82fb82f`](https://github.com/prisma-idb/prisma-idb/commit/82fb82f18469cd9cacd0c766ecea93af6ac5ec4a), [`404a816`](https://github.com/prisma-idb/prisma-idb/commit/404a8168729072d1de68ffe5593b39634961549d), [`b14c595`](https://github.com/prisma-idb/prisma-idb/commit/b14c595e8fed19dda4974c038993f047e8452818), [`142b1c8`](https://github.com/prisma-idb/prisma-idb/commit/142b1c898035f68bfe0b96cc41c7e630ef021f14), [`142b1c8`](https://github.com/prisma-idb/prisma-idb/commit/142b1c898035f68bfe0b96cc41c7e630ef021f14), [`142b1c8`](https://github.com/prisma-idb/prisma-idb/commit/142b1c898035f68bfe0b96cc41c7e630ef021f14), [`587cdff`](https://github.com/prisma-idb/prisma-idb/commit/587cdff582b6b4580d3bb1c072375266858e7185), [`66da188`](https://github.com/prisma-idb/prisma-idb/commit/66da18849081b7cb6ca5fb98b010d551eaf69d7a), [`ef8bf29`](https://github.com/prisma-idb/prisma-idb/commit/ef8bf29bfe1363ba83d6f4469967fc373a127c4b), [`469f227`](https://github.com/prisma-idb/prisma-idb/commit/469f2278eb357afaa2bf5f8a9243646f70a8b804), [`b4495c5`](https://github.com/prisma-idb/prisma-idb/commit/b4495c5285b83d8b116563c72246d9d05e3e513b), [`7efb344`](https://github.com/prisma-idb/prisma-idb/commit/7efb3447687f8bf3cda95225ceb4073432929921), [`24ce30b`](https://github.com/prisma-idb/prisma-idb/commit/24ce30b17656090d1233f83ee749ea2837290e6f), [`0b8bba2`](https://github.com/prisma-idb/prisma-idb/commit/0b8bba21b19826062fd2944a784cde07ec098112), [`05fb7d2`](https://github.com/prisma-idb/prisma-idb/commit/05fb7d2bf717c258fd847630ce2f002c0ea4a2d5), [`2807f86`](https://github.com/prisma-idb/prisma-idb/commit/2807f86a9bbb583f697b2baf49a77b9f655e4af6), [`5697d8c`](https://github.com/prisma-idb/prisma-idb/commit/5697d8cea94c49a2e782d3272c660c38e3e17b04), [`e6a8db4`](https://github.com/prisma-idb/prisma-idb/commit/e6a8db43470c1023a3ae77a94e12d8341fd64d7d), [`d5e1761`](https://github.com/prisma-idb/prisma-idb/commit/d5e176191e3d219451e981af380ce07ba3cb0d4a), [`0175d23`](https://github.com/prisma-idb/prisma-idb/commit/0175d237ec8173cb49bc50f6d07cfb850d594c8b), [`d54ccd3`](https://github.com/prisma-idb/prisma-idb/commit/d54ccd3770718721da672aa475c397b2b7a15b81), [`34d8322`](https://github.com/prisma-idb/prisma-idb/commit/34d83229dfa7b2a909a92b2e4d8066f2930d7edf), [`c417c0c`](https://github.com/prisma-idb/prisma-idb/commit/c417c0c3bf1c248929a0a15047e0943b4bb7b673), [`2f3e771`](https://github.com/prisma-idb/prisma-idb/commit/2f3e771dbf46a78dddba28de6cb1e59b0090b69a), [`66bbd88`](https://github.com/prisma-idb/prisma-idb/commit/66bbd88ce9db12d0fa086ca78333ff33cf97a33b), [`1742b9c`](https://github.com/prisma-idb/prisma-idb/commit/1742b9c819b4512effa8f9e6f398e3422f1c78d4), [`ab4ab49`](https://github.com/prisma-idb/prisma-idb/commit/ab4ab493be00cd4c2b2fed93a4ce6737d32fd2e7), [`923dd11`](https://github.com/prisma-idb/prisma-idb/commit/923dd1186369d6711f2dc57cd796ced53bc4c59c), [`c27c2e6`](https://github.com/prisma-idb/prisma-idb/commit/c27c2e6da96ecd3daeaff87ad8fc35c4e9ce872a), [`c27c2e6`](https://github.com/prisma-idb/prisma-idb/commit/c27c2e6da96ecd3daeaff87ad8fc35c4e9ce872a), [`f50b91a`](https://github.com/prisma-idb/prisma-idb/commit/f50b91a5681688ba795951a6d2a412e0735b24a0), [`8574aa6`](https://github.com/prisma-idb/prisma-idb/commit/8574aa6896c1e2ba33fdb212d9dbfd1915cd50b5)]:
  - @prisma-idb/target-idb@0.18.0
  - @prisma-idb/sync-extension-idb@0.14.0
  - @prisma-idb/sync-server@0.10.0

## 0.11.0

### Minor Changes

- [#391](https://github.com/prisma-idb/prisma-idb/pull/391) [`7e2c888`](https://github.com/prisma-idb/prisma-idb/commit/7e2c8889fe430d3baf5691e5927e9c63b2607991) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Pull every waiting page in one sync cycle. The pull endpoint now responds with `{ logs, hasMore }` instead of a bare array, and `pull` returns `hasMore` alongside `logs`. While `hasMore` is true, the sync worker pulls the next page right away, pushing any new local edits between pages, instead of waiting `intervalMs` per page. A custom `pullHandler` must now return `{ logs, hasMore }`. Export `PullPage` and `pullResponseSchema`. Update the client and server together: an older client cannot parse the new response.

### Patch Changes

- Updated dependencies [[`d1757bf`](https://github.com/prisma-idb/prisma-idb/commit/d1757bfe4e06fac85980a0afdc750116701ebdd8), [`7e2c888`](https://github.com/prisma-idb/prisma-idb/commit/7e2c8889fe430d3baf5691e5927e9c63b2607991)]:
  - @prisma-idb/sync-server@0.9.2
  - @prisma-idb/sync-extension-idb@0.13.0
  - @prisma-idb/target-idb@0.17.0

## 0.10.2

### Patch Changes

- Updated dependencies [[`6e7ff35`](https://github.com/prisma-idb/prisma-idb/commit/6e7ff3584887e1056715ea9a40f47ad9cb84221d)]:
  - @prisma-idb/target-idb@0.16.1
  - @prisma-idb/sync-extension-idb@0.12.1
  - @prisma-idb/sync-server@0.9.1

## 0.10.1

### Patch Changes

- Updated dependencies [[`23e8186`](https://github.com/prisma-idb/prisma-idb/commit/23e8186d90c7426e1d998122e2b422eaa2daa901)]:
  - @prisma-idb/sync-extension-idb@0.12.0

## 0.10.0

### Minor Changes

- [#382](https://github.com/prisma-idb/prisma-idb/pull/382) [`36e15b6`](https://github.com/prisma-idb/prisma-idb/commit/36e15b6cab47e698e61cf34841bb2d0c39523848) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Add per-model `writePolicies` with operation and writable-field allowlists. Reject a forbidden push batch before any record or changelog writes and return HTTP 403 from the Fetch handlers. Enforce the same policy for lower-level single-event writes.

## 0.9.0

### Minor Changes

- [#375](https://github.com/prisma-idb/prisma-idb/pull/375) [`5075d4d`](https://github.com/prisma-idb/prisma-idb/commit/5075d4d7cf77567ae0bfba9a9907c384cf108fff) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Replace `createSqlSyncHandlers` with `createSqlSync`, which builds the server and SQL adapter and accepts lazy database and authenticated scope resolvers. Read the storage hash from request inputs and prevent pull caching. Breaking: deploy with the updated sync client.

### Patch Changes

- Updated dependencies [[`3227da2`](https://github.com/prisma-idb/prisma-idb/commit/3227da2debdb89ec80ee48e2d333a17f2fa10a44), [`5773e88`](https://github.com/prisma-idb/prisma-idb/commit/5773e8838bd6418fb5e7be4934281348fc052c28), [`5075d4d`](https://github.com/prisma-idb/prisma-idb/commit/5075d4d7cf77567ae0bfba9a9907c384cf108fff), [`6fa2057`](https://github.com/prisma-idb/prisma-idb/commit/6fa205759889c0fca9ac273e0bbee222d8b6b383), [`868c2bc`](https://github.com/prisma-idb/prisma-idb/commit/868c2bc77ea6b72cb8bbc3eb7dfbed625c87bf09), [`f1d3134`](https://github.com/prisma-idb/prisma-idb/commit/f1d31345542f3a67eb7785592bdcf38ed14c23e9), [`9731dc5`](https://github.com/prisma-idb/prisma-idb/commit/9731dc571031d131407056bd62ea0feb1a3f6c77)]:
  - @prisma-idb/sync-extension-idb@0.11.0
  - @prisma-idb/sync-server@0.9.0
  - @prisma-idb/target-idb@0.16.0

## 0.8.2

### Patch Changes

- Updated dependencies []:
  - @prisma-idb/sync-extension-idb@0.10.1
  - @prisma-idb/target-idb@0.15.1
  - @prisma-idb/sync-server@0.8.4

## 0.8.1

### Patch Changes

- Updated dependencies [[`559d040`](https://github.com/prisma-idb/prisma-idb/commit/559d04048d520c008dde8c6cc665a1381ef19d71), [`03fc5ca`](https://github.com/prisma-idb/prisma-idb/commit/03fc5ca43a7099f478ad7759fa0259318307018d)]:
  - @prisma-idb/sync-extension-idb@0.10.0
  - @prisma-idb/target-idb@0.15.0
  - @prisma-idb/sync-server@0.8.3

## 0.8.0

### Minor Changes

- [#364](https://github.com/prisma-idb/prisma-idb/pull/364) [`f60e74d`](https://github.com/prisma-idb/prisma-idb/commit/f60e74daa5b0dd08b7a84b2d3a3c38fa6fe2e04a) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Add fetch-compatible push and pull HTTP handlers, usable with Hono, that validate requests and map contract mismatches to HTTP 409.

### Patch Changes

- Updated dependencies [[`f60e74d`](https://github.com/prisma-idb/prisma-idb/commit/f60e74daa5b0dd08b7a84b2d3a3c38fa6fe2e04a)]:
  - @prisma-idb/sync-extension-idb@0.9.0
  - @prisma-idb/target-idb@0.14.1
  - @prisma-idb/sync-server@0.8.2

## 0.7.1

### Patch Changes

- Updated dependencies [[`1bebea5`](https://github.com/prisma-idb/prisma-idb/commit/1bebea51f01e9f8b3e56c0773d03764c4bb12806)]:
  - @prisma-idb/target-idb@0.14.0
  - @prisma-idb/sync-extension-idb@0.8.1
  - @prisma-idb/sync-server@0.8.1

## 0.7.0

### Minor Changes

- [#346](https://github.com/prisma-idb/prisma-idb/pull/346) [`ca732f8`](https://github.com/prisma-idb/prisma-idb/commit/ca732f85663115176b2173665b58d0ff5499e663) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Build on Prisma 8 `8.0.0-rc.18`. Ownership row locks cast the key to the Postgres type of the column's data type, which replaces the removed `nativeType`. `@prisma/orm-postgres` is now an optional peer dependency, needed only on Postgres.

- [#303](https://github.com/prisma-idb/prisma-idb/pull/303) [`02bb4ab`](https://github.com/prisma-idb/prisma-idb/commit/02bb4ab270842be7c3e11df543c7fe0e3ac721c9) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Reject creates and updates that reference another user's tenant parents. Require checked foreign keys to target single-field parent primary keys and have no defaults.

- [#326](https://github.com/prisma-idb/prisma-idb/pull/326) [`1304429`](https://github.com/prisma-idb/prisma-idb/commit/130442951ef302e18259e595847ee7a7887d741e) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Project pull responses and rejected-push reconciliation records to client-contract fields after authorization and before wire encoding. Server-only fields are no longer returned.

  Behavior change: the lower-level `adapter.resolvePullRecord` now requires the `syncServer` option and returns a rejected promise without it, consistent with `applyPush` and `pull`. Pass the `createSyncServer` result when constructing the adapter.

- [#313](https://github.com/prisma-idb/prisma-idb/pull/313) [`4840683`](https://github.com/prisma-idb/prisma-idb/commit/484068399b27c5b2c3404ef1fbd5fa56cd36459e) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Refuse clients on a different contract. `pull` and `applyPush` take `clientStorageHash` and return `{ ok: false, reason: "contract-mismatch", expected }` before reading or writing anything when it is missing or differs from the server's. Answer HTTP 409. The check is on by default; pass `contractCheck: "off"` to `createSqlSyncAdapter` to opt out. Existing routes must now forward the storage hash.

- [#297](https://github.com/prisma-idb/prisma-idb/pull/297) [`e709eb9`](https://github.com/prisma-idb/prisma-idb/commit/e709eb978ce1ce35c757fa22e1cd6f15e6720e92) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Classify push write failures by SQLSTATE and return the server's row with every rejection.

  - A write that fails with SQLSTATE class 22 (data exception) or 23 (integrity constraint violation) is now `retryable: false`. Before, any database error was retryable, so a unique violation made the client retry forever. Connection loss, timeouts, deadlocks and errors with no SQLSTATE stay retryable.
  - A retry that collides with its own first request (SQLSTATE `23505` on an event the server already applied) now returns `success: true`.
  - `applyPush` adds `record` to each non-retryable failure: the row's current state for the caller, or `null` if it is deleted or not theirs. The ownership check is the same one `pull` runs. It is absent when the key cannot be decoded or the model is unknown. A client that does not know `record` ignores it.

### Patch Changes

- [#327](https://github.com/prisma-idb/prisma-idb/pull/327) [`07a595e`](https://github.com/prisma-idb/prisma-idb/commit/07a595e0dc04cefae9201f824b722a5e2475f3c1) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Lock PostgreSQL ownership rows before authorizing a push. Hold an exclusive lock on update and delete targets and shared locks on ownership and candidate-parent hops until commit. Concurrent parent reassignment or deletion can no longer invalidate a successful check. Pull and rejected-record reads remain lock-free; contention errors remain retryable.

- Updated dependencies [[`ca732f8`](https://github.com/prisma-idb/prisma-idb/commit/ca732f85663115176b2173665b58d0ff5499e663), [`ca732f8`](https://github.com/prisma-idb/prisma-idb/commit/ca732f85663115176b2173665b58d0ff5499e663), [`ca732f8`](https://github.com/prisma-idb/prisma-idb/commit/ca732f85663115176b2173665b58d0ff5499e663), [`0a419f0`](https://github.com/prisma-idb/prisma-idb/commit/0a419f0fd7d2e0508bd6666fb5ff118d3fc849df), [`4840683`](https://github.com/prisma-idb/prisma-idb/commit/484068399b27c5b2c3404ef1fbd5fa56cd36459e), [`7967a1c`](https://github.com/prisma-idb/prisma-idb/commit/7967a1c6dd487caddc9b34e5486e5b1070353baf), [`9147392`](https://github.com/prisma-idb/prisma-idb/commit/91473928c7b9797a5496c495582071da020a6ca2), [`65e24b1`](https://github.com/prisma-idb/prisma-idb/commit/65e24b1d592abf53a3392eac90d07a049d387e08), [`7b236da`](https://github.com/prisma-idb/prisma-idb/commit/7b236da0361a22f2a2a8caa243d0a6f59e3d0686), [`d2e86ab`](https://github.com/prisma-idb/prisma-idb/commit/d2e86abe2cf48e49cdf67eafc936698b893dd78d), [`7b625b0`](https://github.com/prisma-idb/prisma-idb/commit/7b625b047e7fc2ea9bb559422be1bb098d15af4c), [`ee9fece`](https://github.com/prisma-idb/prisma-idb/commit/ee9feceab01cc4631218e833094dbadd54b997bf), [`c320d17`](https://github.com/prisma-idb/prisma-idb/commit/c320d17c13d760544087195391f551b526f6c7cf), [`1304429`](https://github.com/prisma-idb/prisma-idb/commit/130442951ef302e18259e595847ee7a7887d741e), [`4840683`](https://github.com/prisma-idb/prisma-idb/commit/484068399b27c5b2c3404ef1fbd5fa56cd36459e), [`0a419f0`](https://github.com/prisma-idb/prisma-idb/commit/0a419f0fd7d2e0508bd6666fb5ff118d3fc849df), [`4840683`](https://github.com/prisma-idb/prisma-idb/commit/484068399b27c5b2c3404ef1fbd5fa56cd36459e), [`ac13083`](https://github.com/prisma-idb/prisma-idb/commit/ac13083d3b9fe0493d6212d0a16626f8263aa77f), [`15f6f9a`](https://github.com/prisma-idb/prisma-idb/commit/15f6f9a365d3b7c59c26556f5a42a27d28037901), [`629e68b`](https://github.com/prisma-idb/prisma-idb/commit/629e68b495986ef37454d6f18946a586e8f7c67d), [`a26747e`](https://github.com/prisma-idb/prisma-idb/commit/a26747e5f037a1ef8709a0a8b8cec3bd3f870a6a), [`a27967d`](https://github.com/prisma-idb/prisma-idb/commit/a27967d50b37983ea73b7cdf407a35e5975c8eb8), [`f549768`](https://github.com/prisma-idb/prisma-idb/commit/f54976899370799e30fd9447d5cb5e9c4b6747c0), [`d3c16a2`](https://github.com/prisma-idb/prisma-idb/commit/d3c16a2cd8fc72c4c73a6f88032152e24c7cb5b0), [`ee9fece`](https://github.com/prisma-idb/prisma-idb/commit/ee9feceab01cc4631218e833094dbadd54b997bf), [`9c91ff5`](https://github.com/prisma-idb/prisma-idb/commit/9c91ff5d1baa1bf43541d66e0c649d712c0f93fa), [`d46f768`](https://github.com/prisma-idb/prisma-idb/commit/d46f76881756c69e6ffa835d64ed903c4b59f4cb), [`8dafeac`](https://github.com/prisma-idb/prisma-idb/commit/8dafeacf1e7d3a70d97ab4e167d9b2a0837b414f), [`3892764`](https://github.com/prisma-idb/prisma-idb/commit/38927642b78dcc278276ec9ba42887fbfe233ca3), [`0202333`](https://github.com/prisma-idb/prisma-idb/commit/020233367b702ea86103a4d7b0a5313185c87b72)]:
  - @prisma-idb/sync-extension-idb@0.8.0
  - @prisma-idb/sync-server@0.8.0
  - @prisma-idb/target-idb@0.13.0

## 0.6.2

### Patch Changes

- Updated dependencies []:
  - @prisma-idb/sync-extension-idb@0.7.5
  - @prisma-idb/target-idb@0.12.0
  - @prisma-idb/sync-server@0.7.2

## 0.6.1

### Patch Changes

- Updated dependencies [[`79e3121`](https://github.com/prisma-idb/prisma-idb/commit/79e3121ed740224b9e1a5b2d721654e83cfa966c)]:
  - @prisma-idb/sync-extension-idb@0.7.4
  - @prisma-idb/target-idb@0.11.0
  - @prisma-idb/sync-server@0.7.1

## 0.6.0

### Minor Changes

- [#277](https://github.com/prisma-idb/prisma-idb/pull/277) [`334a6d9`](https://github.com/prisma-idb/prisma-idb/commit/334a6d906cfb5b6a57a9894aa4d9c90952a24269) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Breaking: the root export no longer includes the free functions `applyPush`, `pull`, `applyPushEvent`, `toSyncPushPayload`, `resolvePullRecord`, `checkAuthorization`, `resolveRootKeyViaPath` and `ormRootFor`, or the `OrmRoot` type. Use the methods on `createSqlSyncAdapter` instead. `sqlGetKeyField`, the default limits and the adapter's types stay.

  Each pushed event is now decoded once, whether it arrives through `applyPush` or the adapter's `applyPushEvent`.

  The adapter now passes `wireKey` to `validatePush`, matching the `SyncPushEvent` change in `@prisma-idb/sync-server`.

### Patch Changes

- Updated dependencies [[`9edee99`](https://github.com/prisma-idb/prisma-idb/commit/9edee9972fe801922f406e4acc93a81454e1a0b1), [`003b273`](https://github.com/prisma-idb/prisma-idb/commit/003b273e820c9c1e035f48b03e1f43ffd1a64934), [`c1f6605`](https://github.com/prisma-idb/prisma-idb/commit/c1f6605f16647d86ee696bf90c77a66b6358d6b4), [`36e524d`](https://github.com/prisma-idb/prisma-idb/commit/36e524d41c0f4dbdda5a1e280e5c071dfe0a66f6), [`3dcdef1`](https://github.com/prisma-idb/prisma-idb/commit/3dcdef142b02d5e246542b2cae2c7db04fefa0cb)]:
  - @prisma-idb/sync-extension-idb@0.7.3
  - @prisma-idb/sync-server@0.7.0
  - @prisma-idb/target-idb@0.10.0

## 0.5.2

### Patch Changes

- [#259](https://github.com/prisma-idb/prisma-idb/pull/259) [`84e3ca3`](https://github.com/prisma-idb/prisma-idb/commit/84e3ca3cd8481dad91aa94bfc95b4dcd59d995b8) Thanks [@whyash-paperclip](https://github.com/whyash-paperclip)! - Internal cleanup with no behavior change: `applyPush` decodes wire events in a separate step, and push and pull share one `reviveWireKey` helper for wire-form keys.

- Updated dependencies [[`27fdc4f`](https://github.com/prisma-idb/prisma-idb/commit/27fdc4fd8a206326d7011b8ece8a04e2de7c8375), [`df2dc4b`](https://github.com/prisma-idb/prisma-idb/commit/df2dc4b8c41a97fce327d019a6d124781cdea2d4)]:
  - @prisma-idb/target-idb@0.9.1
  - @prisma-idb/sync-extension-idb@0.7.2
  - @prisma-idb/sync-server@0.6.2

## 0.5.1

### Patch Changes

- [#249](https://github.com/prisma-idb/prisma-idb/pull/249) [`45eb49c`](https://github.com/prisma-idb/prisma-idb/commit/45eb49cd7d435fa527d3e362582192764dec9094) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Internal cleanup of push and pull with no behavior change: wire value encoding and revival live in one module, the `Changelog` table is read and written through one module, and the pull files are named after what they export.

- Updated dependencies [[`7a61070`](https://github.com/prisma-idb/prisma-idb/commit/7a61070ff8b2cbc6d3135c34b8f28fe9e6d15516), [`b2e3619`](https://github.com/prisma-idb/prisma-idb/commit/b2e3619e49417e3cdf23528bc3cfda6d44c9f7d5)]:
  - @prisma-idb/sync-extension-idb@0.7.1
  - @prisma-idb/sync-server@0.6.1

## 0.5.0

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

- [#242](https://github.com/prisma-idb/prisma-idb/pull/242) [`43be273`](https://github.com/prisma-idb/prisma-idb/commit/43be2738366dcaf2b34517fc9c32af36db844c7e) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Pushes for the same scope can no longer make a pull skip changelog rows. Each push now takes a transaction-scoped Postgres advisory lock for its scope around the `Changelog` insert, and draws the new UUID v7 id strictly above the scope's current highest id, read under that lock. Previously two concurrent pushes could commit out of id order, and two app servers in the same millisecond (or one with a lagging clock) could draw a smaller id after a larger one had committed; a client whose cursor had passed the larger id then never saw the other row. Different scopes don't contend, and there is no wire or type change. Pushes now require the default READ COMMITTED transaction isolation level: the scope's highest id is read after the lock, and under REPEATABLE READ or SERIALIZABLE that read would use a snapshot taken before it, so `applyPush` fails the event (retryable, logged server-side) instead of risking a skipped row. The isolation check shares the advisory-lock query, avoiding an extra database round trip per new event; an unsupported transaction may wait for the lock before being rejected.

- Updated dependencies [[`e8146ff`](https://github.com/prisma-idb/prisma-idb/commit/e8146fffb0d5bbc543640ee5e5d25ad05a05e04f)]:
  - @prisma-idb/target-idb@0.9.0
  - @prisma-idb/sync-server@0.6.0
  - @prisma-idb/sync-extension-idb@0.7.0

## 0.4.1

### Patch Changes

- [#244](https://github.com/prisma-idb/prisma-idb/pull/244) [`2dfd655`](https://github.com/prisma-idb/prisma-idb/commit/2dfd6558694e3490ca9fc213d2020b15543e52cf) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Stop push batches at the first retryable failure so dependent events stay pending for retry. Validate pull limits, pair ownership checks by changelog id, and document extensible outcome reasons.

## 0.4.0

### Minor Changes

- [#240](https://github.com/prisma-idb/prisma-idb/pull/240) [`0ac8195`](https://github.com/prisma-idb/prisma-idb/commit/0ac819588d4b8ea03c00dc8c372ee0dc9146b33f) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Add `applyPush` and `pull` to the SQL sync adapter, so a push or pull route is one call instead of a hand-written loop over `validatePush`, `applyPushEvent`, `buildPullQueries` and `resolvePullRecord`.

  - `applyPush({ events, scopeKey, maxBatchSize? })` validates and applies a whole batch in order and returns one result per event. A batch over `maxBatchSize` (default 1000) or with a repeated event id is rejected with `{ ok: false, reason }` before anything is applied.
  - `pull({ scopeKey, lastChangelogId?, limit? })` returns the next page of changes after an exclusive cursor (the last `changelogId`, a UUID v7 string), each re-authorized and resolved to its current record. A cursor that is not a UUID returns `{ ok: false, reason: "invalid-cursor" }`.
  - Pass `syncServer` to `createSqlSyncAdapter` to use them. Existing options and methods are unchanged.

### Patch Changes

- Updated dependencies [[`44b605f`](https://github.com/prisma-idb/prisma-idb/commit/44b605fb9c04373e43e3366dc538737646f2a624)]:
  - @prisma-idb/sync-server@0.5.0

## 0.3.0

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
  - @prisma-idb/sync-server@0.4.0

## 0.2.6

### Patch Changes

- Updated dependencies [[`78131cf`](https://github.com/prisma-idb/prisma-idb/commit/78131cffdb4bbb02ec91bf6a0a57bb72d193f4a2)]:
  - @prisma-idb/sync-server@0.3.2

## 0.2.5

### Patch Changes

- [#229](https://github.com/prisma-idb/prisma-idb/pull/229) [`a2d2d04`](https://github.com/prisma-idb/prisma-idb/commit/a2d2d0446ea91f34b68e6113be1f251beae87db1) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Publish the Prisma 8 packages under the `@prisma-idb` scope.

- Updated dependencies [[`a2d2d04`](https://github.com/prisma-idb/prisma-idb/commit/a2d2d0446ea91f34b68e6113be1f251beae87db1)]:
  - @prisma-idb/sync-server@0.3.1

## 0.2.4

### Patch Changes

- Updated dependencies [[`46376ac`](https://github.com/prisma-idb/prisma-idb/commit/46376acf221ca837f0caadf616c45c285a2dc16a)]:
  - @prisma-next-idb/sync-server@0.3.0

## 0.2.3

### Patch Changes

- [#215](https://github.com/prisma-idb/prisma-idb/pull/215) [`a536222`](https://github.com/prisma-idb/prisma-idb/commit/a536222379c2d16ddd66c75ae0c0e4e948ea67a0) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Moves every package off the archived `@prisma-next/*`-scoped fork onto the packages it merged into upstream: `@prisma/orm-framework`, `@prisma/orm-postgres`, `@prisma/orm-toolchain`, and `@prisma/cli-engine`, all pinned to `8.0.0-rc.5`. This is a mechanical import-path rewrite with no behavior change on its own — the migration content-hash format (bare hex, no `sha256:` prefix) already shipped in an earlier release and is unaffected.

  Config files that consuming apps author now follow the upstream-unified `prisma.config.ts` / `prisma.config.postgres.ts` naming (replacing `prisma-next.config.ts`), matching the same `@prisma/cli-engine` envelope every other ORM family uses.

- Updated dependencies [[`a536222`](https://github.com/prisma-idb/prisma-idb/commit/a536222379c2d16ddd66c75ae0c0e4e948ea67a0)]:
  - @prisma-next-idb/sync-server@0.2.3

## 0.2.2

### Patch Changes

- Updated dependencies []:
  - @prisma-next-idb/sync-server@0.2.2

## 0.2.1

### Patch Changes

- Updated dependencies []:
  - @prisma-next-idb/sync-server@0.2.1

## 0.2.0

### Minor Changes

- [#208](https://github.com/prisma-idb/prisma-idb/pull/208) [`f91e806`](https://github.com/prisma-idb/prisma-idb/commit/f91e8066fd06d18b3e8fba51ee95116222980a32) Thanks [@WhyAsh5114](https://github.com/WhyAsh5114)! - Initial release. SQL execution adapter for `@prisma-next-idb/sync-server`: applies authorized push events and resolves pull records against a real Postgres/SQL ORM client, given `sync-server`'s ownership checks. Exposes `createSqlSyncAdapter` (bundling `applyPushEvent`, `toSyncPushPayload`, `resolvePullRecord`, `ormRootFor`, `checkAuthorization`, and `sqlGetKeyField` — the SQL-shaped `getKeyField` resolver for `sync-server`'s `createSyncServer`, since its default only understands IDB's flat `storage.keyPath`).

### Patch Changes

- Updated dependencies [[`88bcc88`](https://github.com/prisma-idb/prisma-idb/commit/88bcc8814bfc6b0bcbe1f6c2531382a23faba223)]:
  - @prisma-next-idb/sync-server@0.2.0
