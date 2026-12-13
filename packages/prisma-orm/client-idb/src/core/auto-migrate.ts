import { domainModelsAtDefaultNamespace } from "@prisma/orm-framework/contract/types";
import type { Contract } from "@prisma/orm-framework/contract/types";
import type { ContractSpace } from "@prisma/orm-framework/components/control";
import { APP_SPACE_ID } from "@prisma/orm-framework/components/control";
import type { IdbExtensionSpace } from "@prisma-idb/family-idb/control";
import type { IdbMiddleware } from "@prisma-idb/runtime-idb/runtime";
// Browser-safe (WebCrypto) hash — the framework's `@prisma/orm-toolchain/migration-tools/hash`
// uses `node:crypto`, which is unavailable in the browser.
import { EMPTY_CONTRACT_HASH } from "@prisma/orm-toolchain/migration-tools/constants";
import {
  detectCycles,
  findPathWithDecision,
  reconstructGraph,
} from "@prisma/orm-toolchain/migration-tools/migration-graph";
import { computeMigrationHash } from "./migration-hash";
// Import from `./runtime` (not `./migration`) so `MigrationCLI` → `node:fs`
// is not bundled into the browser client.
import {
  IDB_MARKER_STORE,
  isIdbDdlOp,
  openAndUpgrade,
  type IdbDdlOp,
  type IdbMarkerRecord,
  type TransformRecordsOp,
} from "@prisma-idb/target-idb/runtime";
import { createIdbClient, type IdbClient } from "./idb-client";
import { getStoreName, type IdbContract } from "./types";

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Options for {@link createAutoMigratingIdbClient}.
 *
 * `contractSpace` is the bundled artefact produced at design time by
 * `prisma-idb migration contract-space`. It carries the canonical
 * contract JSON, the ordered list of migration packages, and the head
 * ref the runtime migrates toward.
 *
 * `extensions` is an optional list of additional contract spaces contributed
 * by IDB extensions (e.g. the sync extension). Each extension space migrates
 * independently of the application space and writes its own marker row keyed
 * by the extension's `spaceId`.
 */
export interface AutoMigrateClientOptions<TContract extends IdbContract> {
  readonly contractSpace: ContractSpace<TContract>;
  readonly dbName: string;
  /** IDB factory override — primarily for tests. Defaults to `indexedDB`. */
  readonly factory?: IDBFactory;
  /**
   * `IDBKeyRange` constructor for `factory`. Defaults to `globalThis.IDBKeyRange`.
   * Pass a matching constructor if the global is missing or belongs to a different IndexedDB implementation.
   */
  readonly keyRange?: typeof IDBKeyRange;
  /** Middleware for the client's runtime, as `createIdbClient` takes it. Migration runs without it. */
  readonly middleware?: readonly IdbMiddleware[];
  /**
   * Additional contract spaces from IDB extensions.
   *
   * Every space with pending work — the application space plus each
   * extension — is applied together in one `upgradeneeded` transaction,
   * which also writes every space's marker. Each space still gets its own
   * marker row in `_prisma_next_marker`.
   */
  readonly extensions?: ReadonlyArray<IdbExtensionSpace>;
}

