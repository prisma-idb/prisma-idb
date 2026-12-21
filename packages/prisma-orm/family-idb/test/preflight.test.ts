/**
 * Tests for `prisma-idb migration preflight`.
 *
 * Each test sets up a fixture migrations directory in a tmpdir, runs
 * {@link runPreflight}, and asserts the exit code + side effects.
 */

import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeMigrationHash } from "@prisma/orm-toolchain/migration-tools/hash";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { transformRecordsOp, coerce, defaultIfMissing, pipe, placeholder } from "@prisma-idb/target-idb/migration";
import { runPreflight } from "../src/core/preflight";
import { createRawIdbContract } from "./_raw-contract";
import { defineContract } from "../src/core/contract-builder";
import idbFamily from "../src/exports/pack";
import idbTarget from "@prisma-idb/target-idb/pack";

let cwd: string;
let originalStdout: typeof process.stdout.write;
let originalStderr: typeof process.stderr.write;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "idb-preflight-test-"));
  originalStdout = process.stdout.write.bind(process.stdout);
  originalStderr = process.stderr.write.bind(process.stderr);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
});

afterEach(() => {
  process.stdout.write = originalStdout;
  process.stderr.write = originalStderr;
});

async function writePackage(opts: {
  dirName: string;
  from: string | null;
  to: string;
  ops: readonly unknown[];
  migrationHash?: string;
}): Promise<void> {
  const dir = join(cwd, "migrations", "app", opts.dirName);
  await mkdir(dir, { recursive: true });
  const baseMetadata = {
    from: opts.from,
    to: opts.to,
    providedInvariants: [],
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  const migrationHash =
    opts.migrationHash ?? computeMigrationHash(baseMetadata, opts.ops as Parameters<typeof computeMigrationHash>[1]);
  await writeFile(
    join(dir, "migration.json"),
    JSON.stringify({
      ...baseMetadata,
      migrationHash,
    }),
    "utf-8"
  );
  await writeFile(join(dir, "ops.json"), JSON.stringify(opts.ops), "utf-8");
}

/** Writes the head snapshot for `stores` and returns its storage hash, which the head migration must target. */
async function writeSnapshot(
  stores: Parameters<typeof createRawIdbContract>[0],
  models?: Parameters<typeof createRawIdbContract>[1]
): Promise<string> {
  const contract = createRawIdbContract(stores, models);
  const hash = contract.storage.storageHash;
  await writeSnapshotFile(hash, contract);
  return hash;
}

async function writeSnapshotFile(hash: string, contract: unknown): Promise<void> {
  const dir = join(cwd, "migrations", "snapshots", hash);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "contract.json"), JSON.stringify(contract), "utf-8");
}

const createMarker = {
  kind: "createObjectStore",
  id: "object-store._prisma_next_marker.create",
  label: 'Create internal marker store "_prisma_next_marker"',
  operationClass: "additive",
  storeName: "_prisma_next_marker",
  def: { keyPath: "space" },
};

const createUsers = {
  kind: "createObjectStore",
  id: "object-store.users.create",
  label: 'Create object store "users"',
  operationClass: "additive",
  storeName: "users",
  def: { keyPath: "id" },
};

const createPosts = {
  kind: "createObjectStore",
  id: "object-store.posts.create",
  label: 'Create object store "posts"',
  operationClass: "additive",
  storeName: "posts",
  def: { keyPath: "id" },
};

// A genuinely-broken op: create an index on a store that was never created.
// `applyOneDdlOp` calls `tx.objectStore("missing-store")`, which throws
// NotFoundError. (Dropping a non-existent store is NOT a failure, because
// each DDL op skips itself when there's nothing to do, so we exercise a real
// structural break here instead.)
const indexOnMissingStore = {
  kind: "createIndex",
  id: "index.missing-store.byThing.create",
  label: 'Create index "byThing" on "missing-store"',
  operationClass: "additive",
  storeName: "missing-store",
  indexName: "byThing",
  def: { keyPath: "thing", unique: false },
};

