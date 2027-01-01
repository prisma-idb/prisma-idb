import type { AnyCommand } from "@prisma/cli-engine";
import { defineCommandFamily } from "@prisma/cli-engine";
import { contractEmitCommand } from "./contract-emit";
import { ormConfigSection } from "./config-section";
import { migrationContractSpaceCommand } from "./migration/contract-space";
import { migrationNewCommand } from "./migration/new";
import { migrationPlanCommand } from "./migration/plan";
import { migrationPreflightCommand } from "./migration/preflight";

const commands: Readonly<Record<string, AnyCommand>> = {
  "contract emit": contractEmitCommand,
  "migration plan": migrationPlanCommand,
  "migration new": migrationNewCommand,
  "migration contract-space": migrationContractSpaceCommand,
  "migration preflight": migrationPreflightCommand,
};

/**
 * The unit this package contributes to a `@prisma/cli-engine` shell: its
 * config section (reused from the ORM family, see `config-section.ts`) and
 * its typed contract emission and IDB migration commands. The latter have no
 * generic equivalent — the real `prisma` CLI's
 * `migration new`/`plan`/etc. work against a live database or a SQL/Mongo
 * on-disk model; ours works against `fake-indexeddb` and a hand-rolled
 * contract-space convention.
 */
export const idbCommandFamily = defineCommandFamily({
  configSection: ormConfigSection,
  commands,
});