/**
 * Create a typed IDB client, applying any pending migrations from the bundled
 * `contractSpace` first.
 *
 * **What runs**:
 *
 * 1. Open the database at its current version and read every space's
 *    marker from `_prisma_next_marker` in one transaction.
 * 2. If every marker equals its space's `headRef.hash` and records every
 *    invariant `headRef` requires, return the client.
 * 3. Otherwise, find the shortest path through each space's `migrations`
 *    from its marker hash (or `null` for a fresh database) to
 *    `headRef.hash` whose packages provide the invariants the marker lacks,
 *    and collect the path's ops in order. If no such path exists, throw
 *    before the database is touched.
 * 4. Reopen at `db.version + 1` and apply every space's ops in that one
 *    `upgradeneeded` transaction, which also writes every migrated space's
 *    marker, with the invariants its path provided added to the ones it
 *    already recorded. Then go back to step 1, because another tab may have
 *    upgraded the database first.
 * 5. Hand back the typed `IdbClient`.
 *
 * Every pending op is applied exactly as planned, destructive ones included.
 * The developer reviewed them when running `prisma-idb migration plan`,
 * which warns about any that delete data. Skipping some ops would leave the
 * database claiming a schema it doesn't have, and refusing them would stop
 * the app from opening for every user.
 *
 * **What does NOT run in the browser**:
 *
 * The planner does not ship to the browser. The differ does not run. Live-DB
 * schema introspection does not happen. All the planning was done once at
 * design time and is encoded in the bundled `ops.json` blobs inside
 * `contractSpace.migrations`.
 *
 * @example
 * ```ts
 * import { createAutoMigratingIdbClient } from '@prisma-idb/client-idb/client-auto';
 * import { contractSpace } from './prisma/contract-space.generated';
 *
 * const db = await createAutoMigratingIdbClient({ contractSpace, dbName: 'my-app' });
 * const users = await db.orm.users.all().toArray();
 * ```
 */
export async function createAutoMigratingIdbClient<TContract extends IdbContract>(
  options: AutoMigrateClientOptions<TContract>
): Promise<IdbClient<TContract>> {
  const factory = options.factory ?? indexedDB;

  await autoMigrate({
    // The public `AutoMigrateClientOptions<TContract>` is generic over the
    // user's narrow IDB contract; the internal `autoMigrate` only consumes
    // the head ref and migration packages, so widen to `ContractSpace<Contract>` here.
    contractSpace: options.contractSpace as unknown as ContractSpace<Contract>,
    dbName: options.dbName,
    factory,
    ...(options.extensions !== undefined ? { extensions: options.extensions } : {}),
  });

  return createIdbClient({
    contract: options.contractSpace.contractJson,
    dbName: options.dbName,
    factory,
    ...(options.keyRange !== undefined ? { keyRange: options.keyRange } : {}),
    ...(options.middleware !== undefined ? { middleware: options.middleware } : {}),
  });
}

// ── Core migration loop ──────────────────────────────────────────────────────

/**
 * The migration loop. Exported for tests.
 *
 * Collects pending ops from the app space and every extension space, then
 * applies all of them in a single `upgradeneeded` transaction (one IDB
 * version bump total). The same transaction writes the marker of every
 * space that migrated, so schema changes and markers commit together.
 *
 * @internal Prefer {@link createAutoMigratingIdbClient}.
 */
export async function autoMigrate(input: {
  // `ContractSpace<Contract>` instead of `<unknown>` so the generic
  // constraint `TContract extends Contract` from the framework is satisfied.
  // The internal apply path only reads `headRef` and `migrations`, so
  // the precise contract shape inside `contractJson` doesn't matter here.
  readonly contractSpace: ContractSpace<Contract>;
  readonly dbName: string;
  readonly factory: IDBFactory;
  readonly extensions?: ReadonlyArray<IdbExtensionSpace>;
}): Promise<void> {
  // Another connection can upgrade the database while this client plans its
  // own upgrade, for example a tab that still runs an older build. The client
  // then reads the markers again and continues from them. After the last
  // allowed upgrade, the final pass only checks that every space is current.
  // A space with no usable path still fails on any pass with its own error.
  for (let pass = 0; pass <= MAX_UPGRADE_ATTEMPTS; pass += 1) {
    if (await applyPendingMigrations(input, pass < MAX_UPGRADE_ATTEMPTS)) return;
  }
}

const MAX_UPGRADE_ATTEMPTS = 3;

/**
 * Applies every pending migration in one upgrade. Returns `true` when every
 * space is already current, and `false` after an upgrade or a lost race.
 */
