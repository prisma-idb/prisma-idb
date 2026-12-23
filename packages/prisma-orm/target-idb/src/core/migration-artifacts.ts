import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { MigrationMetadata } from "@prisma/orm-framework/components/control";
import { structuredError } from "@prisma/orm-framework/utils/structured-error";
import { computeMigrationHash } from "@prisma/orm-toolchain/migration-tools/hash";
import { deriveProvidedInvariants } from "@prisma/orm-toolchain/migration-tools/invariants";
import { IdbMigration } from "./idb-migration";

const OPERATION_CLASSES: readonly unknown[] = ["additive", "widening", "destructive", "data"];

/** `true` when the module at `importMetaUrl` is the file node was started with, not one it imports. */
export function isDirectEntrypoint(importMetaUrl: string): boolean {
  const entrypoint = process.argv[1];
  if (!entrypoint) return false;
  try {
    return realpathSync(fileURLToPath(importMetaUrl)) === realpathSync(entrypoint);
  } catch {
    return false;
  }
}

/** Prints `migration.json`. The format version is not part of the metadata, so the migration hash doesn't cover it. */
export function printMigrationMetadata(metadata: MigrationMetadata): string {
  return JSON.stringify({ formatVersion: 1, ...metadata }, null, 2);
}

/** Explains what is wrong with an operation's shared fields, or returns `undefined` when they are valid. */
function describeInvalidOperation(op: unknown): string | undefined {
  if (op === null || typeof op !== "object") return "must be an object";
  const { id, label, operationClass, invariantId } = op as Record<string, unknown>;
  if (typeof id !== "string") return "id must be a string";
  if (typeof label !== "string") return "label must be a string";
  if (!OPERATION_CLASSES.includes(operationClass)) {
    return `operationClass must be one of ${OPERATION_CLASSES.join(", ")}`;
  }
  if (invariantId !== undefined && typeof invariantId !== "string") return "invariantId must be a string";
  return undefined;
}

/**
 * Builds the text of `ops.json` and `migration.json` for a migration, without writing them.
 *
 * `existing` is the metadata already on disk. Its `createdAt` is kept, so running a migration again
 * doesn't change its hash.
 */
export async function buildMigrationArtifacts(
  migration: IdbMigration,
  existing: Partial<MigrationMetadata> | null
): Promise<{ readonly opsJson: string; readonly metadataJson: string }> {
  const pending: unknown = IdbMigration.readOperations(migration);
  if (!Array.isArray(pending)) {
    throw structuredError("MIGRATION.PLAN_NOT_ARRAY", "operations must be an array", {
      why: "The migration's `operations` getter returned a value that is not an array.",
      fix: "Return an array of migration operations from the `operations` getter.",
    });
  }
  const ops = (await Promise.all(pending)) as Parameters<typeof computeMigrationHash>[1];
  ops.forEach((op: unknown, index) => {
    const reason = describeInvalidOperation(op);
    if (reason === undefined) return;
    throw structuredError("MIGRATION.INVALID_OPERATION_ENTRY", "Migration operation entry is malformed", {
      why: `The operation at index ${index} is invalid: ${reason}.`,
      fix: "Build each operation with a factory from @prisma-idb/target-idb/migration.",
    });
  });

  const { from, to } = migration.describe();
  if ((from !== null && (typeof from !== "string" || from === "")) || typeof to !== "string") {
    throw structuredError("MIGRATION.DESCRIBE_INVALID", "describe() returned invalid metadata", {
      why: "`from` must be a contract hash or null, and `to` must be a contract hash.",
      fix: "Return { from: string | null, to: string } from describe().",
    });
  }

  const metadata = {
    from,
    to,
    providedInvariants: deriveProvidedInvariants(ops),
    createdAt: existing?.createdAt ?? new Date().toISOString(),
  };
  return {
    opsJson: JSON.stringify(ops, null, 2),
    metadataJson: printMigrationMetadata({ ...metadata, migrationHash: computeMigrationHash(metadata, ops) }),
  };
}
