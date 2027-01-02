# Prisma 8 IDB architecture

This document explains how the packages in `packages/prisma-orm/` fit together: what each package does, which code runs where, and what happens when an app runs a query, ships a migration or syncs. It's written for contributors. For how to use the packages, see the docs site. For why a design choice was made, see the [ADR index](adrs/INDEX.md).

## Two planes: build time and run time

Prisma 8 splits every database integration into two planes:

| Plane             | Runs in                     | Does                                                        |
| ----------------- | --------------------------- | ----------------------------------------------------------- |
| **Control plane** | Node.js, from the CLI       | Emits contracts, plans migrations, checks migration history |
| **Runtime plane** | The browser (or Node tests) | Opens the database, applies migrations, runs queries        |

The split keeps build-time code out of browser bundles. Each package exposes separate entrypoints for each plane, usually `./control` and `./runtime`, and `./control` entrypoints serve the CLI. The one exception is an extension's `./control` entrypoint, such as `@prisma-idb/sync-extension-idb/control`: it holds the extension's contract space, which the browser needs to migrate the database, so app code imports it.

IndexedDB bends this split in one place. A server database is migrated from the CLI, but IndexedDB only exists in the browser. So migrations are _planned_ on the control plane and _applied_ on the runtime plane, when the app opens the database ([ADR 018](adrs/ADR%20018%20-%20Separate%20prisma-idb%20CLI.md)).

## The packages

Six packages implement IndexedDB as a Prisma 8 database family. Three more add optional sync with a server.

| Package              | Plane   | Job                                                                                                           |
| -------------------- | ------- | ------------------------------------------------------------------------------------------------------------- |
| `client-idb`         | Runtime | The typed ORM (`db.orm.user.where(...).all()`) and the functions that open a client.                          |
| `runtime-idb`        | Runtime | Connects the adapter and driver, runs middleware, checks the contract marker.                                 |
| `adapter-idb`        | Both    | Turns an ORM query plan into a plan the driver can run.                                                       |
| `driver-idb`         | Runtime | Runs plans against the IndexedDB API. Owns connections and transactions.                                      |
| `target-idb`         | Both    | Codecs, contract storage types, key comparison, and the migration system: planner, operations, apply code.    |
| `family-idb`         | Control | Reads PSL schemas into IDB contracts, plugs the family into the `prisma` CLI, and ships the `prisma-idb` CLI. |
| `sync-extension-idb` | Runtime | Browser side of sync: an outbox written in the same transaction as each write, and a push/pull worker.        |
| `sync-server`        | Server  | Builds the ownership graph from the schema and says what to check for each pushed or pulled record.           |
| `sync-server-sql`    | Server  | Runs those checks and the writes against a Prisma 8 SQL client.                                               |

The core stack, from the app down:

```
app code
   │
   ▼
client-idb      typed ORM; builds query plans, enforces relations
   │
   ▼
runtime-idb     middleware, marker check
   │
   ▼
adapter-idb     query plan → driver plan with closure identity
   │
   ▼
driver-idb      runs the plan in an IndexedDB transaction
   │
   ▼
indexedDB

target-idb      used by all of the above: codecs, contract types, key helpers, migrations
family-idb      control plane only: schema reading and CLI integration
```

## How a query runs

When the app calls `db.orm.user.where({ active: true }).all()`:

1. **`client-idb` builds the plan.** The store accessor turns the chained calls into an `IdbQueryPlan`. The plan carries a driver-level plan (`idbPlan`), which already contains everything the driver needs: the store, an optional index and key range, and plain functions for any filtering and sorting the key range can't express ([ADR 004](adrs/ADR%20004%20-%20Driver%20Isolation%20via%20Row%20Filter%20Closure.md)). It also carries an `ast` describing the query, which the adapter uses to derive semantic closure identity.
2. **`runtime-idb` receives the plan** through `query(plan)` and asks the adapter to lower it before running query middleware.
3. **`adapter-idb` lowers the plan.** It preserves `plan.idbPlan` and adds canonical `queryIdentity` strings for structured filters and comparators. Middleware receives this lowered plan. Every IDB codec stores values as they are; encoding would happen here if a codec ever needed it.
4. **`driver-idb` runs the plan.** It opens a transaction, walks a cursor or calls `get`, `getAll`, `count` or `getKey`, and collects every matching row before the transaction ends ([ADR 006](adrs/ADR%20006%20-%20Collect%20then%20Yield%20Full%20Row%20Materialization.md)). Requests are chained through IndexedDB callbacks, never `await`, so the transaction stays active ([ADR 005](adrs/ADR%20005%20-%20Event-Driven%20Execution%20No%20Async%20Await.md)).
5. **`runtime-idb` yields the rows,** calling each middleware's `onRow` and then `activityEnded`.