async function applyPendingMigrations(input: Parameters<typeof autoMigrate>[0], mayUpgrade: boolean): Promise<boolean> {
  const { dbName, factory } = input;

  const spaces = resolveContractSpaces(input.contractSpace, input.extensions ?? []);

  // All spaces share one database, so read the version and every marker together.
  const { currentVersion: initialVersion, markers } = await openAndReadMarkers(dbName, factory);

  // Collect pending work per space without applying yet, so a space with no
  // usable path fails before the database is touched. This runs before the
  // attempt limit is checked: a missing invariant that no migration provides
  // can't be fixed by another attempt, so it must not read as contention.
  const pendingPerSpace: Array<{
    spaceId: string;
    ops: IdbDdlOp[];
    storageHash: string;
    invariants: readonly string[];
  }> = [];

  for (const space of spaces) {
    const targetHash = space.contractSpace.headRef.hash;
    const marker = markers.get(space.spaceId) ?? NO_MARKER;
    if (atHead(marker, space.contractSpace)) continue;

    const { ops: pendingOps, invariants } = await planSpacePath({
      spaceId: space.spaceId,
      marker,
      contractSpace: space.contractSpace,
    });
    // Push whenever the space is not at its head, even if every package on the
    // path has zero ops (a hash-only "bridge" migration, e.g. re-emitting the
    // contract under a new hashing algorithm with no structural change).
    // Gating on `pendingOps.length > 0` would skip the marker write for that
    // space, and since nothing changes on a retry either, the marker would stay
    // at the old hash forever.
    pendingPerSpace.push({ spaceId: space.spaceId, ops: pendingOps, storageHash: targetHash, invariants });
  }

  if (pendingPerSpace.length === 0) return true;
  if (!mayUpgrade) {
    throw new Error(
      `IndexedDB database "${dbName}" was upgraded by other connections while this client was migrating it. ` +
        "Close other tabs that use this database, then open the client again."
    );
  }

  assertStoresBelongToOneSpace(spaces, pendingPerSpace);

  // Combine every pending space into ONE upgradeneeded transaction (one IDB
  // version bump total), which also writes every space's marker. A failure
  // partway through rolls back all spaces' schema changes and markers, and a
  // multi-tab user hits one versionchange/blocked cycle on cold start instead
  // of one per space.
  //
  // DDL op order is extensions (alphabetical by spaceId) first, app space
  // last, matching upstream ADR 212's convention. That's safe even though the
  // app space creates `_prisma_next_marker`: openAndUpgrade writes the
  // markers only after every op has run.
  const orderedPending = [...pendingPerSpace].sort((a, b) => {
    if (a.spaceId === APP_SPACE_ID) return 1;
    if (b.spaceId === APP_SPACE_ID) return -1;
    return a.spaceId.localeCompare(b.spaceId);
  });

  // Track whether this open request started an upgrade. A `VersionError`
  // without one means another connection already upgraded past the requested
  // version. A `VersionError` after the upgrade started came from inside it.
  let upgradeStarted = false;
  const trackingFactory = {
    open(name: string, version?: number): IDBOpenDBRequest {
      const request = factory.open(name, version);
      request.addEventListener("upgradeneeded", () => {
        upgradeStarted = true;
      });
      return request;
    },
  } as IDBFactory;
  try {
    // The app space's ops sit at `[appStart, appStart + appOps.length)` in the combined list.
    let appStart = 0;
    let appOps: readonly IdbDdlOp[] = [];
    for (const space of orderedPending) {
      if (space.spaceId === APP_SPACE_ID) {
        appOps = space.ops;
        break;
      }
      appStart += space.ops.length;
    }
    await openAndUpgrade({
      factory: trackingFactory,
      dbName,
      targetVersion: initialVersion + 1,
      ops: orderedPending.flatMap((space) => space.ops),
      markers: orderedPending.map((space) => ({
        space: space.spaceId,
        storageHash: space.storageHash,
        invariants: space.invariants,
      })),
      onTransformRecords: createTransformRecordsCallback(
        input.contractSpace.contractJson,
        input.extensions ?? [],
        appOps,
        appStart
      ),
    });
  } catch (error) {
    if (!upgradeStarted && (error as { name?: unknown } | null)?.name === "VersionError") return false;
    throw error;
  }
  return false;
}

