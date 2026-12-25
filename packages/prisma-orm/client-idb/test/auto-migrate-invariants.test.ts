/** Auto-migration picks the path whose migrations provide the invariants the head requires. */
import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import type { ContractSpace, MigrationPackage } from "@prisma/orm-framework/components/control";
import { computeMigrationHash } from "@prisma/orm-toolchain/migration-tools/hash";
import { defineContract } from "@prisma-idb/family-idb/contract-ts";
import idbFamilyPack from "@prisma-idb/family-idb/pack";
import idbTargetPack from "@prisma-idb/target-idb/pack";
import { openAndUpgrade, type IdbDdlOp } from "@prisma-idb/target-idb/runtime";
import { createAutoMigratingIdbClient } from "../src/exports/client-auto";
import { buildContractSpaceFixture, buildExtensionContractSpaceFixture } from "./_contract-space-fixture";

const v1 = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: { User: { store: "users", key: "id", fields: { id: "String" } } },
});
const v2 = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    User: { store: "users", key: "id", fields: { id: "String" } },
    Post: { store: "posts", key: "id", fields: { id: "String" } },
  },
});

const v3 = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    User: { store: "users", key: "id", fields: { id: "String" } },
    Post: { store: "posts", key: "id", fields: { id: "String" } },
    Tag: { store: "tags", key: "id", fields: { id: "String" } },
  },
});

const chain = buildContractSpaceFixture([v1, v2]);
const [baseline, plain] = chain.migrations as [MigrationPackage, MigrationPackage];

/** A chain of three steps, for paths with an intermediate edge. */
const longChain = buildContractSpaceFixture([v1, v2, v3]);
const [step1, step2, step3] = longChain.migrations as [MigrationPackage, MigrationPackage, MigrationPackage];

function longSpace(migrations: MigrationPackage[], invariants: string[]): ContractSpace<typeof v3> {
  return { ...longChain, migrations, headRef: { hash: v3.storage.storageHash, invariants } };
}

/** Creates a database whose app marker already records `hash` and `invariants`, as an earlier build left it. */
async function seedDatabase(
  dbName: string,
  ops: readonly unknown[],
  hash: string,
  invariants: readonly string[]
): Promise<void> {
  await openAndUpgrade({
    factory: indexedDB,
    dbName,
    targetVersion: 1,
    ops: ops as readonly IdbDdlOp[],
    markers: [{ space: "app", storageHash: hash, invariants }],
  });
}

/** `pkg` with other metadata, rehashed so it passes the integrity check. */
function variant(
  pkg: MigrationPackage,
  dirName: string,
  metadata: Partial<MigrationPackage["metadata"]>
): MigrationPackage {
  const next = { ...pkg.metadata, ...metadata };
  const { migrationHash: _old, ...hashed } = next;
  return { dirName, ops: pkg.ops, metadata: { ...next, migrationHash: computeMigrationHash(hashed, pkg.ops) } };
}

/** The same step as `plain`, recorded as providing `seeded`. */
const seeding = variant(plain, "0001_v2_seeded", {
  providedInvariants: ["seeded"],
  createdAt: new Date(2026, 0, 2).toISOString(),
});

function space(migrations: MigrationPackage[], invariants: string[]): ContractSpace<typeof v2> {
  return { ...chain, migrations, headRef: { hash: v2.storage.storageHash, invariants } };
}

/** Reads a space's marker record straight from IndexedDB. */
function readMarker(
  dbName: string,
  spaceId = "app"
): Promise<{ storageHash: string; invariants: string[] } | undefined> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(dbName);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const get = db.transaction("_prisma_next_marker").objectStore("_prisma_next_marker").get(spaceId);
      get.onerror = () => reject(get.error);
      get.onsuccess = () => {
        db.close();
        resolve(get.result as { storageHash: string; invariants: string[] } | undefined);
      };
    };
  });
}

