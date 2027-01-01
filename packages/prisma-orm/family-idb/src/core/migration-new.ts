import { IdbMigrationPlanner } from "@prisma-idb/target-idb/migration";
import { computeMigrationHash } from "@prisma/orm-toolchain/migration-tools/hash";
import { join } from "pathe";
import { IDB_MIGRATION_MODULE } from "./generated-file-modules";
import { formatMigrationDirName } from "./migration-dir-name";
import { addMissingFormatVersions } from "./migration-metadata";
import {
  openMigrationSpace,
  readEmittedContract,
  readMigrationChain,
  refuseRepeatedDestination,
  writeMigrationPackage,
  type MigrationPlanOptions,
} from "./migration-plan";

/** Input paths, naming, and output hooks for scaffolding a hand-written migration. */
export type MigrationNewOptions = Pick<
  MigrationPlanOptions,
  "migrationsDir" | "contractPath" | "spaceId" | "out" | "err"
> & { readonly name: string };

/**
 * Writes a migration package with no operations, from the newest migration on disk to the emitted
 * contract, for the author to fill in. It never compares the two contracts, so it also works for
 * changes `migration plan` refuses.
 *
 * It leaves the generated contract-space module alone, because bundling the empty migration would
 * mark databases as migrated without changing them.
 *
 * Returns the exit code: 0 on success, 1 when no package was written.
 */
export async function migrationNew(opts: MigrationNewOptions): Promise<number> {
  const space = await openMigrationSpace(opts, "migration new");
  if (space === undefined) return 1;
  const { existingDirs, ...ctx } = space;

  if (existingDirs.length === 0) {
    ctx.err(
      `migration new: no existing migrations found under ${ctx.dirLabel}.\n` +
        "Run `prisma-idb migration plan` to create the first one, which creates every store.\n"
    );
    return 1;
  }

  const chain = await readMigrationChain(ctx, existingDirs);
  if (chain === undefined) return 1;
  const emitted = await readEmittedContract(ctx);
  if (emitted === undefined) return 1;

  const fromHash = chain.head.metadata.to;
  const toHash = (emitted.json as { storage?: { storageHash?: unknown } } | null)?.storage?.storageHash;
  if (typeof toHash !== "string") {
    ctx.err(
      `migration new: ${ctx.contractPath} has no storage hash.\n` +
        "Run `prisma-idb contract emit` to regenerate the contract file.\n"
    );
    return 1;
  }
  if (fromHash === toHash) {
    ctx.err(
      `migration new: the newest migration, ${chain.head.dirName}, already ends at the emitted contract. No migration package was written.\n` +
        "If you changed the schema, run `prisma-idb contract emit` first. To change what the newest migration does, edit its migration.ts.\n"
    );
    return 1;
  }
  if (refuseRepeatedDestination(ctx, chain.ordered, toHash)) return 1;

  const timestamp = new Date();
  const dirName = formatMigrationDirName(timestamp, opts.name);
  const baseMetadata = { from: fromHash, to: toHash, providedInvariants: [], createdAt: timestamp.toISOString() };
  const plan = new IdbMigrationPlanner().emptyMigration(
    {
      packageDir: join(ctx.targetDir, dirName),
      fromHash,
      toHash,
      snapshotsImportPath: ctx.isAppSpace ? "../../snapshots" : "../snapshots",
    },
    ctx.spaceId
  );

  await writeMigrationPackage(ctx, {
    dirName,
    ops: [],
    metadata: { ...baseMetadata, migrationHash: computeMigrationHash(baseMetadata, []) },
    migrationTsContent: plan.renderTypeScript(IDB_MIGRATION_MODULE),
    contractRaw: emitted.raw,
    providedInvariants: [],
    fromLabel: fromHash,
    toHash,
    logVerb: "Created an empty migration",
  });
  if (!ctx.isAppSpace) await addMissingFormatVersions(ctx.targetDir, existingDirs, ctx.out);

  const file = `${ctx.dirLabel}${dirName}/migration.ts`;
  const shellFile = /^[\w./-]+$/.test(file) ? file : `'${file.replace(/'/g, "'\\''")}'`;
  const steps = [
    `Add the operations to ${file}`,
    `Write ops.json: npx tsx ${shellFile}`,
    ...(ctx.isAppSpace
      ? [
          "Bundle the migrations: npx prisma-idb migration contract-space",
          "Check them: npx prisma-idb migration preflight",
        ]
      : []),
  ];
  ctx.out(
    `Next steps (repeat any --config, --contract or --migrations-dir you passed):\n${steps.map((step, index) => `  ${index + 1}. ${step}\n`).join("")}`
  );
  return 0;
}
