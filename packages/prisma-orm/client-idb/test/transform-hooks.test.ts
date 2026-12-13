import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { computeMigrationHash } from "@prisma/orm-toolchain/migration-tools/hash";
import type { ContractSpace } from "@prisma/orm-framework/components/control";
import type { IdbExtensionSpace } from "@prisma-idb/family-idb/control";
import { defineContract } from "@prisma-idb/family-idb/contract-ts";
import idbFamilyPack from "@prisma-idb/family-idb/pack";
import idbTargetPack from "@prisma-idb/target-idb/pack";
import { dropObjectStoreOp, transformRecordsOp } from "@prisma-idb/target-idb/migration";
import { createAutoMigratingIdbClient, createManagedAutoIdbClient } from "../src/exports/client-auto";
import { buildContractSpaceFixture, buildExtensionContractSpaceFixture } from "./_contract-space-fixture";

const app = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    User: { store: "users", key: "id", fields: { id: "String", name: "String" } },
  },
});
const metadataContract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    Metadata: { store: "metadata", key: "id", fields: { id: "String", name: "String" } },
  },
});
const observerContract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    Observed: { store: "observed", key: "id", fields: { id: "String", name: "String" } },
  },
});

function withTransforms<T extends typeof app>(space: ContractSpace<T>, stores: string[]): ContractSpace<T> {
  const migration = space.migrations[0]!;
  const ops = [
    ...migration.ops,
    ...stores.map((store) => transformRecordsOp(store, { renameFields: { label: "name" } })),
  ];
  return {
    ...space,
    migrations: [
      {
        ...migration,
        ops,
        metadata: { ...migration.metadata, migrationHash: computeMigrationHash(migration.metadata, ops) },
      },
    ],
  };
}
const appSpace = withTransforms(buildContractSpaceFixture([app]), ["users"]);
// Each extension also transforms its own store: those ops must not reach any hook.
const metadataSpace = withTransforms(buildExtensionContractSpaceFixture("metadata", [metadataContract]), ["metadata"]);
const observerSpace = withTransforms(buildExtensionContractSpaceFixture("observer", [observerContract]), ["observed"]);