/**
 * Build the `openAndUpgrade` callback that runs extension hooks after a `transformRecords` op.
 * Each hook sees the app model name at the end of that operation, even if a later
 * migration renames it again.
 */
function createTransformRecordsCallback(
  contract: Contract,
  extensions: ReadonlyArray<IdbExtensionSpace>,
  appOps: readonly IdbDdlOp[],
  appStart: number
) {
  const hooks = extensions.flatMap((extension) => (extension.onTransformRecords ? [extension.onTransformRecords] : []));
  // Keyed by position in the combined op list: the upgrade hands the callback a copy of each op.
  const modelByIndex = new Map<number, string>();
  if (hooks.length > 0) {
    const modelByStore = new Map(
      Object.keys(domainModelsAtDefaultNamespace(contract.domain)).map((model) => [
        getStoreName(contract as IdbContract, model),
        model,
      ])
    );
    // A stored rename names its own destination. Infer names for field transforms only within the same store lifetime.
    for (let index = appOps.length - 1; index >= 0; index -= 1) {
      const op = appOps[index]!;
      if (op.kind === "createObjectStore" || op.kind === "dropObjectStore") {
        modelByStore.delete(op.storeName);
        continue;
      }
      if (op.kind !== "transformRecords") continue;
      const model = op.renameModel?.to ?? modelByStore.get(op.storeName);
      if (model !== undefined) modelByIndex.set(appStart + index, model);
      const source = op.renameModel?.from;
      if (typeof source === "string") modelByStore.set(op.storeName, source);
    }
    // The head contract seeds names only for stores that survive to the end. A transform the
    // backward scan left unnamed still takes the destination of the nearest rename below it in
    // the same store lifetime: a device that skips the rename release and a later release that
    // drops the store runs both ops in one upgrade, and the queued edits already carry the
    // renamed model by the time the transform runs.
    for (let index = 0; index < appOps.length; index += 1) {
      const op = appOps[index]!;
      if (op.kind !== "transformRecords" || modelByIndex.has(appStart + index)) continue;
      for (let prev = index - 1; prev >= 0; prev -= 1) {
        const before = appOps[prev]!;
        if (before.storeName !== op.storeName) continue;
        if (before.kind === "createObjectStore" || before.kind === "dropObjectStore") break;
        if (before.kind === "transformRecords" && before.renameModel !== undefined) {
          modelByIndex.set(appStart + index, before.renameModel.to);
          break;
        }
      }
    }
  }
  return (tx: IDBTransaction, op: TransformRecordsOp, onDone: (error?: unknown) => void, opIndex: number): void => {
    const modelName = modelByIndex.get(opIndex);
    if (modelName === undefined) {
      onDone();
      return;
    }
    /** Run extension hooks in order inside the active upgrade transaction. */
    const runHook = (index: number): void => {
      const hook = hooks[index];
      if (!hook) {
        onDone();
        return;
      }
      let completed = false;
      /** Settle each hook once so a duplicate callback cannot advance the upgrade twice. */
      const next = (error?: unknown): void => {
        if (completed) return;
        completed = true;
        if (error === undefined) runHook(index + 1);
        else onDone(error);
      };
      try {
        hook(tx, op, modelName, next);
      } catch (error) {
        next(error);
      }
    };
    runHook(0);
  };
}

