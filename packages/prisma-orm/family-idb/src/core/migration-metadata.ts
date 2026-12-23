import type { MigrationMetadata } from "@prisma/orm-framework/components/control";

/** Reads a parsed `migration.json`. The migration hash doesn't cover the format version, so it is left out. */
export function readMigrationMetadata(json: unknown): MigrationMetadata {
  const { formatVersion: _formatVersion, ...metadata } = json as MigrationMetadata & { formatVersion?: number };
  return metadata;
}