describe("auto-migration extension transform hooks", () => {
  it.each([false, true])("maps app stores and runs hooks in sequence (managed: %s)", async (managed) => {
    const seen: string[] = [];
    const hooks: IdbExtensionSpace[] = [
      {
        spaceId: "metadata",
        contractSpace: metadataSpace,
        onTransformRecords: (tx, op, model, done) => {
          seen.push(`first:${model}:${op.storeName}`);
          const request = tx.objectStore("metadata").put({ id: "hook", name: model });
          request.onsuccess = () => {
            done();
            done();
          };
        },
      },
      {
        spaceId: "observer",
        contractSpace: observerSpace,
        onTransformRecords: (tx, op, model, done) => {
          const request = tx.objectStore("metadata").get("hook");
          request.onsuccess = () => {
            seen.push(`second:${model}:${op.storeName}:${request.result.name}`);
            done();
          };
        },
      },
    ];
    const options = { contractSpace: appSpace, extensions: hooks, dbName: "hooks", factory: new IDBFactory() };
    const manager = managed ? createManagedAutoIdbClient(options) : undefined;
    const client = manager ? await manager.get() : await createAutoMigratingIdbClient(options);
    try {
      expect(seen).toEqual(["first:User:users", "second:User:users:User"]);
      expect(await client.verifyMarker()).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("gives each hook the model name at the end of its own operation across a chain of model renames", async () => {
    const baseline = buildContractSpaceFixture([app]);
    const migration = baseline.migrations[0]!;
    const ops = [
      ...migration.ops,
      transformRecordsOp("users", { renameModel: { from: "Person", to: "Member" } }),
      transformRecordsOp("users", { renameFields: { label: "name" } }),
      transformRecordsOp("users", { renameModel: { from: "Member", to: "User" } }),
    ];
    const space = {
      ...baseline,
      migrations: [
        {
          ...migration,
          ops,
          metadata: { ...migration.metadata, migrationHash: computeMigrationHash(migration.metadata, ops) },
        },
      ],
    };
    const seen: string[] = [];
    const hooks: IdbExtensionSpace[] = [
      {
        spaceId: "metadata",
        contractSpace: metadataSpace,
        onTransformRecords: (_tx, op, model, done) => {
          seen.push(`${op.storeName}:${model}`);
          done();
        },
      },
    ];
    const client = await createAutoMigratingIdbClient({
      contractSpace: space,
      extensions: hooks,
      dbName: "hooks-rename",
      factory: new IDBFactory(),
    });
    try {
      // The extension's own transform on "metadata" never reaches a hook. The three app ops arrive with the
      // model each had when it ran, though the head contract only names "User".
      expect(seen).toEqual(["users:Member", "users:Member", "users:User"]);
    } finally {
      await client.close();
    }
  });

  it("names a field transform after an explicit rename even when a later op drops the store", async () => {
    const baseline = buildContractSpaceFixture([app]);
    const migration = baseline.migrations[0]!;
    const ops = [
      ...migration.ops,
      transformRecordsOp("users", { renameModel: { from: "User", to: "Member" } }),
      transformRecordsOp("users", { renameFields: { label: "name" } }),
      dropObjectStoreOp("users"),
    ];
    const space = {
      ...baseline,
      migrations: [
        {
          ...migration,
          ops,
          metadata: { ...migration.metadata, migrationHash: computeMigrationHash(migration.metadata, ops) },
        },
      ],
    };
    const seen: string[] = [];
    const hooks: IdbExtensionSpace[] = [
      {
        spaceId: "metadata",
        contractSpace: metadataSpace,
        onTransformRecords: (_tx, op, model, done) => {
          seen.push(`${op.storeName}:${model}`);
          done();
        },
      },
    ];
    const client = await createAutoMigratingIdbClient({
      contractSpace: space,
      extensions: hooks,
      dbName: "hooks-dropped-store",
      factory: new IDBFactory(),
    });
    try {
      // A device that skips the rename release and the drop release runs all three ops in one
      // upgrade. The store no longer exists at the head contract, so the backward scan cannot
      // seed a name; the rename's destination still names the field transform that ran while
      // the store existed.
      expect(seen).toEqual(["users:Member", "users:Member"]);
    } finally {
      await client.close();
    }
  });

  it("aborts when a later hook throws from an IDB event continuation", async () => {
    const extensions: IdbExtensionSpace[] = [
      {
        spaceId: "metadata",
        contractSpace: metadataSpace,
        onTransformRecords: (tx, _op, _model, done) => {
          const request = tx.objectStore("metadata").put({ id: "hook", name: "first" });
          request.onsuccess = () => done();
        },
      },
      {
        spaceId: "observer",
        contractSpace: observerSpace,
        onTransformRecords: () => {
          throw new Error("hook failed");
        },
      },
    ];
    await expect(
      createAutoMigratingIdbClient({ contractSpace: appSpace, extensions, dbName: "hooks", factory: new IDBFactory() })
    ).rejects.toThrow("hook failed");
  });

  it("reports a hook failure named VersionError instead of retrying the upgrade", async () => {
    let calls = 0;
    const extensions: IdbExtensionSpace[] = [
      {
        spaceId: "metadata",
        contractSpace: metadataSpace,
        onTransformRecords: (_tx, _op, _model, done) => {
          calls += 1;
          done(new DOMException("hook version mismatch", "VersionError"));
        },
      },
    ];
    await expect(
      createAutoMigratingIdbClient({ contractSpace: appSpace, extensions, dbName: "hooks", factory: new IDBFactory() })
    ).rejects.toThrow("hook version mismatch");
    expect(calls).toBe(1);
  });
});
