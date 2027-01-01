/** Tests for `prisma-idb migration new`, which creates an empty migration for the author to write. */

import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import idbTarget from "@prisma-idb/target-idb/pack";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineContract } from "../src/core/contract-builder";
import { generateContractSpace } from "../src/core/contract-space-codegen";
import { migrationNew } from "../src/core/migration-new";
import { migrationPlan } from "../src/core/migration-plan";
import { runPreflight } from "../src/core/preflight";
import idbFamily from "../src/exports/pack";

const byId = todoContract("id");
const bySlug = todoContract("slug");

function todoContract(key: "id" | "slug") {
  return defineContract({
    family: idbFamily,
    target: idbTarget,
    models: { Todo: { store: "todos", key, fields: { id: "String", slug: "String" } } },
  });
}

const withNote = defineContract({
  family: idbFamily,
  target: idbTarget,
  models: { Todo: { store: "todos", key: "id", fields: { id: "String", slug: "String", note: "String?" } } },
});

let cwd: string;
let migrationsDir: string;
let contractPath: string;
let output: string;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "idb-migration-new-test-"));
  migrationsDir = join(cwd, "migrations");
  contractPath = join(cwd, "contract.json");
  output = "";
});

afterEach(() => rm(cwd, { recursive: true, force: true }));

const collect = (line: string) => void (output += line);
const options = (spaceId?: string) => ({
  migrationsDir,
  contractPath,
  out: collect,
  err: collect,
  ...(spaceId !== undefined && { spaceId }),
});
const emit = (contract: unknown) => writeFile(contractPath, JSON.stringify(contract), "utf-8");
const readJson = async (...path: string[]) => JSON.parse(await readFile(join(...path), "utf-8")) as unknown;

/** Every file under the project, with its content, to show that a refusal wrote nothing. */
async function files(): Promise<Record<string, string>> {
  const entries = await readdir(cwd, { recursive: true, withFileTypes: true });
  const paths = entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
  return Object.fromEntries(await Promise.all(paths.map(async (path) => [path, await readFile(path, "utf-8")])));
}

async function findPackage(dir: string, slug: string): Promise<string> {
  const name = (await readdir(dir)).find((entry) => entry.endsWith(`_${slug}`));
  expect(name).toBeDefined();
  return join(dir, name!);
}

