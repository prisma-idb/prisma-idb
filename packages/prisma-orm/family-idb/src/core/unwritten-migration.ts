import { readFile } from "node:fs/promises";
import { EMPTY_MIGRATION_COMMENT } from "@prisma-idb/target-idb/migration";
import { join } from "pathe";

/**
 * Describes the first migration that still has no operations and still has the comment asking for
 * them, or returns `undefined` when there is none. An empty migration without that comment is
 * deliberate, so it isn't reported.
 *
 * A database that applies an unwritten migration records the new contract and never runs operations
 * added later, so a command must not bundle one or build on it.
 */
export async function unwrittenMigrationProblem(
  targetDir: string,
  dirLabel: string,
  dirNames: readonly string[]
): Promise<string | undefined> {
  for (const dirName of dirNames) {
    const source = await readIfExists(join(targetDir, dirName, "migration.ts"));
    if (source === undefined || !source.includes(EMPTY_MIGRATION_COMMENT)) continue;
    const ops = await readIfExists(join(targetDir, dirName, "ops.json"));
    if (ops !== undefined && !/^\s*\[\s*\]\s*$/.test(ops)) continue;
    return (
      `migration ${dirLabel}${dirName} has no operations yet. Nothing was written.\n` +
      "Add its operations to migration.ts and run that file to write ops.json. " +
      "If the migration needs no operations, delete the comment that asks for them.\n"
    );
  }
  return undefined;
}

async function readIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}
