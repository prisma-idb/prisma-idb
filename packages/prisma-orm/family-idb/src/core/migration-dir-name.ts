import { structuredError } from "@prisma/orm-framework/utils/structured-error";

const MAX_SLUG_LENGTH = 64;

/** Names a migration directory `<YYYYMMDD>T<HHMM>_<slug>`, in UTC. */
export function formatMigrationDirName(timestamp: Date, name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
  if (slug === "") {
    throw structuredError("MIGRATION.INVALID_NAME", "Invalid migration name", {
      why: `The name "${name}" has no letters or digits.`,
      fix: "Pass a name with at least one letter or digit, for example --name add_users.",
    });
  }
  const stamp = timestamp.toISOString().replace(/[-:]/g, "").slice(0, "YYYYMMDDTHHMM".length);
  return `${stamp}_${slug.slice(0, MAX_SLUG_LENGTH)}`;
}
