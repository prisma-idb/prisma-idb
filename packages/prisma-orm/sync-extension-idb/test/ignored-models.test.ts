import { describe, expect, it } from "vitest";
import { defineContract } from "@prisma-idb/family-idb/contract-ts";
import idbFamilyPack from "@prisma-idb/family-idb/pack";
import idbTargetPack from "@prisma-idb/target-idb/pack";
import { applyPull } from "../src/core/apply-pull";
import { createSyncIdbClient } from "../src/exports/client";
import { OUTBOX_STORE, USERS_STORE, VERSION_META_STORE, asAccessors, openTestDb, scanAll, testDbName } from "./helpers";

/** A client with a synced User and one synced row of an `@@ignore` Legacy model that references it. */
async function createClientWithLegacyRow(onDelete?: "cascade") {
  const contract = defineContract({
    family: idbFamilyPack,
    target: idbTargetPack,
    models: {
      User: {
        store: "users",
        key: "id",
        fields: { id: "String", name: "String" },
        relations: { legacy: { to: "Legacy", cardinality: "1:N", on: { local: ["id"], target: ["userId"] } } },
      },
      Legacy: {
        store: "legacy",
        key: "id",
        fields: { id: "String", userId: "String" },
        relations: {
          user: {
            to: "User",
            cardinality: "N:1",
            on: { local: ["userId"], target: ["id"] },
            ...(onDelete && { onDelete }),
          },
        },
        ignored: true,
      },
    },
  });
  const dbName = testDbName();
  const legacyStore = { name: "legacy", keyPath: "id", indexes: [{ name: "userId", keyPath: "userId" }] };
  (await openTestDb(dbName, [USERS_STORE, legacyStore, OUTBOX_STORE, VERSION_META_STORE])).close();
  const client = createSyncIdbClient({ contract, dbName, trackedModels: "*" });
  await applyPull(client, [
    { changelogId: "c1", model: "User", keyPath: "u1", operation: "create", record: { id: "u1", name: "Alice" } },
    { changelogId: "c2", model: "Legacy", keyPath: "l1", operation: "create", record: { id: "l1", userId: "u1" } },
  ]);
  return client;
}

describe("sync of an @@ignore model", () => {
  it("applies pulled changes, so its rows never block the pulled delete of their parent", async () => {
    const client = await createClientWithLegacyRow();
    expect(await scanAll(client, "legacy")).toEqual([{ id: "l1", userId: "u1" }]);

    const result = await applyPull(client, [
      { changelogId: "c3", model: "Legacy", keyPath: "l1", operation: "delete", record: null },
      { changelogId: "c4", model: "User", keyPath: "u1", operation: "delete", record: null },
    ]);

    expect(result).toMatchObject({ applied: 2, skipped: 0, halted: false, lastChangelogId: "c4" });
    expect(await scanAll(client, "legacy")).toEqual([]);
    expect(await scanAll(client, "users")).toEqual([]);
  });

  it("queues an outbox event for each of its rows a local cascade deletes", async () => {
    const client = await createClientWithLegacyRow("cascade");

    await asAccessors(client.orm)["users"]!.delete("u1");

    expect(await scanAll(client, "legacy")).toEqual([]);
    const events = await scanAll(client, "_idb_sync_outbox");
    expect(events.map((event) => `${event["entityType"]} ${event["operation"]}`).sort()).toEqual([
      "Legacy delete",
      "User delete",
    ]);
  });
});