describe("migrationNew", () => {
  it("creates an empty migration for a refused change, which passes preflight once it is written", async () => {
    await emit(byId);
    expect(await migrationPlan(options())).toBe(0);
    const bundlePath = join(cwd, "contract-space.generated.ts");
    const bundle = await readFile(bundlePath, "utf-8");

    await emit(bySlug);
    await expect(migrationPlan({ ...options(), name: "rekey" })).rejects.toThrow("keyPath");
    output = "";
    expect(await migrationNew({ ...options(), name: "rekey" })).toBe(0);

    const dir = await findPackage(join(migrationsDir, "app"), "rekey");
    expect(await readJson(dir, "ops.json")).toEqual([]);
    expect(await readJson(dir, "migration.json")).toMatchObject({
      from: byId.storage.storageHash,
      to: bySlug.storage.storageHash,
    });
    expect(await readJson(migrationsDir, "snapshots", bySlug.storage.storageHash, "contract.json")).toEqual(
      JSON.parse(JSON.stringify(bySlug))
    );
    // An app that bundled the empty migration would record the new contract without changing the store.
    expect(await readFile(bundlePath, "utf-8")).toBe(bundle);
    expect(output).toContain("npx tsx ");
    expect(output).toContain("npx prisma-idb migration contract-space");

    const preflight = () => runPreflight({ migrationsDir, contractPath, out: collect, err: collect });
    expect(await preflight()).not.toBe(0);

    const source = await readFile(join(dir, "migration.ts"), "utf-8");
    const written = source
      .replace("MigrationCLI }", "MigrationCLI, createObjectStoreOp, dropObjectStoreOp }")
      .replace(
        /\/\/ Add this migration's operations here.*/,
        'dropObjectStoreOp("todos"), createObjectStoreOp("todos", { keyPath: "slug" }),'
      );
    await writeFile(join(dir, "migration.ts"), written, "utf-8");
    await symlink(fileURLToPath(new URL("../node_modules", import.meta.url)), join(cwd, "node_modules"), "dir");
    await writeFile(join(cwd, "package.json"), JSON.stringify({ type: "module" }));
    await promisify(execFile)(process.execPath, ["--import", import.meta.resolve("tsx"), join(dir, "migration.ts")]);
    expect(await readJson(dir, "ops.json")).toHaveLength(2);
    expect(await preflight()).toBe(0);
  });

  const bundle = () => generateContractSpace({ ...options(), outPath: join(cwd, "contract-space.generated.ts") });

  it.each([
    { name: "plan with the same contract", emitted: bySlug, run: () => migrationPlan({ ...options(), name: "next" }) },
    { name: "plan with a newer contract", emitted: withNote, run: () => migrationPlan({ ...options(), name: "next" }) },
    { name: "contract-space", emitted: bySlug, run: bundle },
    {
      name: "plan for an extension",
      emitted: withNote,
      spaceId: "idb-sync",
      run: () => migrationPlan({ ...options("idb-sync"), name: "next" }),
    },
  ])("$name writes nothing while the new migration has no operations", async ({ emitted, spaceId, run }) => {
    await emit(byId);
    expect(await migrationPlan(options(spaceId))).toBe(0);
    await emit(bySlug);
    expect(await migrationNew({ ...options(spaceId), name: "rekey" })).toBe(0);
    await emit(emitted);
    const before = await files();
    output = "";
    expect(await run()).toBe(1);
    expect(output).toMatch(/_rekey has no operations yet/);
    expect(await files()).toEqual(before);
  });

  it("bundles a migration that is empty on purpose, once its placeholder comment is gone", async () => {
    await emit(byId);
    expect(await migrationPlan(options())).toBe(0);
    await emit(bySlug);
    expect(await migrationNew({ ...options(), name: "rekey" })).toBe(0);
    const file = join(await findPackage(join(migrationsDir, "app"), "rekey"), "migration.ts");
    await writeFile(file, (await readFile(file, "utf-8")).replace(/\/\/ Add this migration's.*/, ""), "utf-8");
    expect(await bundle()).toBe(0);
    expect(await readFile(join(cwd, "contract-space.generated.ts"), "utf-8")).toContain("_rekey/ops.json");
  });

  it("creates an extension's migration next to its others and pins the new head", async () => {
    await emit(byId);
    expect(await migrationPlan(options("idb-sync"))).toBe(0);
    await emit(bySlug);
    expect(await migrationNew({ ...options("idb-sync"), name: "rekey" })).toBe(0);
    const dir = await findPackage(migrationsDir, "rekey");
    expect(await readJson(dir, "migration.json")).toMatchObject({ from: byId.storage.storageHash });
    expect(await readJson(migrationsDir, "refs", "head.json")).toMatchObject({ hash: bySlug.storage.storageHash });
  });

  it.skipIf(process.platform === "win32").each([
    { dirName: "custom migrations", spaceId: undefined },
    { dirName: "author's $HOME migrations", spaceId: "idb-sync" },
  ])("prints a shell command with one migration path argument for $dirName", async ({ dirName, spaceId }) => {
    migrationsDir = join(cwd, dirName);
    await emit(byId);
    expect(await migrationPlan(options(spaceId))).toBe(0);
    await emit(bySlug);
    output = "";
    expect(await migrationNew({ ...options(spaceId), name: "rekey" })).toBe(0);

    const dir = await findPackage(spaceId === undefined ? join(migrationsDir, "app") : migrationsDir, "rekey");
    const argument = output.match(/^ {2}2\. Write ops\.json: npx tsx (.*)$/m)?.[1];
    expect(argument).toBeDefined();
    const { stdout } = await promisify(execFile)("/bin/sh", ["-c", `printf '%s\\0' ${argument!}`]);
    expect(stdout.split("\0")).toEqual([relative(process.cwd(), join(dir, "migration.ts")), ""]);
  });

  it.each([
    { command: "new", run: migrationNew },
    { command: "plan", run: migrationPlan },
  ])("migration $command keeps a migration that already has the new one's folder name", async ({ run }) => {
    // The folder name holds the minute and the slug, so two migrations can ask for the same one.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await emit(byId);
      expect(await migrationPlan({ ...options(), name: "todos" })).toBe(0);
      await emit(withNote);
      const before = await files();
      await expect(run({ ...options(), name: "todos" })).rejects.toMatchObject({
        code: "MIGRATION.DIR_EXISTS",
        message: expect.stringContaining("Pass a different --name"),
      });
      expect(await files()).toEqual(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { command: "new", run: migrationNew },
    { command: "plan", run: migrationPlan },
  ])("migration $command refuses to return an extension to an earlier contract", async ({ run }) => {
    await emit(byId);
    expect(await migrationPlan(options("idb-sync"))).toBe(0);
    await emit(withNote);
    expect(await migrationPlan({ ...options("idb-sync"), name: "add_note" })).toBe(0);
    await emit(byId);
    const before = await files();
    expect(await run({ ...options("idb-sync"), name: "revert" })).toBe(1);
    expect(output).toContain("already appears in the migration chain");
    expect(await files()).toEqual(before);
  });

  it.each([
    { name: "there are no migrations yet", chain: [], emitted: byId, message: "prisma-idb migration plan" },
    {
      name: "the contract is unchanged",
      chain: [byId],
      emitted: byId,
      message: "already ends at the emitted contract",
    },
    {
      name: "the contract returns to an earlier one",
      chain: [byId, withNote],
      emitted: byId,
      message: "already appears in the migration chain",
    },
    {
      name: "the contract has no storage hash",
      chain: [byId],
      emitted: { storage: {} },
      message: "has no storage hash",
    },
  ])("writes nothing when $name", async ({ chain, emitted, message }) => {
    for (const [index, contract] of chain.entries()) {
      await emit(contract);
      expect(await migrationPlan({ ...options(), name: `step_${index}` })).toBe(0);
    }
    await emit(emitted);
    const before = await files();
    output = "";
    expect(await migrationNew({ ...options(), name: "manual" })).toBe(1);
    expect(output).toContain(message);
    expect(await files()).toEqual(before);
  });
});
