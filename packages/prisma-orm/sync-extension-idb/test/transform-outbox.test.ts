import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import type { ContractSpace, MigrationPackage } from "@prisma/orm-framework/components/control";
import { computeMigrationHash } from "@prisma/orm-toolchain/migration-tools/hash";
import { defineContract } from "@prisma-idb/family-idb/contract-ts";
import idbFamilyPack from "@prisma-idb/family-idb/pack";
import idbTargetPack from "@prisma-idb/target-idb/pack";
import {
  coerce,
  createIndexOp,
  createObjectStoreOp,
  defaultIfMissing,
  dropObjectStoreOp,
  transformRecordsOp,
} from "@prisma-idb/target-idb/migration";
import type { IdbDdlOp } from "@prisma-idb/target-idb/runtime";
import { idbSyncExtension } from "../src/exports/control";
import { createAutoMigratingSyncIdbClient } from "../src/exports/client";
import { buildContractSpaceFixture } from "./_contract-space-fixture";
import { asAccessors, scanAll } from "./helpers";

const v1 = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    User: {
      store: "users",
      key: "id",
      fields: { id: "String", name: "String", enabled: "Boolean", obsolete: "String" },
    },
  },
});
const v2 = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    User: {
      store: "users",
      key: "id",
      fields: { id: "String", label: "String", count: "Int", role: "String" },
      indexes: { byLabel: { keyPath: "label" } },
    },
  },
});
const transform = transformRecordsOp("users", {
  renameFields: { label: "name", count: "enabled" },
  fields: { count: coerce("int"), role: defaultIfMissing("member") },
  removeFields: ["obsolete"],
});

function evolvedSpace(
  ops: readonly IdbDdlOp[] = [transform, createIndexOp("users", "byLabel", { keyPath: "label", unique: false })]
): ContractSpace<typeof v2> {
  const metadata = {
    from: v1.storage.storageHash,
    to: v2.storage.storageHash,
    providedInvariants: [],
    createdAt: "2026-10-08T00:00:00.000Z",
  };
  const migrationOps = ops as unknown as MigrationPackage["ops"];
  return {
    contractJson: v2,
    headRef: { hash: v2.storage.storageHash, invariants: [] },
    migrations: [
      ...buildContractSpaceFixture(v1).migrations,
      {
        dirName: "0001_transform",
        metadata: { ...metadata, migrationHash: computeMigrationHash(metadata, migrationOps) },
        ops: migrationOps,
      },
    ],
  };
}

function options(factory: IDBFactory) {
  return { factory, dbName: "outbox-migration", extensions: [idbSyncExtension] };
}

async function seed(factory: IDBFactory) {
  const client = await createAutoMigratingSyncIdbClient({
    ...options(factory),
    contractSpace: buildContractSpaceFixture(v1),
  });
  const users = asAccessors(client.orm)["users"]!;
  const rawUsers = asAccessors(client.rawClient.orm)["users"]!;
  await rawUsers.create({ id: "update", name: "Before", enabled: true, obsolete: "old" });
  await rawUsers.create({ id: "delete", name: "Delete", enabled: true, obsolete: "old" });
  await users.create({ id: "create", name: "Create", enabled: true, obsolete: "old" });
  await users.where({ id: "update" }).updateFirst({ name: "Edited", enabled: false, obsolete: "old" });
  await users.delete("delete");
  const events = await scanAll(client, "_idb_sync_outbox");
  await client.close();
  return events;
}