/** Validates bundled descriptors before the migration loop opens the database. */
function resolveContractSpaces(
  contractSpace: ContractSpace<Contract>,
  extensions: ReadonlyArray<IdbExtensionSpace>
): Array<{ spaceId: string; contractSpace: ContractSpace<Contract> }> {
  // Validate and collect app-first. The combined upgrade applies extensions
  // first, matching upstream ADR 212.
  const spaces: Array<{ spaceId: string; contractSpace: ContractSpace<Contract> }> = [
    { spaceId: APP_SPACE_ID, contractSpace },
    ...extensions,
  ];

  // Reject reserved/duplicate extension space IDs before touching the
  // database. Without this, two extensions sharing a spaceId would combine
  // their pending DDL and the upgrade would try to create the same stores
  // twice; an extension using APP_SPACE_ID would have its marker write
  // silently overwrite (or be overwritten by) the app space's marker.
  const seenSpaceIds = new Set<string>();
  for (const extension of extensions) {
    if (extension.spaceId === APP_SPACE_ID || seenSpaceIds.has(extension.spaceId)) {
      throw new Error(`Invalid duplicate or reserved extension space ID: "${extension.spaceId}"`);
    }
    seenSpaceIds.add(extension.spaceId);
  }

  // Descriptor self-consistency (upstream ADR 212): a space's pinned headRef
  // must match the hash actually embedded in its contractJson. Catches an
  // extension author who edited the contract source without regenerating
  // migrations/refs/head.json — fails loudly here instead of surfacing as a
  // confusing path-planning error deep inside planSpacePath.
  for (const space of spaces) {
    const declaredHash = space.contractSpace.contractJson.storage.storageHash;
    const headHash = space.contractSpace.headRef.hash;
    if (declaredHash !== headHash) {
      throw new Error(
        `Contract space "${space.spaceId}" is internally inconsistent: ` +
          `contractJson.storage.storageHash (${declaredHash}) does not match ` +
          `headRef.hash (${headHash}). The contract source likely changed without ` +
          "regenerating migrations/refs/head.json for this space — rebuild its migration chain."
      );
    }
  }

  // Each edge on a path is applied from the package with its name, so a repeated name would make
  // the path ambiguous. Check every space, including one already at its head.
  for (const space of spaces) {
    const dirNames = new Set<string>();
    for (const pkg of space.contractSpace.migrations) {
      if (dirNames.has(pkg.dirName)) {
        throw new Error(
          `Contract space "${space.spaceId}" has two migration packages named "${pkg.dirName}". ` +
            "Re-run `prisma-idb migration contract-space` to rebuild the bundle."
        );
      }
      dirNames.add(pkg.dirName);
    }
  }

  // Check declared stores even when no space has pending migrations.
  assertStoresBelongToOneSpace(spaces, []);

  return spaces;
}

/**
 * Finds the migrations that take a space from its marker to its head, and the ops to apply.
 *
 * The packages form a graph. The path is the shortest one from the marker (`null` for a fresh
 * database) to the head whose packages provide every invariant the head requires and the marker
 * doesn't record yet. This is the path selection upstream uses when it applies an extension space.
 * A space already at its head hash can still need a path, for example a data fix that provides a
 * new invariant. Each package on the path is checked against its stored hash before its ops are used.
 *
 * Throws before anything is applied when no path reaches the head or no path to the head provides a
 * required invariant. The path search tracks which required invariants a path has covered, so its cost
 * grows with the number of missing invariants. Real spaces require only a few.
 */