describe("runPreflight", () => {
  it("names all serialized unfilled slots even when the store is empty", async () => {
    await writePackage({
      dirName: "001_init",
      from: null,
      to: "head",
      ops: [
        createUsers,
        transformRecordsOp("users", {
          fields: {
            role: placeholder("User.role"),
            enabled: pipe(defaultIfMissing(false), placeholder("User.enabled")),
          },
        }),
      ],
    });
    const errors: string[] = [];
    expect(await runPreflight({ migrationsDir: join(cwd, "migrations"), err: (line) => errors.push(line) })).toBe(1);
    expect(errors.join("")).toMatch(/MIGRATION\.UNFILLED_PLACEHOLDER[\s\S]*User.role[\s\S]*User.enabled/);
  });

  it("accepts a filled backfill slot", async () => {
    const head = await writeSnapshot({ users: { keyPath: "id" } });
    await writePackage({
      dirName: "001_init",
      from: null,
      to: head,
      ops: [createMarker, createUsers, transformRecordsOp("users", { fields: { role: defaultIfMissing("member") } })],
    });
    expect(await runPreflight({ migrationsDir: join(cwd, "migrations") })).toBe(0);
  });

  it("fails when the emitted contract is not the head's target, and passes once it is", async () => {
    const head = await writeSnapshot({ users: { keyPath: "id" } });
    await writePackage({ dirName: "001_init", from: null, to: head, ops: [createMarker, createUsers] });
    const contractPath = join(cwd, "contract.json");
    const migrationsDir = join(cwd, "migrations");

    await writeFile(contractPath, JSON.stringify({ storage: { storageHash: "emitted-after-field-change" } }), "utf-8");
    const errors: string[] = [];
    expect(await runPreflight({ migrationsDir, contractPath, err: (line) => errors.push(line) })).toBe(1);
    expect(errors.join("")).toContain(`ends at ${head}`);
    expect(errors.join("")).toContain("migration plan");

    await writeFile(contractPath, JSON.stringify({ storage: { storageHash: head } }), "utf-8");
    expect(await runPreflight({ migrationsDir, contractPath })).toBe(0);
  });

  it("accepts a hand-authored transform followed by structural operations", async () => {
    const head = await writeSnapshot({ users: { keyPath: "id" }, posts: { keyPath: "id" } });
    await writePackage({
      dirName: "001_init",
      from: null,
      to: head,
      ops: [createMarker, createUsers, transformRecordsOp("users", { fields: { status: coerce("int") } }), createPosts],
    });
    expect(await runPreflight({ migrationsDir: join(cwd, "migrations") })).toBe(0);
  });

  it.each([
    { fields: { id: coerce("int") } },
    { renameFields: { renamed: "id" } },
    { renameFields: { id: "other" } },
    { removeFields: ["id"] },
  ])("rejects transforms of key fields before an empty cursor walk: %j", async (options) => {
    await writePackage({
      dirName: "001_init",
      from: null,
      to: "head",
      ops: [createUsers, transformRecordsOp("users", options), createPosts],
    });
    const errors: string[] = [];
    expect(await runPreflight({ migrationsDir: join(cwd, "migrations"), err: (line) => errors.push(line) })).toBe(1);
    expect(errors.join("")).toContain('store "users" cannot change key field "id"');
  });

  it.each([false, true])(
    "fails with no packages, whether or not the app directory exists (exists: %s)",
    async (exists) => {
      if (exists) await mkdir(join(cwd, "migrations", "app"), { recursive: true });
      const errors: string[] = [];
      expect(await runPreflight({ migrationsDir: join(cwd, "migrations"), err: (line) => errors.push(line) })).toBe(1);
      expect(errors.join("")).toContain("No migration packages found");
    }
  );

  it("fails like the browser when the chain never creates the marker store", async () => {
    const head = await writeSnapshot({ users: { keyPath: "id" } });
    await writePackage({ dirName: "0001_baseline", from: null, to: head, ops: [createUsers] });
    const errors: string[] = [];

    expect(await runPreflight({ migrationsDir: join(cwd, "migrations"), err: (line) => errors.push(line) })).toBe(1);
    expect(errors.join("")).toContain('the "_prisma_next_marker" store does not exist after applying the migration');
  });

  it("fails when markers are written under keys the browser cannot read", async () => {
    const head = await writeSnapshot({ users: { keyPath: "id" } });
    await writePackage({
      dirName: "0001_baseline",
      from: null,
      to: head,
      ops: [{ ...createMarker, def: { keyPath: "id", autoIncrement: true } }, createUsers],
    });
    const errors: string[] = [];
    expect(await runPreflight({ migrationsDir: join(cwd, "migrations"), err: (line) => errors.push(line) })).toBe(1);
    expect(errors.join("")).toContain('the "_prisma_next_marker" store must use the key path "space"');
  });

  it("returns 0 when every package applies cleanly", async () => {
    const head = await writeSnapshot({ users: { keyPath: "id" }, posts: { keyPath: "id" } });
    await writePackage({
      dirName: "0001_baseline",
      from: null,
      to: "sha256:A",
      ops: [createMarker, createUsers],
    });
    await writePackage({
      dirName: "0002_addPosts",
      from: "sha256:A",
      to: head,
      ops: [createPosts],
    });

    const code = await runPreflight({ migrationsDir: join(cwd, "migrations") });
    expect(code).toBe(0);
  });

  it("replays a no-op rehash with record shape and verifies only DDL", async () => {
    const oldHash = await writeSnapshot({ users: { keyPath: "id" } });
    const contract = defineContract({
      family: idbFamily,
      target: idbTarget,
      models: { User: { store: "users", key: "id", fields: { id: "String", name: "String?" } } },
    });
    const newHash = contract.storage.storageHash;
    expect(newHash).not.toBe(oldHash);
    await writeSnapshotFile(newHash, contract);
    await writePackage({ dirName: "0001_baseline", from: null, to: oldHash, ops: [createMarker, createUsers] });
    await writePackage({ dirName: "0002_rehash", from: oldHash, to: newHash, ops: [] });

    expect(await runPreflight({ migrationsDir: join(cwd, "migrations") })).toBe(0);
  });

  it("fails with a readable diff when a valid package omits a required store", async () => {
    const head = await writeSnapshot({ users: { keyPath: "id" }, posts: { keyPath: "id" } });
    await writePackage({ dirName: "0001_baseline", from: null, to: "sha256:A", ops: [createMarker, createUsers] });
    await writePackage({ dirName: "0002_addPosts", from: "sha256:A", to: head, ops: [] });
    const errors: string[] = [];

    const code = await runPreflight({ migrationsDir: join(cwd, "migrations"), err: (line) => errors.push(line) });

    expect(code).toBe(1);
    expect(errors.join("")).toContain('Object store "posts"');
    expect(errors.join("")).toContain("missing");
    expect(errors.join("")).toContain("Preflight failed");
  });

  it.each([
    { name: "missing index", ops: [], message: 'Index "byEmail" defined in contract is missing' },
    {
      name: "edited index keyPath",
      ops: [{ keyPath: "name", unique: true }],
      message: 'keyPath mismatch: expected "email", got "name"',
    },
    {
      name: "edited index uniqueness",
      ops: [{ keyPath: "email", unique: false }],
      message: "unique mismatch: expected true, got false",
    },
    {
      name: "edited index multiEntry",
      ops: [{ keyPath: "email", unique: true, multiEntry: true }],
      message: "multiEntry mismatch: expected false, got true",
    },
  ])("fails on $name after a hash-valid hand edit", async ({ ops, message }) => {
    const head = await writeSnapshot({
      users: { keyPath: "id", indexes: { byEmail: { keyPath: "email", unique: true } } },
    });
    await writePackage({
      dirName: "0001_baseline",
      from: null,
      to: head,
      ops: [
        createMarker,
        createUsers,
        ...ops.map((def) => ({ ...indexOnMissingStore, storeName: "users", indexName: "byEmail", def })),
      ],
    });
    const errors: string[] = [];

    expect(await runPreflight({ migrationsDir: join(cwd, "migrations"), err: (line) => errors.push(line) })).toBe(1);
    expect(errors.join("")).toContain("users.byEmail:");
    expect(errors.join("")).toContain(message);
  });

  it.each([
    { name: "store keyPath", store: { keyPath: "otherId" }, message: 'keyPath mismatch: expected "id", got "otherId"' },
    {
      name: "store autoIncrement",
      store: { keyPath: "id", autoIncrement: true },
      message: "autoIncrement mismatch: expected false, got true",
    },
  ])("fails on a hand-edited $name", async ({ store, message }) => {
    const head = await writeSnapshot({ users: { keyPath: "id" } });
    await writePackage({
      dirName: "0001_baseline",
      from: null,
      to: head,
      ops: [createMarker, { ...createUsers, def: store }],
    });
    const errors: string[] = [];

    expect(await runPreflight({ migrationsDir: join(cwd, "migrations"), err: (line) => errors.push(line) })).toBe(1);
    expect(errors.join("")).toContain(message);
  });

  // Validation accepts a store without a key path only for an ignored model.
  const ignoredTrail = {
    Trail: {
      fields: { note: { nullable: false, type: { kind: "scalar", codecId: "idb/string@1" } } },
      relations: {},
      storage: { storeName: "trail", ignored: true },
    },
  };

  it("passes a store that keeps generated keys out of line", async () => {
    const head = await writeSnapshot({ trail: { autoIncrement: true } }, ignoredTrail);
    const createTrail = { ...createUsers, id: "object-store.trail.create", storeName: "trail" };
    await writePackage({
      dirName: "0001_baseline",
      from: null,
      to: head,
      ops: [createMarker, { ...createTrail, def: { autoIncrement: true } }],
    });
    expect(await runPreflight({ migrationsDir: join(cwd, "migrations") })).toBe(0);
  });

  it("fails when a store that should keep keys out of line has a key path", async () => {
    const head = await writeSnapshot({ trail: { autoIncrement: true } }, ignoredTrail);
    const createTrail = { ...createUsers, id: "object-store.trail.create", storeName: "trail" };
    await writePackage({
      dirName: "0001_baseline",
      from: null,
      to: head,
      ops: [createMarker, { ...createTrail, def: { keyPath: "id", autoIncrement: true } }],
    });
    const errors: string[] = [];

    expect(await runPreflight({ migrationsDir: join(cwd, "migrations"), err: (line) => errors.push(line) })).toBe(1);
    expect(errors.join("")).toContain('keyPath mismatch: expected null, got "id"');
  });

  it("rejects extra stores and indexes but excludes the runtime marker", async () => {
    const head = await writeSnapshot({ users: { keyPath: "id" } });
    await writePackage({
      dirName: "0001_baseline",
      from: null,
      to: head,
      ops: [createMarker, createUsers, createPosts, { ...indexOnMissingStore, storeName: "users" }],
    });
    const errors: string[] = [];

    expect(await runPreflight({ migrationsDir: join(cwd, "migrations"), err: (line) => errors.push(line) })).toBe(1);
    expect(errors.join("")).toContain('Object store "posts" exists');
    expect(errors.join("")).toContain('Index "byThing" exists');
    expect(errors.join("")).not.toContain("_prisma_next_marker");
  });

  it("passes matching compound keys, autoIncrement and multiEntry indexes", async () => {
    const head = await writeSnapshot({
      users: { keyPath: "id", autoIncrement: true, indexes: { byThing: { keyPath: ["email", "id"], unique: true } } },
      posts: { keyPath: ["userId", "id"], indexes: { byThing: { keyPath: "tags", unique: false, multiEntry: true } } },
    });
    await writePackage({
      dirName: "0001_baseline",
      from: null,
      to: head,
      ops: [
        createMarker,
        { ...createUsers, def: { keyPath: "id", autoIncrement: true } },
        { ...createPosts, def: { keyPath: ["userId", "id"] } },
        { ...indexOnMissingStore, storeName: "users", def: { keyPath: ["email", "id"], unique: true } },
        { ...indexOnMissingStore, storeName: "posts", def: { keyPath: "tags", unique: false, multiEntry: true } },
      ],
    });

    expect(await runPreflight({ migrationsDir: join(cwd, "migrations") })).toBe(0);
  });

  it("fails when the snapshot under the head hash belongs to another migration", async () => {
    const olderContract = createRawIdbContract({ users: { keyPath: "id" } });
    const olderSnapshotHash = olderContract.storage.storageHash;
    const head = "sha256:head";
    await writePackage({ dirName: "0001_baseline", from: null, to: head, ops: [createMarker, createUsers] });
    await writeSnapshotFile(head, olderContract);
    const errors: string[] = [];

    expect(await runPreflight({ migrationsDir: join(cwd, "migrations"), err: (line) => errors.push(line) })).toBe(1);
    expect(errors.join("")).toContain(`snapshot storageHash ${olderSnapshotHash} does not match the head migration`);
  });

  it("fails when the snapshot content does not match its storage hash", async () => {
    const hash = "sha256:head";
    await writePackage({ dirName: "0001_baseline", from: null, to: hash, ops: [createMarker, createUsers] });
    const contract = createRawIdbContract({ users: { keyPath: "id" } });
    await writeSnapshotFile(hash, { ...contract, storage: { ...contract.storage, storageHash: hash } });
    const errors: string[] = [];

    expect(await runPreflight({ migrationsDir: join(cwd, "migrations"), err: (line) => errors.push(line) })).toBe(1);
    expect(errors.join("")).toContain("does not match its content");
  });

  it("fails with a recovery hint when the head snapshot is missing", async () => {
    await writePackage({ dirName: "0001_baseline", from: null, to: "sha256:A", ops: [createMarker, createUsers] });
    const errors: string[] = [];

    expect(await runPreflight({ migrationsDir: join(cwd, "migrations"), err: (line) => errors.push(line) })).toBe(1);
    expect(errors.join("")).toContain("snapshots/sha256:A/contract.json");
    expect(errors.join("")).toContain("Restore the head contract snapshot");
  });

  it("fails when the head snapshot is malformed", async () => {
    await writePackage({ dirName: "0001_baseline", from: null, to: "sha256:A", ops: [createMarker, createUsers] });
    const dir = join(cwd, "migrations", "snapshots", "sha256:A");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "contract.json"), "{", "utf-8");
    const errors: string[] = [];

    expect(await runPreflight({ migrationsDir: join(cwd, "migrations"), err: (line) => errors.push(line) })).toBe(1);
    expect(errors.join("")).toContain("Cannot verify head snapshot");
  });

  it("returns 1 when a DDL op fails (index on a non-existent store)", async () => {
    await writePackage({
      dirName: "0001_baseline",
      from: null,
      to: "sha256:A",
      ops: [createMarker, createUsers],
    });
    await writePackage({
      dirName: "0002_bad",
      from: "sha256:A",
      to: "sha256:B",
      ops: [indexOnMissingStore],
    });

    const code = await runPreflight({ migrationsDir: join(cwd, "migrations") });
    expect(code).toBe(1);
  });

  it("throws on broken chain metadata before opening fake-indexeddb", async () => {
    await writePackage({
      dirName: "0001_baseline",
      from: null,
      to: "sha256:A",
      ops: [createMarker, createUsers],
    });
    await writePackage({
      dirName: "0002_broken",
      from: "sha256:WRONG",
      to: "sha256:B",
      ops: [createPosts],
    });

    await expect(runPreflight({ migrationsDir: join(cwd, "migrations") })).rejects.toThrow(/chain broken/i);
  });

  it("throws when a migration package hash no longer matches its ops", async () => {
    await writePackage({
      dirName: "0001_baseline",
      from: null,
      to: "sha256:A",
      ops: [createMarker, createUsers],
      migrationHash: "sha256:tampered",
    });

    await expect(runPreflight({ migrationsDir: join(cwd, "migrations") })).rejects.toThrow(/migration hash mismatch/i);
  });
  it("throws when ops.json holds an operation that is not an IDB operation", async () => {
    await writePackage({
      dirName: "0001_baseline",
      from: null,
      to: "sha256:A",
      ops: [{ kind: "rawSql", id: "sql.fake", label: "fake", operationClass: "additive", sql: "SELECT 1" }],
    });

    await expect(runPreflight({ migrationsDir: join(cwd, "migrations") })).rejects.toThrow(/non-idb op/i);
  });

  it("throws when two packages start from the same hash", async () => {
    await writePackage({ dirName: "0001_baseline", from: null, to: "sha256:A", ops: [createMarker, createUsers] });
    await writePackage({ dirName: "0002_a", from: "sha256:A", to: "sha256:B", ops: [createPosts] });
    await writePackage({ dirName: "0003_b", from: "sha256:A", to: "sha256:C", ops: [] });

    await expect(runPreflight({ migrationsDir: join(cwd, "migrations") })).rejects.toThrow(/chain conflict/i);
  });

  it("replays packages in chain order when directory-name order disagrees", async () => {
    // Regression: mixed `T0337` / `T120000` stamps replayed the add-on before its baseline.
    const head = await writeSnapshot({ users: { keyPath: "id" }, posts: { keyPath: "id" } });
    await writePackage({ dirName: "20260527T0337_addPosts", from: "sha256:A", to: head, ops: [createPosts] });
    await writePackage({
      dirName: "20260527T120000_baseline",
      from: null,
      to: "sha256:A",
      ops: [createMarker, createUsers],
    });

    expect(await runPreflight({ migrationsDir: join(cwd, "migrations") })).toBe(0);
  });
});