describe("pending outbox migrations", () => {
  it("rewrites creates fully and only present update fields, while preserving deletes", async () => {
    const factory = new IDBFactory();
    const before = await seed(factory);
    const client = await createAutoMigratingSyncIdbClient({ ...options(factory), contractSpace: evolvedSpace() });
    try {
      const events = await scanAll(client, "_idb_sync_outbox");
      expect(events.find((event) => event["operation"] === "create")?.["payload"]).toEqual({
        id: "create",
        label: "Create",
        count: 1,
        role: "member",
      });
      expect(events.find((event) => event["operation"] === "update")?.["payload"]).toEqual({
        key: "update",
        patch: { label: "Edited", count: 0 },
      });
      expect(events.find((event) => event["operation"] === "delete")).toStrictEqual(
        before.find((event) => event["operation"] === "delete")
      );
      expect(await asAccessors(client.orm)["users"]!.findUnique("update")).toEqual({
        id: "update",
        label: "Edited",
        count: 0,
        role: "member",
      });
    } finally {
      await client.close();
    }
  });

  it("leaves synced and other-model events unchanged, and keeps empty updates queued", async () => {
    const factory = new IDBFactory();
    const before = await seed(factory);
    const client = await createAutoMigratingSyncIdbClient({
      ...options(factory),
      contractSpace: buildContractSpaceFixture(v1),
    });
    const create = before.find((event) => event["operation"] === "create")!;
    const unchanged = [
      { ...create, id: "synced", synced: true },
      { ...create, id: "other-model", entityType: "Post" },
    ];
    const emptyUpdate = {
      ...create,
      id: "empty",
      operation: "update",
      payload: { key: "update", patch: { obsolete: "old" } },
    };
    const sparseUpdate = {
      ...create,
      id: "sparse",
      operation: "update",
      payload: { key: "update", patch: { name: "Only label" } },
    };
    await client.withTransaction(["_idb_sync_outbox"], async (scope) => {
      for (const record of [...unchanged, emptyUpdate, sparseUpdate]) {
        await scope.execute({ kind: "put", storeName: "_idb_sync_outbox", record } as never);
      }
    });
    await client.close();
    const migrated = await createAutoMigratingSyncIdbClient({ ...options(factory), contractSpace: evolvedSpace() });
    try {
      const events = await scanAll(migrated, "_idb_sync_outbox");
      for (const event of unchanged) expect(events.find((row) => row["id"] === event.id)).toStrictEqual(event);
      expect(events.find((row) => row["id"] === "empty")).toStrictEqual({
        ...emptyUpdate,
        payload: { key: "update", patch: {} },
      });
      expect(events.find((row) => row["id"] === "sparse")).toStrictEqual({
        ...sparseUpdate,
        payload: { key: "update", patch: { label: "Only label" } },
      });
    } finally {
      await migrated.close();
    }
  });

  it.each(["create", "update"])(
    "marks a rejected %s it cannot convert while preserving the rejection reason",
    async (operation) => {
      const factory = new IDBFactory();
      const before = await seed(factory);
      const client = await createAutoMigratingSyncIdbClient({
        ...options(factory),
        contractSpace: buildContractSpaceFixture(v1),
      });
      const create = before.find((event) => event["operation"] === "create")!;
      const rejected = { ...create, id: "rejected", retryable: false, tries: 3, lastError: "unique violation" };
      const invalid = {
        ...rejected,
        id: "invalid",
        operation,
        payload:
          operation === "create" ? { id: "bad", enabled: "invalid" } : { key: "update", patch: { enabled: "invalid" } },
      };
      const previouslyMarked = { ...rejected, id: "previously-marked", migrationError: "earlier transform failed" };
      await client.withTransaction(["_idb_sync_outbox"], async (scope) => {
        for (const record of [rejected, invalid, previouslyMarked]) {
          await scope.execute({ kind: "put", storeName: "_idb_sync_outbox", record } as never);
        }
      });
      await client.close();
      const migrated = await createAutoMigratingSyncIdbClient({ ...options(factory), contractSpace: evolvedSpace() });
      try {
        const events = await scanAll(migrated, "_idb_sync_outbox");
        expect(events.find((row) => row["id"] === "rejected")).toStrictEqual({
          ...rejected,
          payload: { id: "create", label: "Create", count: 1, role: "member" },
        });
        expect(events.find((row) => row["id"] === "previously-marked")).toStrictEqual({
          ...previouslyMarked,
          payload: { id: "create", label: "Create", count: 1, role: "member" },
        });
        expect(events.find((row) => row["id"] === "invalid")).toStrictEqual({
          ...invalid,
          migrationError: "IDB: cannot coerce invalid to int",
        });
      } finally {
        await migrated.close();
      }
    }
  );

  it("rolls back app records, rewritten outbox events, markers and the database version on a bad queued value", async () => {
    const factory = new IDBFactory();
    const events = await seed(factory);
    const client = await createAutoMigratingSyncIdbClient({
      ...options(factory),
      contractSpace: buildContractSpaceFixture(v1),
    });
    await client.withTransaction(["_idb_sync_outbox"], (scope) =>
      scope.execute({
        kind: "put",
        storeName: "_idb_sync_outbox",
        record: {
          ...events.find((event) => event["operation"] === "create"),
          id: "zz-invalid",
          payload: { id: "bad", enabled: "invalid" },
        },
      } as never)
    );
    await client.withTransaction(["_idb_sync_outbox"], (scope) =>
      scope.execute({
        kind: "put",
        storeName: "_idb_sync_outbox",
        record: {
          ...events.find((event) => event["operation"] === "create"),
          id: "aa-rejected",
          retryable: false,
          lastError: "unique violation",
          payload: { id: "bad", enabled: "invalid" },
        },
      } as never)
    );
    await client.close();
    const before = await snapshot(factory);
    await expect(
      createAutoMigratingSyncIdbClient({ ...options(factory), contractSpace: evolvedSpace() })
    ).rejects.toThrow("cannot coerce invalid to int");
    expect(await snapshot(factory)).toStrictEqual(before);
  });
});

