import "dotenv/config";
import pg from "pg";
import postgres, { type PostgresClient } from "@prisma/orm-postgres/runtime";
import { createSyncServer } from "@prisma-idb/sync-server";
import type { SyncServerContract } from "@prisma-idb/sync-server";
import type { Contract } from "./fixtures/schema.generated.d";
import contractJson from "./fixtures/schema.generated.runtime";
import { sqlGetKeyField } from "../src/core/get-key-field";
import { ormRootFor } from "../src/core/orm-root";

/**
 * The real contract emitted from test/fixtures/schema.prisma (User (root)
 * <- Board (ownerId) <- Todo (boardId), plus the SQL-flavored `Changelog`
 * `sqlContractWithSync` appends) — this package's own suite runs
 * against a real Postgres client built from this, not a hand-rolled fake.
 */
export const testContract: SyncServerContract = contractJson;

/**
 * The client-projected contract: the server contract minus the synthetic,
 * server-only `Changelog` model (and its enum), as `@idb.exclude` would drop it.
 */
export const testClientContract = (() => {
  const {
    models,
    enum: enums,
    ...rest
  } = contractJson.domain.namespaces.public as unknown as {
    models: Record<string, unknown>;
    enum: Record<string, unknown>;
  };
  const without = (entries: Record<string, unknown>, name: string) =>
    Object.fromEntries(Object.entries(entries).filter(([key]) => key !== name));
  return {
    ...contractJson,
    domain: {
      namespaces: {
        public: {
          ...rest,
          models: Object.fromEntries(
            Object.entries(models).filter(
              ([name]) =>
                ![
                  "Changelog",
                  "SyncRowVersion",
                  "NumericTenant",
                  "NumericItem",
                  "BigUser",
                  "BigItem",
                  "Lookup",
                  "OwnerBridge",
                  "UuidUser",
                  "UuidItem",
                  "BytesUser",
                  "BytesItem",
                  "PrivateNote",
                  "Profile",
                  "ProfileTask",
                ].includes(name)
            )
          ),
          enum: without(enums, "ChangeOperation"),
        },
      },
    },
  } as unknown as SyncServerContract;
})();

export const testSyncServer = createSyncServer({
  contract: testContract,
  clientContract: testClientContract,
  rootModel: "User",
  getKeyField: (contract, model) => sqlGetKeyField(contract, model),
});

/** The client projection of the BigInt-keyed models alone, rooted at `BigUser`. */
export const testBigClientContract: SyncServerContract = {
  ...testClientContract,
  domain: {
    namespaces: {
      public: {
        ...testClientContract.domain.namespaces["public"]!,
        models: Object.fromEntries(
          Object.entries(testContract.domain.namespaces["public"]!.models).filter(([name]) =>
            ["BigUser", "BigItem"].includes(name)
          )
        ),
      },
    },
  },
};

export const testBigSyncServer = createSyncServer({
  contract: testContract,
  clientContract: testBigClientContract,
  rootModel: "BigUser",
  getKeyField: sqlGetKeyField,
});

function requiredDatabaseUrl(): string {
  const url = process.env["DATABASE_URL"];
  if (!url) {
    throw new Error("DATABASE_URL is not set — copy .env.example to .env first.");
  }
  return url;
}

const client: PostgresClient<Contract> = postgres<Contract>({ contract: contractJson });
// A second, independent connection to the same database, used only for
// `resetTestDb`'s TRUNCATE — deliberately not routed through the ORM
// client, whose `.deleteFirst()`/`.deleteAll()` refuse to run unfiltered.
const resetPool = new pg.Pool({ connectionString: requiredDatabaseUrl() });

let connected: Promise<unknown> | null = null;

/** The real Prisma 8 Postgres client — connects once, reused across the suite. */
export async function testDb(): Promise<typeof client> {
  if (!connected) {
    connected = client.connect({ url: requiredDatabaseUrl() }).catch((err: unknown) => {
      connected = null;
      throw err;
    });
  }
  await connected;
  return client;
}

export async function closeTestDb(): Promise<void> {
  await client.close();
  await resetPool.end();
}

// Table names come from the emitted contract rather than being hard-coded,
// so a change in the ORM's default naming (rc.12 stopped lowercasing model
// names) can't leave this helper truncating tables that don't exist.
const fixtureTables = Object.entries(
  (contractJson.storage as { namespaces: Record<string, { entries: { table: Record<string, unknown> } }> }).namespaces
).flatMap(([namespace, { entries }]) => Object.keys(entries.table).map((table) => `"${namespace}"."${table}"`));

/** Empties every fixture table between tests — a real TRUNCATE, not a mock reset. */
export async function resetTestDb(): Promise<void> {
  await resetPool.query(`TRUNCATE TABLE ${fixtureTables.join(", ")} RESTART IDENTITY CASCADE`);
}

/**
 * Inserts fixture rows through the real ORM, in the order given — callers
 * are responsible for parent-before-child ordering (`User` before `Board`
 * before `Todo`), the same FK-dependency order Postgres itself requires.
 */
export async function seed(
  db: Awaited<ReturnType<typeof testDb>>,
  rows: Partial<
    Record<
      | "User"
      | "Board"
      | "Todo"
      | "Changelog"
      | "Meal"
      | "Recipe"
      | "FoodEntry"
      | "RecipeIngredient"
      | "AlternateParent"
      | "AlternateEntry"
      | "Lookup"
      | "OwnerBridge"
      | "PrivateNote",
      Record<string, unknown>[]
    >
  >
): Promise<void> {
  for (const [model, modelRows] of Object.entries(rows)) {
    for (const row of modelRows ?? []) {
      await ormRootFor(db, model).select("id").create(row);
    }
  }
}