Most writes take a different route: they need to read and write several stores in one transaction. `client-idb`'s mutation executor calls `withMutationScope`, which opens one multi-store transaction through the runtime's `transaction()`. It then runs driver plans directly on the returned `IdbTransactionScope` to check foreign keys, apply referential actions and write the rows ([ADR 007](adrs/ADR%20007%20-%20Two%20Transaction%20APIs.md), [ADR 009](adrs/ADR%20009%20-%20FK%20Validation%20and%20Referential%20Action%20Enforcement.md)). Middleware observes these steps as statements beneath a transaction activity, without being awaited and without intercepts ([ADR 028](adrs/ADR%20028%20-%20Middleware%20Observes%20Transactions%20Without%20Being%20Awaited.md)).

| Write                                                 | Route                     |
| ----------------------------------------------------- | ------------------------- |
| `create`, `createAll`, with no foreign-key fields set | `query()`, as one plan    |
| `delete`, when no relation needs enforcing            | `query()`, as one plan    |
| `create` or `createAll` that sets a foreign key       | Transaction scope         |
| `delete` with relations to enforce                    | Transaction scope         |
| `updateFirst`, `updateAll`, `upsert`, `deleteAll`     | Transaction scope, always |
| Nested writes (relation callbacks)                    | Transaction scope, always |

Reads with `include()` take the transaction route too. The store accessor opens one read-only transaction over the model's store and every included store, and runs the main scan and each relation load on it, so a write can't commit between them. Inside `db.transaction()`, the read joins the open transaction instead. Middleware observes these reads the same way. Reads without `include()` go through `query()`.

A write with `include()` loads the relations it returns in the write's own transaction. `HeldTransactionExecutor` opens that transaction over the included stores as well and commits it after the relations are read. Inside `db.transaction()`, the write joins the open transaction instead, and nothing commits until the callback finishes.

Sync hooks into both routes. It extends single plans into a batch that also writes the outbox, and it wraps the transaction scope so each write in it records an outbox event. A hand-built plan for `update`, `updateAll` or `deleteAll` on a synced model has no known key, so it can't sync. Sync rejects it before any local write.

## Query planning

`client-idb` decides how to read a store before it builds the driver plan. This section explains how, and why the result is always correct. [ADR 021](adrs/ADR%20021%20-%20Query%20Planner.md) records the decision.

### From query to driver plan

Three steps, in `client-idb/src/core/planner/`, turn a query into a driver plan:

1. **Catalog.** `buildCatalog` reads the contract and records, for one store, its primary key, its indexes and the codec of each field. The catalog is built once per contract and holds no IndexedDB handles.
2. **Plan.** `planQuery` takes the catalog and the query's filter, `orderBy` and limit. It returns a logical plan: which source to walk (the primary key or one index), the key ranges on it, an optional scan direction, and whether the plan is _exact_. It is a pure function. It opens no database.
3. **Lowering.** `lowerRows`, `lowerCount`, `lowerExists` and `lowerWrite` turn the logical plan into a driver plan from `driver-idb`, such as `key-get`, `get-all`, `cursor-scan`, `count`, `keys` or `scan-write`. The row, count and existence functions also return a `finish` function that shapes the combined result after the driver has collected it. `lowerWrite` returns either a cursor-scan plan or a row read that the executor finishes before it writes by key; only the row read has a `finish` function.