async function snapshot(factory: IDBFactory) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open("outbox-migration");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    const stores = Array.from(db.objectStoreNames);
    const tx = db.transaction(stores);
    const records = await Promise.all(
      stores.map(
        (store) =>
          new Promise<unknown[]>((resolve, reject) => {
            const request = tx.objectStore(store).getAll();
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          })
      )
    );
    return { version: db.version, stores, records };
  } finally {
    db.close();
  }
}

describe("model renames", () => {
  const renamed = defineContract({
    family: idbFamilyPack,
    target: idbTargetPack,
    models: {
      Member: {
        store: "users",
        key: "id",
        fields: { id: "String", label: "String", enabled: "Boolean", obsolete: "String" },
      },
    },
  });

  function migration(dirName: string, from: string, to: string, operations: readonly IdbDdlOp[]) {
    const ops = operations as unknown as MigrationPackage["ops"];
    const metadata = {
      from,
      to,
      providedInvariants: [],
      createdAt: "2026-11-22T00:00:00.000Z",
    };
    return { dirName, metadata: { ...metadata, migrationHash: computeMigrationHash(metadata, ops) }, ops };
  }

  function renamedSpace(
    ops: readonly IdbDdlOp[] = [
      transformRecordsOp("users", { renameFields: { label: "name" }, renameModel: { from: "User", to: "Member" } }),
    ]
  ): ContractSpace<typeof renamed> {
    return {
      contractJson: renamed,
      headRef: { hash: renamed.storage.storageHash, invariants: [] },
      migrations: [
        ...buildContractSpaceFixture(v1).migrations,
        migration("0001_rename", v1.storage.storageHash, renamed.storage.storageHash, ops),
      ],
    };
  }

  it("moves queued events and their version metadata to the new model name", async () => {
    const factory = new IDBFactory();
    const before = await seed(factory);
    expect(before.filter((event) => event["entityType"] === "User")).toHaveLength(3);
    const original = await createAutoMigratingSyncIdbClient({
      ...options(factory),
      contractSpace: buildContractSpaceFixture(v1),
    });
    const otherMeta = {
      ...(await scanAll(original, "_idb_sync_version_meta"))[0],
      id: 'Post::"create"',
      model: "Post",
    };
    const queued = before.find((event) => event["operation"] === "create")!;
    const unchanged = [
      { ...queued, id: "synced", synced: true },
      { ...queued, id: "other-model", entityType: "Post", versionMetaId: otherMeta.id },
    ];
    await original.withTransaction(["_idb_sync_outbox", "_idb_sync_version_meta"], async (scope) => {
      for (const record of unchanged) {
        await scope.execute({ kind: "put", storeName: "_idb_sync_outbox", record } as never);
      }
      await scope.execute({ kind: "put", storeName: "_idb_sync_version_meta", record: otherMeta } as never);
    });
    await original.close();
    const client = await createAutoMigratingSyncIdbClient({ ...options(factory), contractSpace: renamedSpace() });
    try {
      const events = await scanAll(client, "_idb_sync_outbox");
      expect(events.map((event) => [event["operation"], event["entityType"], event["versionMetaId"]])).toEqual(
        expect.arrayContaining([
          ["create", "Member", 'Member::"create"'],
          ["update", "Member", 'Member::"update"'],
          ["delete", "Member", 'Member::"delete"'],
        ])
      );
      expect(events.find((event) => event["id"] === queued["id"])?.["payload"]).toEqual({
        id: "create",
        label: "Create",
        enabled: true,
        obsolete: "old",
      });
      for (const event of unchanged) {
        expect(events.find((row) => row["id"] === event.id)).toStrictEqual(event);
      }
      const metas = await scanAll(client, "_idb_sync_version_meta");
      expect(metas.find((meta) => meta["id"] === otherMeta.id)).toStrictEqual(otherMeta);
      expect(metas.map((meta) => [meta["id"], meta["model"]]).sort()).toEqual([
        ['Member::"create"', "Member"],
        ['Member::"delete"', "Member"],
        ['Member::"update"', "Member"],
        ['Post::"create"', "Post"],
      ]);
    } finally {
      await client.close();
    }
  });

  it("keeps the failed payload and migration error when renaming a rejected event", async () => {
    const factory = new IDBFactory();
    const before = await seed(factory);
    const original = await createAutoMigratingSyncIdbClient({
      ...options(factory),
      contractSpace: buildContractSpaceFixture(v1),
    });
    const create = before.find((event) => event["operation"] === "create")!;
    const rejected = {
      ...create,
      id: "rejected",
      retryable: false,
      lastError: "unique violation",
      payload: { id: "rejected", name: "Rejected", enabled: "invalid", obsolete: "old" },
    };
    await original.withTransaction(["_idb_sync_outbox"], async (scope) => {
      await scope.execute({ kind: "put", storeName: "_idb_sync_outbox", record: rejected } as never);
    });
    await original.close();

    const client = await createAutoMigratingSyncIdbClient({
      ...options(factory),
      contractSpace: renamedSpace([
        transformRecordsOp("users", {
          renameModel: { from: "User", to: "Member" },
          renameFields: { label: "name" },
          fields: { enabled: coerce("boolean") },
        }),
      ]),
    });
    try {
      const events = await scanAll(client, "_idb_sync_outbox");
      expect(events.find((row) => row["id"] === rejected.id)).toStrictEqual({
        ...rejected,
        entityType: "Member",
        versionMetaId: 'Member::"create"',
        migrationError: "IDB: cannot coerce invalid to boolean",
      });
    } finally {
      await client.close();
    }
  });

  it("refuses a rename package that records only the source name", async () => {
    const factory = new IDBFactory();
    await seed(factory);
    const before = await snapshot(factory);
    const contractSpace = renamedSpace([transformRecordsOp("users", { renameModel: "User" as never })]);
    await expect(createAutoMigratingSyncIdbClient({ ...options(factory), contractSpace })).rejects.toThrow(
      "A model rename must name both the source and destination models"
    );
    expect(await snapshot(factory)).toStrictEqual(before);
  });

  it.each(["dropped", "reused"])("honors the earlier model rename when the store is later %s", async (later) => {
    const factory = new IDBFactory();
    await seed(factory);
    const dropped = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: { Unrelated: { store: "unrelated", key: "id", fields: { id: "String" } } },
    });
    const reused = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        Unrelated: { store: "unrelated", key: "id", fields: { id: "String" } },
        Note: { store: "users", key: "id", fields: { id: "String" } },
      },
    });
    const migrations = [
      ...renamedSpace().migrations,
      migration("0002_drop", renamed.storage.storageHash, dropped.storage.storageHash, [
        dropObjectStoreOp("users"),
        createObjectStoreOp("unrelated", { keyPath: "id" }),
      ]),
    ];
    const contractJson = later === "dropped" ? dropped : reused;
    if (later === "reused") {
      migrations.push(
        migration("0003_reuse", dropped.storage.storageHash, reused.storage.storageHash, [
          createObjectStoreOp("users", { keyPath: "id" }),
        ])
      );
    }

    const client = await createAutoMigratingSyncIdbClient({
      ...options(factory),
      contractSpace: { contractJson, headRef: { hash: contractJson.storage.storageHash, invariants: [] }, migrations },
    });
    try {
      const events = await scanAll(client, "_idb_sync_outbox");
      expect(events.map((event) => event["entityType"])).toEqual(["Member", "Member", "Member"]);
      expect(events.find((event) => event["operation"] === "create")?.["payload"]).toEqual({
        id: "create",
        label: "Create",
        enabled: true,
        obsolete: "old",
      });
      const metas = await scanAll(client, "_idb_sync_version_meta");
      expect(metas.map((meta) => meta["model"])).toEqual(["Member", "Member", "Member"]);
    } finally {
      await client.close();
    }
  });

  it.each(["pending delete", "version metadata"])(
    "aborts a rename when the destination retained %s",
    async (history) => {
      const factory = new IDBFactory();
      const events = await seed(factory);
      const original = await createAutoMigratingSyncIdbClient({
        ...options(factory),
        contractSpace: buildContractSpaceFixture(v1),
      });
      const outbox = "_idb_sync_outbox";
      const meta = "_idb_sync_version_meta";
      if (history === "pending delete") {
        const deletion = events.find((event) => event["operation"] === "delete")!;
        await original.withTransaction([outbox], async (scope) => {
          await scope.execute({
            kind: "put",
            storeName: outbox,
            record: {
              ...deletion,
              id: "old-member-delete",
              entityType: "Member",
              versionMetaId: 'Member::"delete"',
            },
          } as never);
        });
      } else {
        const record = (await scanAll(original, meta)).find((row) => row["id"] === 'User::"create"')!;
        await original.withTransaction([meta], async (scope) => {
          await scope.execute({
            kind: "put",
            storeName: meta,
            record: {
              ...record,
              id: 'Member::"create"',
              model: "Member",
              localChangePending: false,
            },
          } as never);
        });
      }
      await original.close();
      const before = await snapshot(factory);
      await expect(
        createAutoMigratingSyncIdbClient({ ...options(factory), contractSpace: renamedSpace() })
      ).rejects.toThrow(/cannot rename "User" to "Member".*retained sync history/i);
      expect(await snapshot(factory)).toStrictEqual(before);
    }
  );

  it("moves version metadata with an injected factory and no global IDBKeyRange", async () => {
    const factory = new IDBFactory();
    await seed(factory);
    vi.stubGlobal("IDBKeyRange", undefined);
    const client = await createAutoMigratingSyncIdbClient({
      ...options(factory),
      contractSpace: renamedSpace(),
    }).finally(() => vi.unstubAllGlobals());
    try {
      const metas = await scanAll(client, "_idb_sync_version_meta");
      expect(metas.map((meta) => meta["id"]).sort()).toEqual([
        'Member::"create"',
        'Member::"delete"',
        'Member::"update"',
      ]);
    } finally {
      await client.close();
    }
  });

  it("rewrites offline events across two model renames in migration order", async () => {
    const factory = new IDBFactory();
    await seed(factory);
    const final = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        Account: {
          store: "users",
          key: "id",
          fields: { id: "String", displayName: "String", enabled: "Boolean", obsolete: "String" },
        },
      },
    });
    const first = renamedSpace([
      transformRecordsOp("users", { renameFields: { label: "name" } }),
      transformRecordsOp("users", { renameModel: { from: "User", to: "Member" } }),
    ]);
    const contractSpace = {
      contractJson: final,
      headRef: { hash: final.storage.storageHash, invariants: [] },
      migrations: [
        ...first.migrations,
        migration("0002_rename", renamed.storage.storageHash, final.storage.storageHash, [
          transformRecordsOp("users", {
            renameModel: { from: "Member", to: "Account" },
            renameFields: { displayName: "label" },
          }),
        ]),
      ],
    };
    const client = await createAutoMigratingSyncIdbClient({ ...options(factory), contractSpace });
    try {
      const events = await scanAll(client, "_idb_sync_outbox");
      expect(events.find((row) => row["operation"] === "create")).toMatchObject({
        entityType: "Account",
        versionMetaId: 'Account::"create"',
        payload: { id: "create", displayName: "Create", enabled: true, obsolete: "old" },
      });
      const metas = await scanAll(client, "_idb_sync_version_meta");
      expect(metas.map((meta) => meta["id"]).sort()).toEqual([
        'Account::"create"',
        'Account::"delete"',
        'Account::"update"',
      ]);
    } finally {
      await client.close();
    }
  });
});