async function planSpacePath(input: {
  readonly spaceId: string;
  readonly marker: MarkerSnapshot;
  readonly contractSpace: ContractSpace<Contract>;
}): Promise<{ readonly ops: IdbDdlOp[]; readonly invariants: readonly string[] }> {
  const { spaceId, marker, contractSpace } = input;
  const head = contractSpace.headRef;
  const required = new Set(head.invariants.filter((id) => !marker.invariants.includes(id)));
  const graph = reconstructGraph(toGraphPackages(contractSpace.migrations));
  const outcome = findPathWithDecision(graph, marker.hash ?? EMPTY_CONTRACT_HASH, head.hash, { required });
  if (outcome.kind !== "ok" && marker.hash === head.hash) {
    throw new Error(
      `Contract space "${spaceId}" is at its head ${head.hash}, but its marker does not record the required ` +
        `invariant(s) ${[...required].join(", ")}, and no migration from the head provides them. To fix it without ` +
        "deleting data, add a migration from the head to itself that provides them. A contract space built in code can " +
        "have one; `prisma-idb migration contract-space` rejects a package from a hash to itself. For a generated app " +
        "space, plan a new migration instead: the new head then requires only the invariants that migration provides, " +
        "so the old requirement, and the fix behind it, no longer applies to this database. Deleting the local " +
        "database also works, but it removes the user's data, so use it only as a last resort."
    );
  }
  if (outcome.kind === "unreachable") {
    const cycle = describeCycle(graph);
    throw new Error(
      `Auto-migration for space "${spaceId}" found no migrations from ${JSON.stringify(marker.hash)} ` +
        `to its head ${head.hash}. ` +
        (cycle === undefined ? "" : `The migrations contain a cycle through ${cycle}. `) +
        "Verify that contract-space.generated.ts is up to date by re-running " +
        "`prisma-idb migration contract-space`" +
        (cycle === undefined ? "." : ", which rejects a cyclic chain.")
    );
  }
  if (outcome.kind === "unsatisfiable") {
    throw new Error(
      `Auto-migration for space "${spaceId}" found no migrations to its head ${head.hash} that provide ` +
        `the required invariant(s) ${outcome.missing.join(", ")}. Add a migration that provides them to the ` +
        "contract space, or stop requiring them at the head."
    );
  }

  // Apply each edge from the package it was built from. Two packages can carry the same stored
  // hash, for example a copied package whose ops were edited, so a lookup by hash could pick the other one.
  const byDirName = new Map(contractSpace.migrations.map((pkg) => [pkg.dirName, pkg]));
  const ops: IdbDdlOp[] = [];
  const invariants = new Set(marker.invariants);
  for (const edge of outcome.decision.selectedPath) {
    const pkg = byDirName.get(edge.dirName);
    if (!pkg) throw new Error(`Auto-migration for space "${spaceId}" lost the package for edge ${edge.dirName}.`);
    const computedHash = await computeMigrationHash(pkg.metadata, pkg.ops);
    if (computedHash !== pkg.metadata.migrationHash) {
      throw new Error(
        `Migration package "${pkg.dirName}" failed integrity check: ` +
          `stored migrationHash ${pkg.metadata.migrationHash} does not match ` +
          `computed hash ${computedHash}. ` +
          "The ops may have been edited after the package was generated. " +
          "Re-run `prisma-idb migration plan` to regenerate the package."
      );
    }
    for (const op of pkg.ops) {
      if (!isIdbDdlOp(op)) {
        throw new Error(`Non-IDB operation found in migration package ${pkg.dirName}: ${JSON.stringify(op)}`);
      }
      ops.push(op);
    }
    for (const invariant of pkg.metadata.providedInvariants) invariants.add(invariant);
  }
  return { ops, invariants: [...invariants].sort() };
}

/** Names the packages of the first cycle in the graph, or `undefined` when the graph has none. */
function describeCycle(graph: ReturnType<typeof reconstructGraph>): string | undefined {
  const cycle = detectCycles(graph)[0];
  if (cycle === undefined) return undefined;
  const names = cycle.map((from, index) => {
    const to = cycle[(index + 1) % cycle.length];
    return graph.forwardChain.get(from)?.find((edge) => edge.to === to)?.dirName ?? from;
  });
  return names.map((name) => JSON.stringify(name)).join(", ");
}

/**
 * Adapts bundled packages to the shape `reconstructGraph` takes. The graph reads each package's
 * metadata and `dirName` and never its `dirPath`, which only the type requires. Bundled packages
 * have no directory on disk, so `dirPath` repeats the package name instead of inventing a path.
 */
function toGraphPackages(migrations: ContractSpace<Contract>["migrations"]) {
  return migrations.map((pkg) => ({ ...pkg, dirPath: pkg.dirName }));
}

/** What a space's marker records: the contract hash it reached and the invariants its migrations provided. */
interface MarkerSnapshot {
  readonly hash: string | null;
  readonly invariants: readonly string[];
}