let dbCounter = 0;
describe("auto-migrate invariants", () => {
  it("takes the migration that provides a required invariant, whatever order the bundle lists them in", async () => {
    const dbName = `auto-migrate-invariants-${++dbCounter}`;
    const client = await createAutoMigratingIdbClient({
      contractSpace: space([baseline, seeding, plain], ["seeded"]),
      dbName,
    });
    await client.close();
    expect(await readMarker(dbName)).toMatchObject({ storageHash: v2.storage.storageHash, invariants: ["seeded"] });
  });

  it.each([
    {
      order: "the forged copy last",
      pick: (plainPkg: MigrationPackage, forged: MigrationPackage) => [plainPkg, forged],
    },
    {
      order: "the forged copy first",
      pick: (plainPkg: MigrationPackage, forged: MigrationPackage) => [forged, plainPkg],
    },
  ])(
    "applies the package of the edge it selected, even when another package has the same stored hash ($order)",
    async ({ pick }) => {
      const dbName = `auto-migrate-invariants-${++dbCounter}`;
      // A copy of `seeding` whose stored hash was replaced with `plain`'s. The route takes it for
      // `seeded`, and its integrity check fails. Applying `plain` in its place, which a lookup by hash
      // finds in one of the two orders, would pass that check and open the database.
      const forged = { ...seeding, metadata: { ...seeding.metadata, migrationHash: plain.metadata.migrationHash } };
      await expect(
        createAutoMigratingIdbClient({ contractSpace: space([baseline, ...pick(plain, forged)], ["seeded"]), dbName })
      ).rejects.toThrow(/Migration package "0001_v2_seeded" failed integrity check/);
    }
  );

  it("refuses a bundle with two packages of the same name", async () => {
    const dbName = `auto-migrate-invariants-${++dbCounter}`;
    await expect(
      createAutoMigratingIdbClient({
        contractSpace: space([baseline, plain, { ...seeding, dirName: plain.dirName }], []),
        dbName,
      })
    ).rejects.toThrow(new RegExp(`space "app" has two migration packages named "${plain.dirName}"`));
  });

  it("refuses a bundle with two packages of the same name even when the space is already at its head", async () => {
    const dbName = `auto-migrate-invariants-${++dbCounter}`;
    const first = await createAutoMigratingIdbClient({ contractSpace: space([baseline, plain], []), dbName });
    await first.close();
    await expect(
      createAutoMigratingIdbClient({
        contractSpace: space([baseline, plain, { ...seeding, dirName: plain.dirName }], []),
        dbName,
      })
    ).rejects.toThrow(new RegExp(`space "app" has two migration packages named "${plain.dirName}"`));
  });

  it("refuses a head whose required invariant no migration provides, without applying anything", async () => {
    const dbName = `auto-migrate-invariants-${++dbCounter}`;
    await expect(
      createAutoMigratingIdbClient({ contractSpace: space([baseline, plain], ["seeded"]), dbName })
    ).rejects.toThrow(/provide the required invariant\(s\) seeded/);
    const client = await createAutoMigratingIdbClient({ contractSpace: space([baseline, plain], []), dbName });
    try {
      expect(await client.verifyMarker()).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("names the required invariants when each is provided, but only on separate paths", async () => {
    const paths = ["first", "second"].map((id) => variant(plain, id, { providedInvariants: [id] }));
    await expect(
      createAutoMigratingIdbClient({
        contractSpace: space([baseline, ...paths], ["second", "first"]),
        dbName: `auto-migrate-invariants-${++dbCounter}`,
      })
    ).rejects.toThrow(/provide the required invariant\(s\) first, second together, only on separate paths/);
  });

  it("says so when a database at the head lacks a required invariant that no migration provides", async () => {
    const dbName = `auto-migrate-invariants-${++dbCounter}`;
    const first = await createAutoMigratingIdbClient({ contractSpace: space([baseline, plain], []), dbName });
    await first.close();
    await expect(
      createAutoMigratingIdbClient({ contractSpace: space([baseline, plain], ["fixed"]), dbName })
    ).rejects.toThrow(
      /is at its head .* does not record the required invariant\(s\) fixed.*migration from the head to itself.*plan a new migration.*last resort/s
    );
  });

  it("runs a migration for a newly required invariant on a database already at the head", async () => {
    const dbName = `auto-migrate-invariants-${++dbCounter}`;
    const first = await createAutoMigratingIdbClient({ contractSpace: space([baseline, plain], []), dbName });
    await first.close();
    expect(await readMarker(dbName)).toMatchObject({ invariants: [] });

    // A data fix from the head to itself that records `fixed`.
    const fix = variant({ ...plain, ops: [] }, "0002_fix", {
      from: v2.storage.storageHash,
      providedInvariants: ["fixed"],
      createdAt: new Date(2026, 0, 3).toISOString(),
    });
    const second = await createAutoMigratingIdbClient({
      contractSpace: space([baseline, plain, fix], ["fixed"]),
      dbName,
    });
    await second.close();
    expect(await readMarker(dbName)).toMatchObject({ storageHash: v2.storage.storageHash, invariants: ["fixed"] });
  });

  it("keeps the invariants a marker already records when a later path provides new ones", async () => {
    const dbName = `auto-migrate-invariants-${++dbCounter}`;
    const first = await createAutoMigratingIdbClient({ contractSpace: space([baseline, seeding], ["seeded"]), dbName });
    await first.close();
    expect(await readMarker(dbName)).toMatchObject({ invariants: ["seeded"] });

    // The new head requires only `fixed`; `seeded` must survive on the marker.
    const fix = variant({ ...plain, ops: [] }, "0002_fix", {
      from: v2.storage.storageHash,
      providedInvariants: ["fixed"],
      createdAt: new Date(2026, 0, 3).toISOString(),
    });
    const second = await createAutoMigratingIdbClient({
      contractSpace: space([baseline, seeding, fix], ["fixed"]),
      dbName,
    });
    await second.close();
    expect(await readMarker(dbName)).toMatchObject({
      storageHash: v2.storage.storageHash,
      invariants: ["fixed", "seeded"],
    });
  });

  it("takes an invariant recorded on the marker out of what the path must provide", async () => {
    const dbName = `auto-migrate-invariants-${++dbCounter}`;
    // An older build left the marker at v1 with `recorded`. The head requires it, and `plain` does not provide it.
    await seedDatabase(dbName, baseline.ops, v1.storage.storageHash, ["recorded"]);
    const client = await createAutoMigratingIdbClient({
      contractSpace: space([baseline, plain], ["recorded"]),
      dbName,
    });
    await client.close();
    expect(await readMarker(dbName)).toMatchObject({ storageHash: v2.storage.storageHash, invariants: ["recorded"] });
  });

  it("provides only the missing invariant when the head also requires one the marker records", async () => {
    const dbName = `auto-migrate-invariants-${++dbCounter}`;
    await seedDatabase(dbName, [...baseline.ops, ...plain.ops], v2.storage.storageHash, ["recorded"]);
    // The fix provides `added` and not `recorded`, which the marker already has.
    const fix = variant({ ...plain, ops: [] }, "0002_fix", {
      from: v2.storage.storageHash,
      providedInvariants: ["added"],
      createdAt: new Date(2026, 0, 3).toISOString(),
    });
    const client = await createAutoMigratingIdbClient({
      contractSpace: space([baseline, plain, fix], ["recorded", "added"]),
      dbName,
    });
    await client.close();
    expect(await readMarker(dbName)).toMatchObject({
      storageHash: v2.storage.storageHash,
      invariants: ["added", "recorded"],
    });
  });

  it("counts an invariant that an intermediate edge provides", async () => {
    const dbName = `auto-migrate-invariants-${++dbCounter}`;
    // `mid` comes from the second step of three, not the last.
    const providing = variant(step2, step2.dirName, { providedInvariants: ["mid"] });
    const client = await createAutoMigratingIdbClient({
      contractSpace: longSpace([step1, providing, step3], ["mid"]),
      dbName,
    });
    await client.close();
    expect(await readMarker(dbName)).toMatchObject({ storageHash: v3.storage.storageHash, invariants: ["mid"] });
  });

  it("records the invariants the first migration provides on a fresh database", async () => {
    const dbName = `auto-migrate-invariants-${++dbCounter}`;
    const providing = variant(baseline, baseline.dirName, { providedInvariants: ["initial"] });
    const client = await createAutoMigratingIdbClient({
      contractSpace: space([providing, plain], ["initial"]),
      dbName,
    });
    await client.close();
    expect(await readMarker(dbName)).toMatchObject({ storageHash: v2.storage.storageHash, invariants: ["initial"] });
  });

  it("takes the shorter of two paths that both provide the required invariant", async () => {
    const dbName = `auto-migrate-invariants-${++dbCounter}`;
    // Long path: step1, step2, step3, where step3 provides `x`. Short path: step1 and a bridge from v1 to v3
    // that also provides `x`. The bridge adds `viaBridge`, which only the short path records.
    const long = variant(step3, step3.dirName, { providedInvariants: ["x"] });
    const bridge = variant({ ...step3, ops: [...step2.ops, ...step3.ops] }, "0003_bridge", {
      from: v1.storage.storageHash,
      providedInvariants: ["viaBridge", "x"],
      createdAt: new Date(2026, 0, 3).toISOString(),
    });
    for (const migrations of [
      [step1, step2, long, bridge],
      [bridge, long, step2, step1],
    ]) {
      const name = `${dbName}-${migrations.length}-${migrations[0]!.dirName}`;
      const client = await createAutoMigratingIdbClient({ contractSpace: longSpace(migrations, ["x"]), dbName: name });
      await client.close();
      expect(await readMarker(name)).toMatchObject({
        storageHash: v3.storage.storageHash,
        invariants: ["viaBridge", "x"],
      });
    }
  });

  it.each([
    {
      rule: "the earliest migration",
      required: [],
      migrations: [
        step1,
        variant(step2, "0002_later", { providedInvariants: ["later"], createdAt: "2026-01-04T00:00:00.000Z" }),
        variant(step2, "0002_earlier", { providedInvariants: ["earlier"], createdAt: "2026-01-03T00:00:00.000Z" }),
        variant(step3, step3.dirName, { providedInvariants: ["x"] }),
      ],
      recorded: ["earlier", "x"],
    },
    {
      rule: "a migration that provides a missing invariant before an earlier one that doesn't",
      required: ["x"],
      migrations: [
        step1,
        variant(step2, "0002_earlier", { providedInvariants: ["earlier"], createdAt: "2026-01-03T00:00:00.000Z" }),
        variant(step2, "0002_covering", {
          providedInvariants: ["covering", "x"],
          createdAt: "2026-01-04T00:00:00.000Z",
        }),
        variant(step3, step3.dirName, { providedInvariants: ["x"] }),
      ],
      recorded: ["covering", "x"],
    },
  ])("takes $rule when two paths have the same length", async ({ required, migrations, recorded }) => {
    // Every device must pick the same path, so the order of the bundle can't matter.
    for (const bundle of [migrations, [...migrations].reverse()]) {
      const dbName = `auto-migrate-invariants-${++dbCounter}`;
      const client = await createAutoMigratingIdbClient({ contractSpace: longSpace(bundle, required), dbName });
      await client.close();
      expect(await readMarker(dbName)).toMatchObject({ storageHash: v3.storage.storageHash, invariants: recorded });
    }
  });

  it("refuses a missing invariant for a space whose marker is behind the head, and leaves the database alone", async () => {
    const dbName = `auto-migrate-invariants-${++dbCounter}`;
    await seedDatabase(dbName, baseline.ops, v1.storage.storageHash, []);
    await expect(
      createAutoMigratingIdbClient({ contractSpace: space([baseline, plain], ["fixed"]), dbName })
    ).rejects.toThrow(/space "app" found no migrations to its head .* provide the required invariant\(s\) fixed/);
    expect(await readMarker(dbName)).toMatchObject({ storageHash: v1.storage.storageHash, invariants: [] });
  });

  it("records each space's own invariants when an extension space migrates with the app space", async () => {
    const dbName = `auto-migrate-invariants-${++dbCounter}`;
    const extV1 = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: { Widget: { store: "_ext_widgets", key: "id", fields: { id: "String" } } },
    });
    const extChain = buildExtensionContractSpaceFixture("ext", [extV1]);
    const [extBaseline] = extChain.migrations as [MigrationPackage];
    const extProviding = variant(extBaseline, "0000_v1_ext", { providedInvariants: ["ext-fixed"] });
    const extension = {
      spaceId: "ext",
      contractSpace: {
        ...extChain,
        migrations: [extProviding],
        headRef: { ...extChain.headRef, invariants: ["ext-fixed"] },
      },
    };

    const client = await createAutoMigratingIdbClient({
      contractSpace: space([baseline, seeding, plain], ["seeded"]),
      dbName,
      extensions: [extension],
    });
    await client.close();
    expect(await readMarker(dbName, "app")).toMatchObject({ invariants: ["seeded"] });
    expect(await readMarker(dbName, "ext")).toMatchObject({ invariants: ["ext-fixed"] });

    // An extension that lacks its invariant is refused, naming its space, before anything is applied.
    const other = `auto-migrate-invariants-${++dbCounter}`;
    await expect(
      createAutoMigratingIdbClient({
        contractSpace: space([baseline, plain], []),
        dbName: other,
        extensions: [{ ...extension, contractSpace: { ...extension.contractSpace, migrations: [extBaseline] } }],
      })
    ).rejects.toThrow(/space "ext".*ext-fixed/);
  });

  it("plans again after losing a race to a plain upgrade that leaves a required invariant missing", async () => {
    const dbName = `auto-migrate-invariants-${++dbCounter}`;
    const fix = variant({ ...plain, ops: [] }, "0002_fix", {
      from: v2.storage.storageHash,
      providedInvariants: ["fixed"],
      createdAt: new Date(2026, 0, 3).toISOString(),
    });
    // A client without the fix migrates the fresh database to the head hash while this client's
    // first upgrade is queued. This client's marker read already ran, so it loses that race. The
    // retry reads a marker at the head hash without `fixed`, and the fix must still run.
    let upgradeRequests = 0;
    const racingFactory = {
      open(database: string, version?: number) {
        if (version !== undefined) {
          upgradeRequests += 1;
          if (upgradeRequests === 1) {
            void openAndUpgrade({
              factory: indexedDB,
              dbName: database,
              targetVersion: version,
              ops: [...baseline.ops, ...plain.ops] as unknown as readonly IdbDdlOp[],
              markers: [{ space: "app", storageHash: v2.storage.storageHash }],
            });
          }
        }
        return version === undefined ? indexedDB.open(database) : indexedDB.open(database, version);
      },
    } as unknown as IDBFactory;

    const client = await createAutoMigratingIdbClient({
      contractSpace: space([baseline, plain, fix], ["fixed"]),
      dbName,
      factory: racingFactory,
    });
    await client.close();
    expect(upgradeRequests).toBe(2);
    expect(await readMarker(dbName)).toMatchObject({ storageHash: v2.storage.storageHash, invariants: ["fixed"] });
  });

  it("reports a missing invariant, not contention, when the last attempt finds no migration that provides it", async () => {
    const dbName = `auto-migrate-invariants-${++dbCounter}`;
    const [first, second, third] = longChain.migrations as [MigrationPackage, MigrationPackage, MigrationPackage];
    // Only the last step provides `fixed`, so a database at the head hash has no way to get it.
    const fixing = variant(third, third.dirName, { providedInvariants: ["fixed"] });
    const contractSpace: ContractSpace<typeof v3> = {
      ...longChain,
      migrations: [first, second, fixing],
      headRef: { hash: v3.storage.storageHash, invariants: ["fixed"] },
    };
    // Each upgrade this client requests loses to an older build that has no `fixed`: the first two
    // leave a marker with a repair path, and the third reaches the head hash without the invariant.
    const steps = [
      { ops: first.ops, hash: v1.storage.storageHash },
      { ops: second.ops, hash: v2.storage.storageHash },
      { ops: third.ops, hash: v3.storage.storageHash },
    ];
    let upgradeRequests = 0;
    const racingFactory = {
      open(database: string, version?: number) {
        if (version !== undefined) {
          const step = steps[upgradeRequests]!;
          upgradeRequests += 1;
          void openAndUpgrade({
            factory: indexedDB,
            dbName: database,
            targetVersion: version,
            ops: step.ops as readonly IdbDdlOp[],
            markers: [{ space: "app", storageHash: step.hash }],
          });
        }
        return version === undefined ? indexedDB.open(database) : indexedDB.open(database, version);
      },
    } as unknown as IDBFactory;

    const failure = await createAutoMigratingIdbClient({ contractSpace, dbName, factory: racingFactory }).then(
      () => undefined,
      (error: unknown) => error as Error
    );
    expect(failure?.message).toMatch(/is at its head .* does not record the required invariant\(s\) fixed/s);
    expect(failure?.message).not.toMatch(/upgraded by other connections/);
    expect(upgradeRequests).toBe(3);
  });
});
