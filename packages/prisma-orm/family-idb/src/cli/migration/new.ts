import { flag } from "@prisma/cli-engine";
import { CliStructuredError, notOk, ok } from "@prisma/cli-engine/protocol";
import { createCollectingSink, presentationsFromSink } from "../collecting-sink";
import { defineIdbCommand } from "../define-command";
import { requireContractPath, resolveMigrationsDir } from "./paths";

export const migrationNewCommand = defineIdbCommand({
  help: {
    summary: "Create an empty IDB migration package to write by hand",
    description:
      "Writes a migration package with no operations, from the newest migration on disk to the\n" +
      "emitted contract. Use it for a change `migration plan` refuses, then add the operations to\n" +
      "its migration.ts. Offline — never opens IndexedDB.",
    examples: ["migration new --name rekey-todos", "migration new --name rekey-outbox --space idb-sync"],
  },
  args: {
    flags: {
      name: flag.string({ brief: "Directory slug (required)", placeholder: "slug" }),
      space: flag.string({
        brief: 'Contract-space id (default: "app"). Only extension authors set this.',
        placeholder: "id",
      }),
      contract: flag.string({
        brief: "Path to contract.json (default: orm.contract.output)",
        placeholder: "path",
      }),
      migrationsDir: flag.string({
        brief: "Path to the migrations root (default: orm.migrations.dir)",
        placeholder: "path",
      }),
    },
  },
  handler: async (args, ctx) => {
    if (args.flags.name === undefined) {
      return notOk(
        new CliStructuredError("IDB-CLI.MIGRATION_NAME_REQUIRED", "migration new: --name <slug> is required.")
      );
    }
    const contractPath = requireContractPath(ctx.config, ctx.cwd, args.flags.contract);
    const migrationsDir = resolveMigrationsDir(ctx.config, ctx.cwd, args.flags.migrationsDir);

    const { migrationNew } = await import("../../core/migration-new");
    const sink = createCollectingSink();
    const exitCode = await migrationNew({
      migrationsDir,
      contractPath,
      name: args.flags.name,
      out: sink.out,
      err: sink.err,
      ...(args.flags.space !== undefined && { spaceId: args.flags.space }),
    });
    if (exitCode !== 0) {
      return notOk(new CliStructuredError("IDB-CLI.MIGRATION_NEW_FAILED", sink.fullText() || "migration new failed."));
    }
    return ok(ctx.present({ data: { exitCode } }, presentationsFromSink(sink, exitCode)));
  },
});