/** A space with no marker row is at the empty contract and has no invariants. */
const NO_MARKER: MarkerSnapshot = { hash: null, invariants: [] };

/** `true` when the marker is at the head hash and records every invariant the head requires. */
function atHead(marker: MarkerSnapshot, contractSpace: ContractSpace<Contract>): boolean {
  return (
    marker.hash === contractSpace.headRef.hash &&
    contractSpace.headRef.invariants.every((id) => marker.invariants.includes(id))
  );
}

/**
 * Opens the database at its current version and reads every space's marker
 * (hash and invariants) in one transaction, so the version and all markers come
 * from the same state.
 */
function openAndReadMarkers(
  dbName: string,
  factory: IDBFactory
): Promise<{ currentVersion: number; markers: ReadonlyMap<string, MarkerSnapshot> }> {
  return new Promise((resolve, reject) => {
    let req: IDBOpenDBRequest;
    try {
      req = factory.open(dbName);
    } catch (err) {
      reject(err);
      return;
    }

    req.onsuccess = () => {
      const db = req.result;
      const currentVersion = db.version;
      const finish = (error: unknown, markers?: ReadonlyMap<string, MarkerSnapshot>) => {
        db.close();
        if (markers) resolve({ currentVersion, markers });
        else reject(error);
      };
      if (!db.objectStoreNames.contains(IDB_MARKER_STORE)) {
        finish(undefined, new Map());
        return;
      }
      try {
        const request = db.transaction(IDB_MARKER_STORE).objectStore(IDB_MARKER_STORE).getAll();
        request.onsuccess = () => {
          const records = request.result as IdbMarkerRecord[];
          finish(
            undefined,
            new Map(
              records.map((record) => [record.space, { hash: record.storageHash, invariants: record.invariants ?? [] }])
            )
          );
        };
        request.onerror = () => finish(request.error ?? new Error(`IDB failed to read markers for "${dbName}"`));
      } catch (err) {
        finish(err);
      }
    };
    req.onerror = () => {
      reject(req.error ?? new Error(`IDB open failed while reading markers for "${dbName}"`));
    };
  });
}

/**
 * Checks that each store name belongs to one contract space. All spaces share
 * one IndexedDB database, so a name that two spaces use would mix their rows,
 * and one space's migration could drop or rewrite the other's store. A space
 * uses a name when its current contract declares the store or one of its
 * pending operations touches it. The app owns the marker store: every space
 * keeps its marker row there, but only app migrations may change the store.
 */
function assertStoresBelongToOneSpace(
  spaces: ReadonlyArray<{ spaceId: string; contractSpace: ContractSpace<Contract> }>,
  pending: ReadonlyArray<{ spaceId: string; ops: readonly IdbDdlOp[] }>
): void {
  const owners = new Map<string, string>([[IDB_MARKER_STORE, APP_SPACE_ID]]);
  const claim = (storeName: string, spaceId: string): void => {
    const owner = owners.get(storeName);
    if (owner === undefined) owners.set(storeName, spaceId);
    else if (owner !== spaceId) {
      throw new Error(
        `Store ${JSON.stringify(storeName)} is used by contract spaces ${JSON.stringify(owner)} and ${JSON.stringify(spaceId)}. ` +
          "Each store must belong to one contract space. Use a different name in one space's contract and in its migrations."
      );
    }
  };
  for (const { spaceId, contractSpace } of spaces) {
    const { stores } = contractSpace.contractJson.storage as IdbContract["storage"];
    for (const storeName of Object.keys(stores ?? {})) claim(storeName, spaceId);
  }
  for (const { spaceId, ops } of pending) {
    for (const op of ops) {
      // IndexedDB converts other values to strings, which would slip past the
      // name comparison above.
      if (typeof op.storeName !== "string") {
        throw new Error(
          `A migration of contract space ${JSON.stringify(spaceId)} has an operation without a string store name: ${JSON.stringify(op)}.`
        );
      }
      claim(op.storeName, spaceId);
    }
  }
}
