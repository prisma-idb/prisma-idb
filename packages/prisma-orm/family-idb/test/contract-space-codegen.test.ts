/**
 * Imports generated contract spaces to catch unresolved paths, swapped artifacts,
 * incorrect chain order and a head that points at the wrong migration.
 * Output placement, broken chains and idempotence remain separate regressions.
 */

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ContractSpace } from "@prisma/orm-framework/components/control";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import ts from "typescript";
import { generateContractSpace } from "../src/core/contract-space-codegen";

/** A stand-in contract hash, in the form Prisma requires. */
const hashOf = (name: string) => createHash("sha256").update(name).digest("hex");

let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "idb-codegen-test-"));
  // Set up the canonical layout the codegen expects by default.
  await mkdir(join(cwd, "migrations", "app"), { recursive: true });
  await mkdir(join(cwd, "src", "lib", "prisma"), { recursive: true });
  await writeFile(
    join(cwd, "src", "lib", "prisma", "contract.json"),
    JSON.stringify({ formatVersion: 1, storage: { storageHash: hashOf("contract-x") } }),
    "utf-8"
  );

  await symlink(fileURLToPath(new URL("../node_modules", import.meta.url)), join(cwd, "node_modules"), "dir");
  await writeFile(join(cwd, "package.json"), JSON.stringify({ type: "module" }));
});

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

/** Compiles and imports the emitted module using Node, including its real JSON dependencies. */
async function importGenerated(outPath: string): Promise<ContractSpace> {
  const source = await readFile(outPath, "utf-8");
  const { outputText, diagnostics } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    reportDiagnostics: true,
    fileName: outPath,
  });
  expect(diagnostics).toEqual([]);
  const modulePath = outPath.replace(/\.ts$/, ".mjs");
  await writeFile(modulePath, outputText);
  const { stdout } = await promisify(execFile)(process.execPath, [
    "--input-type=module",
    "-e",
    `const {contractSpace} = await import(${JSON.stringify(pathToFileURL(modulePath).href)}); console.log(JSON.stringify(contractSpace));`,
  ]);
  return JSON.parse(stdout) as ContractSpace;
}

/** Resolves fixture paths and keeps CLI output out of test logs. */
function defaultPaths(base: string) {
  return {
    out: (_line: string) => {},
    err: (_line: string) => {},
    migrationsDir: join(base, "migrations"),
    contractPath: join(base, "src", "lib", "prisma", "contract.json"),
    outPath: join(base, "src", "lib", "prisma", "contract-space.generated.ts"),
  };
}

/** Writes a distinct migration package so swapped JSON imports are observable. */
async function writePackage(opts: {
  dirName: string;
  from: string | null;
  to: string;
  migrationHash?: string;
  invariants?: readonly string[];
}): Promise<void> {
  const dir = join(cwd, "migrations", "app", opts.dirName);
  await mkdir(dir, { recursive: true });
  const metadata = {
    from: opts.from,
    to: opts.to,
    migrationHash: opts.migrationHash ?? hashOf(opts.dirName),
    providedInvariants: opts.invariants ?? [],
    createdAt: new Date(2026, 0, 1).toISOString(),
  };
  await writeFile(join(dir, "migration.json"), JSON.stringify(metadata), "utf-8");
  await writeFile(
    join(dir, "ops.json"),
    JSON.stringify([{ kind: "createObjectStore", storeName: opts.dirName }]),
    "utf-8"
  );
}

// JSON import attributes require Node 20.10+ (or 18.20+ on the older LTS line).
const [nodeMajor, nodeMinor] = process.versions.node.split(".").map(Number);
const supportsJsonAttributes =
  nodeMajor! > 20 || (nodeMajor === 20 && nodeMinor! >= 10) || (nodeMajor === 18 && nodeMinor! >= 20);

