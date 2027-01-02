import { describe, expect, it } from "vitest";
import { defineContract } from "@prisma-idb/family-idb/contract-ts";
import idbFamilyPack from "@prisma-idb/family-idb/pack";
import idbTargetPack from "@prisma-idb/target-idb/pack";
import type { IdbContract } from "@prisma-idb/client-idb/orm";
import { applyPull } from "../src/core/apply-pull";
import { createSyncIdbClient } from "../src/exports/client";
import { OUTBOX_STORE, VERSION_META_STORE, changelogId, openTestDb, scanAll, testDbName } from "./helpers";

type OnUpdate = "cascade" | "setNull" | "setDefault" | "restrict" | "noAction";

/** Users referenced by their unique handle from posts, and posts by their unique author handle from comments. */
function contractWith(onUpdate: OnUpdate): IdbContract {
  return defineContract({
    family: idbFamilyPack,
    target: idbTargetPack,
    models: {
      User: {
        store: "users",
        key: "id",
        fields: { id: "String", handle: "String" },
        indexes: { byHandle: { keyPath: "handle", unique: true } },
        relations: { posts: { to: "Post", cardinality: "1:N", on: { local: ["handle"], target: ["authorHandle"] } } },
      },
      Post: {
        store: "posts",
        key: "id",
        fields: { id: "String", authorHandle: "String?" },
        fieldDefaults: { authorHandle: "nobody" },
        indexes: { byAuthor: { keyPath: "authorHandle", unique: true } },
        relations: {
          author: {
            to: "User",
            cardinality: "N:1",
            on: { local: ["authorHandle"], target: ["handle"] },
            onUpdate,
          },
          comments: { to: "Comment", cardinality: "1:N", on: { local: ["authorHandle"], target: ["postHandle"] } },
        },
      },
      Comment: {
        store: "comments",
        key: "id",
        fields: { id: "String", postHandle: "String?" },
        relations: {
          post: {
            to: "Post",
            cardinality: "N:1",
            on: { local: ["postHandle"], target: ["authorHandle"] },
            onUpdate: "cascade",
          },
        },
      },
    },
  }) as unknown as IdbContract;
}

async function clientWith(onUpdate: OnUpdate) {
  const contract = contractWith(onUpdate);
  const dbName = testDbName();
  const { stores } = contract.storage as unknown as {
    stores: Record<string, { keyPath: string; indexes?: Record<string, { keyPath: string; unique?: boolean }> }>;
  };
  const specs = Object.entries(stores).map(([name, store]) => ({
    name,
    keyPath: store.keyPath,
    indexes: Object.entries(store.indexes ?? {}).map(([index, spec]) => ({ name: index, ...spec })),
  }));
  (await openTestDb(dbName, [...specs, OUTBOX_STORE, VERSION_META_STORE])).close();
  return createSyncIdbClient({ contract, dbName, trackedModels: "*" });
}

const create = (n: number, model: string, record: Record<string, unknown>) => ({
  changelogId: changelogId(n),
  model,
  operation: "create" as const,
  keyPath: record["id"] as string,
  record,
});

describe("a pulled change to a unique field that other rows reference", () => {
  it.each([
    ["cascade", "annie", "annie"],
    ["setNull", null, null],
    // No user is called "nobody" on this device. The server checked that, so the pull must not stop on it.
    ["setDefault", "nobody", "nobody"],
    ["restrict", "ann", "ann"],
    ["noAction", "ann", "ann"],
  ] as const)("%s leaves the local children as the server's foreign key did", async (onUpdate, post, comment) => {
    const client = await clientWith(onUpdate);
    try {
      await applyPull(client, [
        create(1, "User", { id: "u1", handle: "ann" }),
        create(2, "Post", { id: "p1", authorHandle: "ann" }),
        create(3, "Comment", { id: "c1", postHandle: "ann" }),
      ]);

      // Another device renamed u1. The changelog lists only u1, not the rows Postgres changed with it.
      const result = await applyPull(client, [
        { ...create(4, "User", { id: "u1", handle: "annie" }), operation: "update" },
      ]);

      expect(result).toMatchObject({ applied: 1, halted: false });
      expect(await scanAll(client, "users")).toEqual([{ id: "u1", handle: "annie" }]);
      expect(await scanAll(client, "posts")).toEqual([{ id: "p1", authorHandle: post }]);
      expect(await scanAll(client, "comments")).toEqual([{ id: "c1", postHandle: comment }]);
      expect(await scanAll(client, OUTBOX_STORE.name)).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it("writes the row without its actions when a later change in the changelog has to come first", async () => {
    const client = await clientWith("setDefault");
    try {
      await applyPull(client, [
        create(1, "User", { id: "u1", handle: "ann" }),
        create(2, "Post", { id: "p1", authorHandle: "ann" }),
        create(3, "Post", { id: "p2", authorHandle: "nobody" }),
      ]);

      // On the server p2 was deleted before u1 was renamed, but u1's first entry already carries the new handle.
      // Resetting p1 to "nobody" now would break the unique index that p2 still occupies here.
      const renamed = create(4, "User", { id: "u1", handle: "annie" });
      const result = await applyPull(client, [
        { ...renamed, operation: "update" },
        { changelogId: changelogId(5), model: "Post", operation: "delete", keyPath: "p2", record: null },
      ]);

      expect(result).toMatchObject({ applied: 2, halted: false });
      expect(await scanAll(client, "users")).toEqual([{ id: "u1", handle: "annie" }]);
      expect(await scanAll(client, "posts")).toEqual([{ id: "p1", authorHandle: "ann" }]);
    } finally {
      await client.close();
    }
  });

  it("halts, and changes nothing, when storage runs out while an action writes a child", async () => {
    const client = await clientWith("cascade");
    const put = IDBObjectStore.prototype.put;
    try {
      await applyPull(client, [
        create(1, "User", { id: "u1", handle: "ann" }),
        create(2, "Post", { id: "p1", authorHandle: "ann" }),
      ]);
      const renamed = { ...create(3, "User", { id: "u1", handle: "annie" }), operation: "update" as const };

      IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<typeof put>) {
        if (this.name === "posts") throw new DOMException("The disk is full", "QuotaExceededError");
        return put.apply(this, args);
      };
      expect(await applyPull(client, [renamed])).toMatchObject({ applied: 0, halted: true, lastChangelogId: null });
      IDBObjectStore.prototype.put = put;
      expect(await scanAll(client, "users")).toEqual([{ id: "u1", handle: "ann" }]);

      expect(await applyPull(client, [renamed])).toMatchObject({ applied: 1, halted: false });
      expect(await scanAll(client, "posts")).toEqual([{ id: "p1", authorHandle: "annie" }]);
    } finally {
      IDBObjectStore.prototype.put = put;
      await client.close();
    }
  });
});
