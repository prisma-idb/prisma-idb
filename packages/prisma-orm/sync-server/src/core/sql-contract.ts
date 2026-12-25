import { readFile } from "node:fs/promises";
import type { ContractConfig } from "@prisma/orm-framework/config/config-types";
import type { ControlPolicy } from "@prisma/orm-framework/contract/types";
import { buildSymbolTable, createBinder, mapPslDiagnostics } from "@prisma/orm-framework/psl-parser";
import { hasPslInterpreter, withSeedDiagnostics } from "@prisma/orm-framework/psl-parser/interpret";
import { parse } from "@prisma/orm-framework/psl-parser/syntax";
import { notOk, ok } from "@prisma/orm-framework/utils/result";
import { applySpecifierDefaultControlPolicy } from "@prisma/orm-framework/contract/apply-specifier-default-control-policy";
import { prismaContract, type PrismaContractOptions } from "@prisma/orm-family-sql/contract-psl/provider";
import { prepareSqlSchemaWithSync } from "./changelog-schema";

/**
 * Reads `schemaPath` once, runs it through `prepareSqlSchemaWithSync`, and
 * hands the *text* straight to the SQL family's own parse → interpret →
 * control-policy pipeline — no generated `.prisma` file lands on disk.
 *
 * `@prisma/orm-family-sql`'s own `prismaContract(schemaPath, options)`
 * always `readFile()`s its argument, with no hook to inject text instead
 * (github.com/prisma/orm#30115). This works around that today by
 * decomposing it: call the real `prismaContract` to get a `source` whose
 * `interpret` is the target-specific closure we don't want to reimplement
 * (`options.target`, `options.createNamespace`, etc. all live there), then
 * replace only `load` with a version that transforms the schema text
 * in-memory instead of pointing at a second file. The transformed text
 * still flows through the same parse → symbol-table → interpret →
 * `applySpecifierDefaultControlPolicy` steps `prismaContract` itself runs, so
 * `storageHash` and diagnostics behave identically to the file-based path.
 *
 * To use the result with `@prisma/orm-postgres`, pass it as the `contract` of
 * that package's `defineConfig`.
 */
export function sqlContractWithSync(schemaPath: string, options: PrismaContractOptions): ContractConfig {
  return withSyncSchema(prismaContract(schemaPath, options), schemaPath, options.defaultControlPolicy);
}

/** Replaces how `config` loads its Prisma schema, so the contract gets the sync models. See {@link sqlContractWithSync}. */
export function withSyncSchema(
  config: ContractConfig,
  schemaPath: string,
  defaultControlPolicy?: ControlPolicy,
  /** A `capabilities` block to add to a schema that has none, when the config lists no capabilities either. */
  defaultCapabilitiesBlock?: string
): ContractConfig {
  const { source } = config;
  if (!hasPslInterpreter(source)) {
    throw new Error("The sync contract needs a source that reads a Prisma schema.");
  }

  return {
    ...config,
    source: {
      ...source,
      async load(context) {
        const [absoluteSchemaPath] = context.resolvedInputs;
        if (absoluteSchemaPath === undefined) {
          throw new Error(
            "sqlContractWithSync: context.resolvedInputs is empty. The CLI config loader should populate it positional-matched with source.inputs."
          );
        }

        let raw: string;
        try {
          raw = await readFile(absoluteSchemaPath, "utf-8");
        } catch (error) {
          const message = String(error);
          return notOk({
            summary: `Failed to read Prisma schema at "${schemaPath}"`,
            diagnostics: [
              {
                code: "PSL_SCHEMA_READ_FAILED",
                message,
                sourceId: schemaPath,
              },
            ],
          });
        }

        const read = (schema: string) => {
          const { document, sources, diagnostics: parseDiagnostics } = parse(schema, schemaPath);
          const documents = [document];
          const table = buildSymbolTable({ documents, sources, defaultNamespaceId: context.defaultNamespaceId });
          return { documents, sources, parseDiagnostics, ...table };
        };
        const schema = prepareSqlSchemaWithSync(raw);
        const written = read(schema);
        const {
          documents,
          sources,
          parseDiagnostics,
          symbolTable,
          diagnostics: symbolTableDiagnostics,
        } = defaultCapabilitiesBlock !== undefined && written.symbolTable.capabilities === undefined
          ? read(`${schema}\n${defaultCapabilitiesBlock}\n`)
          : written;
        const { binder, diagnostics: binderDiagnostics } = createBinder({
          capabilityMixins: source.capabilityMixins ?? [],
          symbolTable,
          sources,
          context,
        });

        const seedDiagnostics = mapPslDiagnostics(
          [...parseDiagnostics, ...symbolTableDiagnostics, ...binderDiagnostics],
          sources
        );

        const interpreted = withSeedDiagnostics(
          source.interpret({ documents, sources, symbolTable, binder }, context),
          seedDiagnostics
        );
        if (!interpreted.ok) {
          return interpreted;
        }

        return ok(applySpecifierDefaultControlPolicy(interpreted.value, defaultControlPolicy));
      },
    },
  };
}
