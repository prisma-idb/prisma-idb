import { readFile, writeFile } from "node:fs/promises";
import { printMigrationMetadata } from "@prisma-idb/target-idb/migration";
import type { MigrationMetadata } from "@prisma/orm-framework/components/control";
import { join, relative } from "pathe";

/** Reads a parsed `migration.json`. The migration hash doesn't cover the format version, so it is left out. */
export function readMigrationMetadata(json: unknown): MigrationMetadata {
  const { formatVersion: _formatVersion, ...metadata } = json as MigrationMetadata & { formatVersion?: number };
  return metadata;
}

/**
 * Adds the format version to each package's `migration.json` that has none, because it was planned before
 * Prisma 8.0.1, which refuses such a file. The packages stay valid: their hashes don't cover the version.
 */
export async function addMissingFormatVersions(
  packagesDir: string,
  dirNames: readonly string[],
  out: (line: string) => void
): Promise<void> {
  for (const dirName of dirNames) {
    const path = join(packagesDir, dirName, "migration.json");
    const stored = JSON.parse(await readFile(path, "utf-8")) as MigrationMetadata;
    if ("formatVersion" in stored) continue;
    await writeFile(path, printMigrationMetadata(stored), "utf-8");
    out(`Added the format version to ${relative(process.cwd(), path)}\n`);
  }
}
