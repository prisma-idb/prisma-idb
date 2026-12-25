import type { PrismaConfig } from "@prisma/orm-framework/config/config-types";
import { ifDefined } from "@prisma/orm-framework/utils/defined";
import { defineConfig as definePostgresConfig, type RequiredCapabilities } from "@prisma/orm-postgres/config";
import { withSyncSchema } from "../core/sql-contract";

/** What PostgreSQL 15 has, as a schema states it. */
const POSTGRES_15_CAPABILITIES = "capabilities {\n  +postgres15\n  +postgresDriver\n}";

/**
 * Configures a shared PSL schema, emitted server contract, and Postgres connection.
 * Run `prisma-idb contract emit --config prisma.config.postgres.ts` to emit JSON,
 * declarations, and a typed default export in `<output basename>.runtime.ts`.
 */
export interface PostgresSyncConfigOptions {
  /** Path to the shared `schema.prisma` — the same file the browser/IDB config parses. */
  readonly schema: string;
  /**
   * Defaults to deriving from `schema`'s own directory (e.g.
   * `src/lib/prisma/contract.json`). Override this when that collides with
   * an IDB-family `contract.json` living alongside it.
   */
  readonly output?: string;
  readonly db?: { readonly connection?: string };
  readonly migrations?: { readonly dir?: string };
  /**
   * What the server contract needs from its database, as lists from `@prisma/orm-postgres/config`, for
   * example `[...postgres18, ...postgresDriver]`. List a newer version when your queries use one of its features.
   * Leave this out when the schema has a `capabilities` block. With neither, the contract needs what
   * PostgreSQL 15 has, the oldest version Prisma supports.
   */
  readonly requiredCapabilities?: RequiredCapabilities;
}

/**
 * The Postgres config for a sync server: `@prisma/orm-postgres`'s own
 * `defineConfig`, reading the shared schema the way `sqlContractWithSync` does.
 *
 * @example
 * ```ts
 * import { definePrismaConfig } from "@prisma/cli-engine";
 * import { defineConfig } from "@prisma-idb/sync-server/postgres";
 *
 * export default definePrismaConfig({
 *   orm: defineConfig({
 *     schema: "src/lib/prisma/schema.prisma",
 *     output: "src/lib/prisma/schema.postgres.generated.json",
 *     db: { connection: process.env.DATABASE_URL },
 *     migrations: { dir: "migrations-postgres" },
 *   }),
 * });
 * ```
 */
export function defineConfig(options: PostgresSyncConfigOptions): PrismaConfig<"sql", "postgres"> {
  const config = definePostgresConfig({
    contract: {
      path: options.schema,
      ...ifDefined("requiredCapabilities", options.requiredCapabilities),
    },
    ...ifDefined("db", options.db),
    ...ifDefined("migrations", options.migrations),
  });
  return {
    ...config,
    contract: {
      ...withSyncSchema(
        config.contract!,
        options.schema,
        undefined,
        options.requiredCapabilities === undefined ? POSTGRES_15_CAPABILITIES : undefined
      ),
      ...ifDefined("output", options.output),
    },
  };
}