The rest of the path is the one in [How a query runs](#how-a-query-runs). Mutations use the same planner for their lookups, inside the transaction scope.

### The safety rule: a superset, then the full filter

The planner narrows where to look. It never decides what matches. The key ranges it chooses may include rows that don't match the filter, but they never leave out a row that does. If it can't show that for a query, it plans a full scan.

Every row read therefore reapplies the original filter to each row the driver returns, before pagination and projection. Refiltering removes extra rows. It can't bring back a row that the ranges left out. So correctness rests on two rules: the ranges must be a superset of the matches, and the `exact` flag must be true only when the ranges consume the whole filter.

An _exact_ plan is the one case where the ranges alone decide the match, because they consume every condition in the filter. Only exact plans let `count()` and existence checks skip the rows, and those paths don't refilter. A wrong `exact` flag can therefore change a count or an existence result. They use the driver's `count` and `keys` plans, which read entries, not records.

### Accelerated and not accelerated shapes

The planner uses an index or the primary key for these shapes:

- equality and `in` on the primary key or an indexed field, including an OR of equalities on one field,
- `lt`, `lte`, `gt` and `gte` on an indexed field, alone or combined,
- `startsWith` on an indexed string field,
- equality on a leading prefix of a compound index, with an optional range on the next field,
- a single-field `orderBy` with `limit`, which walks the index in that order and stops early. This applies when the index that serves the filter is on the `orderBy` field, or when the filter needs no index and an index with complete keys covers that field. If the filter uses an index on another field, the planner reads that range and sorts in memory.

It scans the whole store and filters in memory for these shapes:

- `not`, and an OR across different fields or operators,
- filters on relations,
- `orderBy` on more than one field,
- queries with an unindexed or `multiEntry` predicate and no other usable source (another source can narrow the candidates, with the full filter still applied),
- queries whose lookup values multiply to more than 1,024 prefixes on every candidate source (the planner rejects one source at a time, so another source can still serve the query),
- fields whose index could omit a matching record, such as a `null` in a nullable field.

Scanning is slower on large stores, but it returns the same rows. The plan-shape gate (`client-idb/test/plan-shape-gate.test.ts`) records the shape and cost of each query at two store sizes, so a change to this list shows up in review.

### Row order

Without `orderBy`, the order of rows is unspecified. It follows the access path, and the planner may change the path. `offset`, `limit` and `first` can then select different matching rows. Rows that tie on every `orderBy` field have no defined order either. Add a unique field to `orderBy` where the order matters.

## How a schema change reaches the browser

### At build time

```
developer edits schema.prisma
  │
  ├── prisma contract emit
  │     writes contract.json and contract.d.ts
  │
  ├── prisma-idb migration plan --name <slug>
  │     diffs the newest migration's contract against the new one
  │     accepts --rename, --backfill and --convert statements
  │     writes migrations/app/<timestamp>_<slug>/{migration.ts, migration.json, ops.json}
  │     writes migrations/snapshots/<storageHash>/{contract.json, contract.d.ts}
  │     warns on stderr if the migration drops a store
  │     (for a change it refuses, migration new writes the same files with no
  │     operations, and the developer adds them to migration.ts)
  │
  ├── prisma-idb migration contract-space
  │     writes contract-space.generated.ts, which imports every package
  │
  └── prisma-idb migration preflight        (in CI)
        applies every ops.json, in order, to an in-memory fake-indexeddb
```

Each migration package records the contract hash it starts `from` and the hash it ends `to`. Packages form a single chain from an empty database to the current contract. The contract snapshots are stored once per hash, and the next `migration plan` diffs from the newest one.

When a new required field declares a supported literal default, the planner uses it to backfill existing rows. This includes scalar and enum list defaults. A `defaultIfMissing` transform stores the default in the field's storage format. See [ADR 016](adrs/ADR%20016%20-%20Declarative%20Record%20Transforms%20in%20IDB%20Migrations.md) and [ADR 025](adrs/ADR%20025%20-%20Scalar%20Lists.md).

The planner refuses a change to a store's key path or auto-increment setting, because only the author knows which order to number the rows in. The author creates an empty migration with `migration new`, writes it with `rebuildObjectStoreOp`, which keeps the rows, and runs the file to write `ops.json`. Stores of synced models can't be rebuilt safely, because queued edits and version metadata keep the old key. See [ADR 031](adrs/ADR%20031%20-%20Rebuild%20A%20Store%20To%20Change%20Its%20Key.md).

### In the browser

```
createAutoMigratingIdbClient({ contractSpace, dbName, extensions })
  │
  ├── 0. reject a store name that more than one space's contract declares
  ├── 1. open the database and read every marker from _prisma_next_marker
  ├── 2. if each space's marker already matches its head and records the invariants the head requires, skip to step 5
  ├── 3. find each space's shortest path from its marker to its head that provides those invariants, collecting every pending operation;
  │     reject a space with no such path, and a store that one space's operations touch and another space uses
  ├── 4. reopen at db.version + 1; inside upgradeneeded, in one transaction:
  │       ├── apply every operation (extension spaces first, the app space last)
  │       └── write the new marker of each space that migrated
  │     then go back to step 1, in case another tab upgraded the database first;
  │     after three upgrade attempts, throw if anything is still pending
  └── 5. return createIdbClient({ contract, dbName })
```

Everything in step 4 commits together or not at all ([ADR 002](adrs/ADR%20002%20-%20Two-Phase%20Migration.md), [ADR 010](adrs/ADR%20010%20-%20Combined%20Single-Transaction%20Multi-Space%20Apply.md)). A marker also records the invariants its path provided, so a head that requires a new one, such as a data fix, runs again even at the same hash. The browser applies each path exactly as it was planned, including destructive operations ([ADR 019](adrs/ADR%20019%20-%20Apply%20Planned%20Migrations%20As%20Written.md)).

The IndexedDB version number only triggers `upgradeneeded`. The marker, keyed by space id (`"app"`, `"idb-sync"`, …), is what records which contract the database has ([ADR 001](adrs/ADR%20001%20-%20IDB%20Version%20Integer%20as%20Migration%20Identity.md)).

## How sync fits in

Sync is an extension. It adds its own stores and its own migration chain, and wraps the ORM client. It doesn't change the core packages.

- **In the browser,** `sync-extension-idb` wraps the client's executor. Every tracked write also writes an outbox event and a version record in the same IndexedDB transaction, so a write can't commit without its event. Events of one transaction share a `groupId`, and the server applies them in one database transaction or rejects them all. A `SyncWorker` pushes outbox events to the app's server and pulls changes back. A same-store model rename updates queued events and version metadata inside the upgrade transaction.
- **On the server,** the app owns the HTTP routes and the database. `sync-server` reads the schema's relations once at startup and builds an ownership graph from each synced model back to a root model, usually `User` ([ADR 014](adrs/ADR%20014%20-%20Sync%20Ownership%20DAG.md)). For each pushed event or pulled changelog row, it returns a description of what to check. `sync-server-sql` runs those checks and the writes against a Prisma 8 SQL client.

One `schema.prisma` serves both sides. The browser's contract leaves out fields and models marked `@idb.exclude` or `@@idb.exclude`. The server's config strips those attributes and adds a `Changelog` model ([ADR 012](adrs/ADR%20012%20-%20Client%20Contract%20Subsetting.md)).

The HTTP transport encodes fields and scalar list elements with the contract's codecs: dates as ISO strings, bigint values as decimal text and binary values as base64. JSON fields must contain JSON-compatible values throughout. The client fetch handler reports a permanent failure for each event that fails to encode or serialize and sends the remaining events. If that event belongs to a group, the handler sends it with only its key, so the server rejects the whole group. The server leaves an unencodable rejected record out of the push result and fails a pull page when a log can't be encoded or serialized.

## Package reference

### `target-idb`

| Entrypoint         | Plane   | Contains                                                                                                                                         |
| ------------------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `.`, `./pack`      | Neither | The target's identity (`familyId: "idb"`, `targetId: "idb"`) and codec descriptors. Plain data.                                                  |
| `./contract-types` | Neither | The framework types an emitted `contract.d.ts` imports. Types only.                                                                              |
| `./control`        | Control | The target descriptor the CLI loads. It carries the migration planner and runner.                                                                |
| `./runtime`        | Runtime | The runtime descriptor and codecs, key comparison helpers, and the apply code the browser uses: `openAndUpgrade`, `applyOneDdlOp`, `readMarker`. |
| `./migration`      | Control | What a `migration.ts` file imports: the `Migration` base class, `MigrationCLI`, the operation factories, the planner and `diffIdbSchema`.        |

Every IDB codec (`idb/string@1`, `idb/date@1`, and so on) stores values as they are, since IndexedDB can store `Date`, `Uint8Array` and `BigInt` directly.

**Key comparison.** `keyEquals`, `fieldValuesEqual` and `compareFieldValues` compare values the way IndexedDB compares keys: `Date` and binary values by content, and different types in IndexedDB key order. The ORM uses them for filters, sorting, joins and foreign-key checks, so a `DateTime` field behaves the same whether or not it's indexed ([ADR 003](adrs/ADR%20003%20-%20Plain%20Frozen%20Objects%20for%20Filter%20AST.md)).

### `adapter-idb`

| Entrypoint  | Plane   | Contains                                                                                                                         |
| ----------- | ------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `./control` | Control | The adapter descriptor: the mapping from Prisma scalar types to codec ids.                                                       |
| `./runtime` | Runtime | The runtime descriptor with `lower()`, the `IdbQueryPlan` and `IdbFilterExpr` types, the filter factories, and `evaluateFilter`. |

**Capabilities.** An IndexedDB contract lists no required capabilities, because every IndexedDB database can do all that a contract needs.

Depends on `target-idb` and `driver-idb` (for the driver's plan types).

### `driver-idb`

| Entrypoint  | Plane   | Contains                                                                                                                 |
| ----------- | ------- | ------------------------------------------------------------------------------------------------------------------------ |
| `./control` | Control | A stub driver. The framework requires a `driver` in `prisma.config.ts`, but no CLI command can reach a browser database. |
| `./runtime` | Runtime | `createIDBRuntimeDriver`, the plan types (`IdbPlanBody`, `IdbAtomicPlan`), `IdbTransactionScope`, and `IdbExecuteError`. |

A plan is plain data plus functions. The kinds are `cursor-scan`, `key-get`, `get-all`, `add`, `put`, `update`, `delete`, `scan-write`, `count`, `keys`, and `batch`, which runs several plans in one transaction. The driver has no dependencies inside this repo. It doesn't know about models, relations or contracts.

Adding a plan kind touches five places ([ADR 017](adrs/ADR%20017%20-%20Native%20IndexedDB%20Feature%20Parity.md)): `plan-body.ts`, `execute/ops.ts`, a new error code, the exhaustive switch in `sync-extension-idb`'s `sync-executor.ts`, and the driver's runtime type exports.

### `runtime-idb`

One entrypoint, `./runtime`, exporting `createIdbRuntime`, `IdbRuntime`, `IdbMiddleware` and `withoutMiddleware`. `withoutMiddleware(plan)` marks a plan so a transaction runs it with no middleware hook. `client-idb` uses it for its own probe that a transaction is still active, which is not a statement of the app's. The runtime extends the framework's `RuntimeCore`:

| Method                      | Does                                                                                                                                                                                                                                                                     |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `query(plan)`               | Lowers the plan, runs it, and yields rows through the middleware hooks.                                                                                                                                                                                                  |
| `transaction(stores, mode)` | Opens an `IdbTransactionScope` that runs driver plans directly. Middleware observes its statements without being awaited, and `intercept` hooks are not consulted ([ADR 028](adrs/ADR%20028%20-%20Middleware%20Observes%20Transactions%20Without%20Being%20Awaited.md)). |
| `verifyMarker()`            | Checks that the database's marker matches the contract's `storageHash`.                                                                                                                                                                                                  |
| `close()`                   | Closes the connection.                                                                                                                                                                                                                                                   |

The first query or transaction waits for the runtime to finish reading the `"app"` marker. A missing, mismatched, or unreadable marker only logs a warning; the marker check does not fail or skip the operation. Set `verifyMarker: false` to skip the check.

The runtime repeats the check on the next query or transaction when the driver's `connectionGeneration` changes. A custom driver that omits `connectionGeneration` or keeps it constant does not trigger another check after reconnecting.

Middleware gets a context with a `contentHash(plan)` function. It returns a SHA-512 digest of the plan's data. Functions that carry a structured identity hash by that identity, so equal queries produce equal hashes. A raw closure with no structured identity gets a fresh nonce on every call, so it never produces a stale cache hit. A cache middleware can use the digest as a key. Because rows are collected before they are yielded, `onRow` runs over rows already in memory. It can't slow down the cursor.

Depends on `adapter-idb` and `driver-idb`.

### `client-idb`

| Entrypoint      | Contains                                                                                                                        |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `./orm`         | `idbOrm({ contract, executor })`, the accessor types, and the `and`, `or` and `not` filter helpers. Bring your own executor.    |
| `./client`      | `createIdbClient({ contract, dbName })`, which builds the driver, adapter, runtime and ORM. Also `createManagedIdbClient`.      |
| `./client-auto` | `createAutoMigratingIdbClient({ contractSpace, dbName, extensions })`, which migrates first. Also `createManagedAutoIdbClient`. |

The `./internal` subpath shares `collectDeleteStoreNames` and `deleteRowWithReferentialActions` with `sync-extension-idb`. Application code uses the three entry points above. Relation-mutation detection and `autoMigrate` remain source-only implementation helpers.

All three are runtime only. `createManagedIdbClient(open, { enums, dbName })` wraps a client factory. The auto-migrating wrapper accepts the contract space directly.

The ORM carries immutable query state through the accessor chain. Reads shape a driver plan, collect rows, load relations, then project selected fields. Mutations derive the stores they need before opening one transaction.

| File                                              | Responsibility                                                                                |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `store-accessor.ts`                               | The per-model interface, query chaining, read materialization and mutation entrypoints.       |
| `store-state.ts`                                  | Immutable accessor state and include descriptors.                                             |
| `model-accessor.ts` and `filters.ts`              | Typed field operators and filter combinators.                                                 |
| `query-shaping.ts`                                | Filter composition and row comparators.                                                       |
| `planner/`                                        | Catalog, access planning and lowering to driver plans. See [Query planning](#query-planning). |
| `aggregate-builder.ts` and `grouped-accessor.ts`  | Aggregate selectors, reductions and grouped results.                                          |
| `relation-loader.ts`                              | Batched relation reads and per-parent refinements.                                            |
| `mutation-executor.ts` and `mutation-scope.ts`    | Nested writes, foreign-key checks and referential actions in one transaction.                 |
| `mutation-defaults.ts`                            | Literal and generated create/update defaults, cached for each mutation.                       |
| `relation-mutator.ts`                             | Descriptors for relation create, connect and disconnect callbacks.                            |
| `auto-migrate.ts` and `migration-hash.ts`         | Migration-chain validation, operation hashes and combined apply.                              |
| `managed-client.ts` and `managed-auto-migrate.ts` | Shared client lifetime and reset coordination.                                                |

Depends on `target-idb`, `adapter-idb`, `driver-idb` and `runtime-idb`.

### `family-idb`

| Entrypoint       | Contains                                                                                      |
| ---------------- | --------------------------------------------------------------------------------------------- |
| `./control`      | The family descriptor the `prisma` CLI loads.                                                 |
| `./contract-psl` | `prismaIdbContract(path, { projection })`, which reads a `.prisma` file into an IDB contract. |
| `./contract-ts`  | `defineContract()`, for writing a contract in TypeScript instead of PSL.                      |
| `./config-types` | `defineConfig` for `prisma.config.ts`, and helpers for TypeScript-authored contracts.         |
| `./pack`         | The family's identity. Plain data.                                                            |
| `./cli`          | The `prisma-idb` commands, for embedding. The package also installs the `prisma-idb` binary.  |

The authoring frontends remain separate: `psl-interpreter.ts` reads PSL and `contract-builder.ts` implements `defineContract`. Both use the key-codec, literal-default and dropped-relation helpers in `psl-interpreter.ts`. `validate.ts` validates the resulting contract; `emission.ts` emits its TypeScript types.

`schema-ir.ts` describes the store layout used by introspection and verification. `schema-verify.ts` compares that layout. `chain-order.ts` orders migration packages by metadata for both contract-space generation and preflight. CLI commands in `src/cli/migration/` own paths, config loading and output; the implementation lives in `src/core/`.

`family-idb` is never imported by browser code. The `prisma-idb` binary has four migration commands, `migration plan`, `migration new`, `migration contract-space` and `migration preflight`, described in [ADR 018](adrs/ADR%20018%20-%20Separate%20prisma-idb%20CLI.md).

The `prisma` CLI's commands that need a live database can't work for IndexedDB. The family answers them without failing the type contract: `verify` and `sign` return a failure whose summary explains why, and `introspect` and the marker reads return empty results.

Depends on `target-idb`. `fake-indexeddb` is a dependency only for `migration preflight`.

### `sync-extension-idb`

| Entrypoint  | Contains                                                                                                                        |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `./control` | `idbSyncExtension`: the extension's contract space (`_idb_sync_outbox` and `_idb_sync_version_meta`), passed to `extensions`.   |
| `./client`  | `createSyncIdbClient`, `createAutoMigratingSyncIdbClient`, `createManagedAutoSyncIdbClient`, the `SyncWorker`, and `applyPull`. |
| `./schemas` | Zod schemas for the push and pull wire formats. Safe to import on a server: no IndexedDB code.                                  |

The browser implementation has three main seams. `sync-executor.ts` appends outbox and version metadata writes to tracked mutations. `sync-worker.ts` coordinates push, pull and retry cycles. `apply-pull.ts` validates incoming records and applies them without tracking. `emitter.ts` provides the shared event subscription interface; `raw-store.ts` provides request and transaction helpers.

### `sync-server` and `sync-server-sql`

`sync-server` never touches a database or an HTTP framework. Its main export is `createSyncServer({ contract, clientContract, rootModel })`, which returns `validatePush` and `buildPullQueries`. With generated contract types, `rootModel` must name a model in both contracts at compile time, and the returned `SyncServer` keeps the client contract type so code that receives it can infer the client model names. `./schema` and `./postgres` build the server's contract from the shared schema, adding the `Changelog` model.

`sync-server-sql` exports `createSqlSyncAdapter({ contract, syncServer, writePolicies })`. Its `applyPush` and `pull` methods own route orchestration. It has no free-standing push, pull or authorization functions: the adapter is the only way in. `sqlGetKeyField` finds a primary key in a SQL contract.

Write policies are keyed by client-contract model and field names, because clients send the writes. `SyncServer` carries its client contract type, so the adapter takes those names from `syncServer`. Without `syncServer`, it uses the names in `contract`. `createSqlSync` passes both contracts through, so its `rootModel` and `writePolicies` are checked the same way. Untyped contracts accept any name, and the adapter still checks policy models and `writableFields` against the server contract at startup.

| Module in `sync-server-sql/src/core/`                 | Responsibility                                                                                       |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `apply-push.ts` and `wire-values.ts`                  | Batch validation, wire-value revival and ordered application through the first retryable failure.    |
| `push.ts` and `authorization.ts`                      | Per-event validation, ownership checks and transactional writes.                                     |
| `pull.ts` and `resolve-pull-record.ts`                | Paged changelog reads, current ownership checks and record resolution.                               |
| `changelog.ts`, `changelog-id.ts` and `scope-lock.ts` | Changelog insertion and exclusive cursors. A scope lock keeps commit order consistent with id order. |
| `create-adapter.ts`                                   | Binds the contract, key resolver and sync server behind the public interface.                        |

## Dependency graph

Dependencies between packages in this repo:

- `driver-idb` depends on nothing in this repo.
- `adapter-idb` depends on `target-idb` and `driver-idb`.
- `runtime-idb` depends on `adapter-idb` and `driver-idb`.
- `client-idb` depends on `target-idb`, `adapter-idb`, `driver-idb` and `runtime-idb`.
- `family-idb` depends on `target-idb`.
- `sync-extension-idb` depends on the core packages.
- `sync-server` depends on `family-idb`, only to strip `@idb.exclude` attributes when building the server's schema.
- `sync-server-sql` depends on `sync-server`.

## Glossary

| Term                  | Meaning                                                                                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Contract**          | The emitted description of the schema (`contract.json` and its `.d.ts`). Its `storageHash` identifies the storage layout.                               |
| **Contract space**    | A contract plus its chain of migrations and a head. The app has one (`"app"`); each extension ships its own.                                            |
| **Marker**            | A record in `_prisma_next_marker`, one per space, holding the `storageHash` the database is at. Written by migrations, read by `verifyMarker()`.        |
| **Migration package** | A folder under `migrations/<space>/` with `migration.ts` (the readable source), `ops.json` (the operations) and `migration.json` (hashes and metadata). |
| **Operation (op)**    | One migration step: create or drop an object store or index, rewrite a store's records, or rebuild a store with a new key.                              |
| **Descriptor**        | A plain object describing a package to the framework: its identity, plus a `create()` factory.                                                          |
| **Codec**             | Converts one scalar type between JavaScript and storage. Codec ids are versioned, such as `idb/date@1`.                                                 |
| **Plan**              | A query or write described as data. `client-idb` builds `IdbQueryPlan`s; the driver runs `IdbPlanBody`s.                                                |
| **`upgradeneeded`**   | The IndexedDB event fired when a database opens at a higher version. It's the only place object stores and indexes can be created or dropped.           |
| **Projection**        | Which parts of the schema a contract includes. `"client"` leaves out everything marked `@idb.exclude`.                                                  |
| **Ownership graph**   | Ownership paths from each synced model back to the root through relations that own their foreign keys.                                                  |

## Out of scope

- **A one-package facade.** Apps install the packages they need; there is no `@prisma-idb/idb` wrapper.
- **SQL.** IndexedDB is a key-value store. There is no SQL layer; plans map straight to IndexedDB calls.
- **The old generator.** `packages/generator` is the earlier, codegen-based client. These packages don't share code with it.
