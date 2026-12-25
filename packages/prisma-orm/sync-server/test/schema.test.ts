import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createControlStack } from "@prisma/orm-framework/components/control";
import type { ContractSourceContext } from "@prisma/orm-framework/config/config-types";
import postgresPackRef from "@prisma/orm-target-postgres/target/pack";
import { postgresCreateNamespace } from "@prisma/orm-target-postgres/target/types";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { postgres15, postgresDriver } from "@prisma/orm-postgres/config";
import { defineConfig, type PostgresSyncConfigOptions } from "../src/exports/postgres";
import { sqlContractWithSync } from "../src/exports/schema";

const postgresContractOptions = {
  target: postgresPackRef,
  createNamespace: postgresCreateNamespace,
};

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "sync-server-schema-test-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("sqlContractWithSync", () => {
  it("derives inputs/output the same way prismaContract does, without touching disk", () => {
    const schemaPath = join(dir, "schema.prisma");
    const config = sqlContractWithSync(schemaPath, postgresContractOptions);

    expect(config.source.format).toBe("psl");
    expect(config.source.inputs).toEqual([schemaPath]);
    expect(config.output).toBe(join(dir, "contract.json"));
  });

  it("respects an explicit output override", () => {
    const schemaPath = join(dir, "schema.prisma");
    const config = sqlContractWithSync(schemaPath, { ...postgresContractOptions, output: join(dir, "out.json") });

    expect(config.output).toBe(join(dir, "out.json"));
  });

  it("surfaces a read failure as a NotOk PSL_SCHEMA_READ_FAILED diagnostic, never a thrown error", async () => {
    const schemaPath = join(dir, "schema.prisma");
    const missingPath = join(dir, "does-not-exist.prisma");
    const config = sqlContractWithSync(schemaPath, postgresContractOptions);

    // The read failure short-circuits before any other context field is
    // read, so only `resolvedInputs` needs a real value here.
    const context = { resolvedInputs: [missingPath] } as unknown as ContractSourceContext;
    const result = await config.source.load(context);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.diagnostics).toHaveLength(1);
      expect(result.failure.diagnostics[0]?.code).toBe("PSL_SCHEMA_READ_FAILED");
    }
  });

  // Runs the real parse → symbol table → interpret path against the assembled
  // Postgres control stack, the same context `prisma contract emit` builds.
  describe("load against the Postgres control stack", () => {
    /** Loads the transformed schema through the same Postgres stack as contract emit. */
    async function loadSchema(schema: string, options?: Pick<PostgresSyncConfigOptions, "requiredCapabilities">) {
      const schemaPath = join(dir, "schema.prisma");
      await writeFile(schemaPath, schema, "utf-8");
      const config = defineConfig({ schema: schemaPath, ...options });
      const stack = createControlStack(config);
      const context: ContractSourceContext = {
        composedExtensions: stack.extensions.map((e) => e.id),
        composedExtensionContracts: stack.extensionContracts,
        authoringContributions: stack.authoringContributions,
        codecLookup: stack.codecLookup,
        dataTypes: stack.dataTypes,
        defaultNamespaceId: stack.target.defaultNamespaceId,
        controlMutationDefaults: stack.controlMutationDefaults,
        generatorFunctions: stack.generatorFunctions,
        resolvedInputs: [schemaPath],
      };
      return { schemaPath, result: await config.contract!.source.load(context) };
    }

    it("builds a SQL contract with the injected Changelog, minus @idb.exclude", async () => {
      const { result } = await loadSchema(`model User {
  id     String @id
  name   String
  secret String @idb.exclude
}
model AuditLog {
  id String @id
  @@idb.exclude
}
`);
      if (!result.ok) {
        throw new Error(result.failure.diagnostics.map((d) => `[${d.code}] ${d.message}`).join("\n"));
      }
      expect(result.value).toMatchObject({
        domain: {
          namespaces: {
            public: {
              models: {
                User: { fields: { secret: { type: { kind: "scalar", codecId: "pg/text@1" } } } },
                AuditLog: { fields: { id: { type: { kind: "scalar", codecId: "pg/text@1" } } } },
                Changelog: {
                  fields: {
                    keyPath: { type: { kind: "scalar", codecId: "pg/text@1" } },
                    operation: { valueSet: { entityKind: "enum", entityName: "ChangeOperation" } },
                  },
                },
              },
            },
          },
        },
        execution: {
          mutations: {
            defaults: expect.arrayContaining([
              expect.objectContaining({
                ref: expect.objectContaining({ entry: "Changelog", field: "id" }),
                onCreate: { kind: "generator", id: "uuidv7" },
              }),
            ]),
          },
        },
      });
    });

    it("reads a plain Decimal as text, and leaves one with arguments and other uses of the word alone", async () => {
      const { result } = await loadSchema(`model Price {
  id      String @id
  amount  Decimal
  amounts Decimal[]
  exact   Decimal(precision: 10, scale: 2)
  label   String @default("Decimal") // Decimal
}
`);
      if (!result.ok) {
        throw new Error(result.failure.diagnostics.map((d) => `[${d.code}] ${d.message}`).join("\n"));
      }
      const text = { type: { codecId: "pg/numeric@1" } };
      expect(result.value.domain.namespaces["public"]?.models["Price"]?.fields).toMatchObject({
        amount: text,
        amounts: text,
        exact: { type: { codecId: "pg/numeric-bignumber@1" } },
      });
    });

    // Leaves out the driver, so it differs from the default.
    const databaseOnly = [...postgres15];
    it.each([
      {
        source: "PostgreSQL 15 by default",
        block: "",
        listed: undefined,
        expected: [...postgres15, ...postgresDriver],
      },
      {
        source: "the schema's block",
        block: "capabilities {\n  +postgres15\n}\n",
        listed: undefined,
        expected: databaseOnly,
      },
      { source: "the config's list", block: "", listed: databaseOnly, expected: databaseOnly },
    ])("takes the required capabilities from $source", async ({ block, listed, expected }) => {
      const { result } = await loadSchema(
        `${block}model User {\n  id String @id\n}\n`,
        listed && { requiredCapabilities: listed }
      );
      if (!result.ok) {
        throw new Error(result.failure.diagnostics.map((d) => `[${d.code}] ${d.message}`).join("\n"));
      }
      expect([...result.value.requiredCapabilities].sort()).toEqual([...new Set<string>(expected)].sort());
    });

    it("anchors parse diagnostics to the configured schema path", async () => {
      const { schemaPath, result } = await loadSchema(`model User {
  id String @id
  name String @@@
}
`);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      const [diagnostic] = result.failure.diagnostics;
      expect(diagnostic?.sourceId).toBe(schemaPath);
      expect(diagnostic?.span?.start.line).toBe(3);
    });
  });
});