describe.skipIf(!supportsJsonAttributes)("generateContractSpace", () => {
  it("emits an empty-migrations module when no packages exist", async () => {
    const exitCode = await generateContractSpace(defaultPaths(cwd));
    expect(exitCode).toBe(0);

    const output = await importGenerated(defaultPaths(cwd).outPath);
    expect(output.contractJson.storage.storageHash).toBe(hashOf("contract-x"));
    expect(output.migrations).toEqual([]);
    expect(output.headRef).toEqual({ hash: hashOf("contract-x"), invariants: [] });
  });

  it("imports migration metadata and operations in chain order and derives the final head", async () => {
    await writePackage({ dirName: "z_baseline", from: null, to: hashOf("A"), invariants: ["inv-1"] });
    await writePackage({ dirName: "a_addPosts", from: hashOf("A"), to: hashOf("B"), invariants: ["head-invariant"] });

    const exitCode = await generateContractSpace(defaultPaths(cwd));
    expect(exitCode).toBe(0);

    const output = await importGenerated(defaultPaths(cwd).outPath);
    expect(
      output.migrations.map((pkg) => ({
        dirName: pkg.dirName,
        from: pkg.metadata.from,
        to: pkg.metadata.to,
        ops: pkg.ops,
      }))
    ).toEqual([
      {
        dirName: "z_baseline",
        from: null,
        to: hashOf("A"),
        ops: [{ kind: "createObjectStore", storeName: "z_baseline" }],
      },
      {
        dirName: "a_addPosts",
        from: hashOf("A"),
        to: hashOf("B"),
        ops: [{ kind: "createObjectStore", storeName: "a_addPosts" }],
      },
    ]);
    expect(output.headRef).toEqual({ hash: hashOf("B"), invariants: ["head-invariant"] });
  });

  it("adds the format version to a package planned before files carried one", async () => {
    await writePackage({ dirName: "z_baseline", from: null, to: hashOf("A") });
    const path = join(cwd, "migrations", "app", "z_baseline", "migration.json");
    const before = JSON.parse(await readFile(path, "utf-8")) as object;

    await generateContractSpace(defaultPaths(cwd));

    expect(JSON.parse(await readFile(path, "utf-8"))).toEqual({ formatVersion: 1, ...before });
  });

  it("does not write migrations/refs/ (would collide with framework's space scanner)", async () => {
    await writePackage({ dirName: "z_baseline", from: null, to: hashOf("A") });

    await generateContractSpace(defaultPaths(cwd));

    const { existsSync } = await import("node:fs");
    expect(existsSync(join(cwd, "migrations", "refs"))).toBe(false);
  });

  it("throws on a broken chain", async () => {
    await writePackage({ dirName: "0001_v1", from: null, to: hashOf("A") });
    // Second package's `from` doesn't match first's `to`.
    await writePackage({ dirName: "0002_v2", from: hashOf("WRONG"), to: hashOf("B") });

    await expect(generateContractSpace(defaultPaths(cwd))).rejects.toThrow(/chain broken/i);
  });

  it("throws without writing when a package is unreadable, instead of skipping it", async () => {
    await writePackage({ dirName: "0001_baseline", from: null, to: hashOf("A") });
    await writePackage({ dirName: "0002_addPosts", from: hashOf("A"), to: hashOf("B") });
    await writeFile(join(cwd, "migrations", "app", "0002_addPosts", "migration.json"), "{", "utf-8");

    await expect(generateContractSpace(defaultPaths(cwd))).rejects.toThrow(
      "Migration package 0002_addPosts has an invalid migration.json"
    );
    await expect(readFile(defaultPaths(cwd).outPath, "utf-8")).rejects.toThrow(/ENOENT/);
  });

  it.each(["{", '{"operation": "createObjectStore"}'])(
    "refuses malformed operations file %s before emitting",
    async (ops) => {
      await writePackage({ dirName: "0001_baseline", from: null, to: hashOf("A") });
      await writeFile(join(cwd, "migrations", "app", "0001_baseline", "ops.json"), ops, "utf-8");

      await expect(generateContractSpace(defaultPaths(cwd))).rejects.toThrow(
        "Migration package 0001_baseline has an invalid ops.json"
      );
      await expect(readFile(defaultPaths(cwd).outPath, "utf-8")).rejects.toThrow(/ENOENT/);
    }
  );

  it("is idempotent", async () => {
    await writePackage({ dirName: "z_baseline", from: null, to: hashOf("A") });

    await generateContractSpace(defaultPaths(cwd));
    const first = await readFile(join(cwd, "src", "lib", "prisma", "contract-space.generated.ts"), "utf-8");

    await generateContractSpace(defaultPaths(cwd));
    const second = await readFile(join(cwd, "src", "lib", "prisma", "contract-space.generated.ts"), "utf-8");

    expect(first).toBe(second);
  });

  it("orders migrations by from/to chain, not by directory name", async () => {
    // Regression: a lexicographic sort put `T0337_addcomments` before `T120000_baseline`.
    await writePackage({ dirName: "20260527T0337_addcomments", from: hashOf("A"), to: hashOf("B") });
    await writePackage({ dirName: "20260527T120000_baseline", from: null, to: hashOf("A") });

    expect(await generateContractSpace(defaultPaths(cwd))).toBe(0);

    const out = await readFile(join(cwd, "src", "lib", "prisma", "contract-space.generated.ts"), "utf-8");
    expect(out.indexOf('dirName: "20260527T120000_baseline"')).toBeGreaterThan(-1);
    expect(out.indexOf('dirName: "20260527T120000_baseline"')).toBeLessThan(
      out.indexOf('dirName: "20260527T0337_addcomments"')
    );
    expect(out).toContain("hash: mig_20260527T0337_addcomments_meta.to");
  });

  it("treats a missing migrations/app directory as no migrations", async () => {
    // Early bootstrap: the contract is emitted but `migration plan` has not run yet.
    await rm(join(cwd, "migrations", "app"), { recursive: true });

    expect(await generateContractSpace(defaultPaths(cwd))).toBe(0);

    const out = await readFile(join(cwd, "src", "lib", "prisma", "contract-space.generated.ts"), "utf-8");
    expect(out).toContain("migrations: [],");
  });

  it("respects explicit migrationsDir/contractPath/outPath", async () => {
    const customMigDir = join(cwd, "custom-migs");
    const customContract = join(cwd, "custom-contract.json");
    const customOut = join(cwd, "out.ts");

    await mkdir(join(customMigDir, "app", "0001"), { recursive: true });
    await writeFile(
      customContract,
      JSON.stringify({ formatVersion: 1, storage: { storageHash: hashOf("X") } }),
      "utf-8"
    );
    await writeFile(
      join(customMigDir, "app", "0001", "migration.json"),
      JSON.stringify({
        from: null,
        to: hashOf("X"),
        migrationHash: hashOf("h"),
        providedInvariants: [],
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
      "utf-8"
    );
    await writeFile(join(customMigDir, "app", "0001", "ops.json"), "[]", "utf-8");

    const exitCode = await generateContractSpace({
      ...defaultPaths(cwd),
      migrationsDir: customMigDir,
      contractPath: customContract,
      outPath: customOut,
    });
    expect(exitCode).toBe(0);

    const output = await importGenerated(customOut);
    expect(output.migrations.map((pkg) => pkg.dirName)).toEqual(["0001"]);
    expect(output.contractJson.storage.storageHash).toBe(hashOf("X"));
    expect(output.headRef.hash).toBe(hashOf("X"));
  });
});
