import { afterEach, describe, expect, it } from "vitest";
import { createSyncWorker } from "../src/core/sync-worker";
import type { PushCompletedEvent } from "../src/core/sync-worker";
import { versionMetaKey } from "../src/core/version-meta";
import type { OutboxEvent, PushResult, VersionMetaRecord } from "../src/types";
import { defineContract } from "@prisma-idb/family-idb/contract-ts";
import idbFamilyPack from "@prisma-idb/family-idb/pack";
import idbTargetPack from "@prisma-idb/target-idb/pack";
import type { IdbContract } from "@prisma-idb/client-idb/orm";
import { applyPull, createSyncIdbClient } from "../src/exports/client";
import {
  OUTBOX_STORE,
  VERSION_META_STORE,
  SYNC_META_STORE,
  asAccessors,
  changelogId,
  createTestSyncClient,
  keyGet,
  openTestDb,
  scanAll,
  testDbName,
  lastPage,
} from "./helpers";

type TestClient = Awaited<ReturnType<typeof createTestSyncClient>>["client"];

const workers: ReturnType<typeof createSyncWorker>[] = [];

afterEach(() => {
  for (const worker of workers.splice(0)) worker.stop();
});

/** Runs one sync cycle whose push the server answers with `answer`; returns the cycle's `pushcompleted` events. */
async function syncOnce(
  client: TestClient,
  answer: (event: OutboxEvent) => PushResult,
  options: { batchSize?: number } = {}
): Promise<PushCompletedEvent[]> {
  const worker = createSyncWorker({
    syncClient: client,
    pushHandler: async (events) => events.map(answer),
    pullHandler: async () => lastPage(),
    ...options,
  });
  workers.push(worker);
  const pushes: PushCompletedEvent[] = [];
  worker.on("pushcompleted", (p) => pushes.push(p));
  await worker.forceSync();
  return pushes;
}

const accept = (event: OutboxEvent): PushResult => ({ id: event.id, success: true });

const reject =
  (record?: Record<string, unknown> | null) =>
  (event: OutboxEvent): PushResult => ({
    id: event.id,
    success: false,
    error: "Failed to apply event",
    retryable: false,
    ...(record !== undefined && { record }),
  });

const outbox = (client: TestClient) => scanAll(client, "_idb_sync_outbox") as unknown as Promise<OutboxEvent[]>;
const versionMeta = (client: TestClient, id: string) =>
  keyGet(client, "_idb_sync_version_meta", id) as Promise<VersionMetaRecord | undefined>;

describe("a push the server rejected for good", () => {
  it("undoes a rejected create: the local row goes, the flag clears and no new outbox event appears", async () => {
    const { client } = await createTestSyncClient();
    await asAccessors(client.orm)["users"]!.create({ id: "u1", name: "Alice" });

    const [push] = await syncOnce(client, reject(null));

    expect(push).toMatchObject({ synced: 0, failed: 1, unreconciled: 0, pullBlocked: false });
    expect(await scanAll(client, "users")).toEqual([]);
    expect((await versionMeta(client, 'User::"u1"'))?.localChangePending).toBe(false);
    // The rejected event is kept, marked dead, as the recovery record of what the user wrote.
    expect(await outbox(client)).toMatchObject([{ entityType: "User", synced: false, retryable: false, tries: 1 }]);
  });

  it("replaces a rejected update with the server's row", async () => {
    const { client } = await createTestSyncClient();
    const users = asAccessors(client.orm)["users"]!;
    await users.create({ id: "u1", name: "Alice" });
    await syncOnce(client, accept);
    await users.where({ id: "u1" }).updateFirst({ name: "Local edit" });

    await syncOnce(client, reject({ id: "u1", name: "Server name" }));

    expect(await scanAll(client, "users")).toEqual([{ id: "u1", name: "Server name" }]);
    expect((await versionMeta(client, 'User::"u1"'))?.localChangePending).toBe(false);
  });

  it("restores a row whose delete was rejected", async () => {
    const { client } = await createTestSyncClient();
    const users = asAccessors(client.orm)["users"]!;
    await users.create({ id: "u1", name: "Alice" });
    await syncOnce(client, accept);
    await users.delete("u1");
    expect(await scanAll(client, "users")).toEqual([]);

    await syncOnce(client, reject({ id: "u1", name: "Alice" }));

    expect(await scanAll(client, "users")).toEqual([{ id: "u1", name: "Alice" }]);
  });

  it.each([
    { name: "scalar", compound: false },
    { name: "compound", compound: true },
  ])("reconciles a rejected create whose key is Bytes ($name key)", async ({ compound }) => {
    const keyPath = compound ? ["tenant", "id"] : "id";
    const dbName = testDbName();
    (
      await openTestDb(dbName, [{ name: "assets", keyPath }, OUTBOX_STORE, VERSION_META_STORE, SYNC_META_STORE])
    ).close();
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: { Asset: { store: "assets", key: keyPath, fields: { tenant: "String", id: "Bytes", name: "String" } } },
    }) as unknown as IdbContract;
    const client = createSyncIdbClient({ contract, dbName, trackedModels: "*" });
    const assets = asAccessors(client.orm)["assets"]!;
    const row = { tenant: "t1", id: new Uint8Array([1, 2]), name: "local" };
    const wireRow = { tenant: "t1", id: "AQI=", name: "server" };

    // `null`: the create is undone.
    await assets.create(row);
    await syncOnce(client, reject(null));
    expect(await scanAll(client, "assets")).toEqual([]);

    // A row: the local write is replaced by it.
    await assets.create(row);
    await syncOnce(client, reject(wireRow));
    expect(await scanAll(client, "assets")).toEqual([{ ...wireRow, id: new Uint8Array([1, 2]) }]);
    expect(await outbox(client)).toMatchObject([{ retryable: false }, { retryable: false }]);
  });

  it("carries on when a rejected delete targets a row the server already deleted", async () => {
    const { client } = await createTestSyncClient();
    const users = asAccessors(client.orm)["users"]!;
    await users.create({ id: "u1", name: "Alice" });
    await syncOnce(client, accept);
    await users.delete("u1");

    const [push] = await syncOnce(client, reject(null));

    expect(push).toMatchObject({ failed: 1, unreconciled: 0 });
    expect(await scanAll(client, "users")).toEqual([]);
  });

  it("removes the queued children of a rejected create when their own events are rejected", async () => {
    const { client } = await createTestSyncClient();
    await asAccessors(client.orm)["users"]!.create({ id: "u1", name: "Alice" });
    await asAccessors(client.orm)["posts"]!.create({ id: "p1", title: "Hello", authorId: "u1" });

    // One event per batch, so the child is rejected in a later batch than its parent.
    const pushes = await syncOnce(client, reject(null), { batchSize: 1 });

    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toMatchObject({ failed: 2, unreconciled: 0 });
    expect(await scanAll(client, "users")).toEqual([]);
    expect(await scanAll(client, "posts")).toEqual([]);
  });

  it.each([
    ["has no record (an older server)", undefined],
    ["has a record that fails the client contract", { id: "u1", name: 42 }],
    ["has a record for a different key", { id: "u2", name: "Bob" }],
  ])("keeps the local write and counts it as unreconciled when the rejection %s", async (_label, record) => {
    const { client } = await createTestSyncClient();
    await asAccessors(client.orm)["users"]!.create({ id: "u1", name: "Alice" });

    const [push] = await syncOnce(client, reject(record));

    expect(push).toMatchObject({ failed: 1, unreconciled: 1 });
    expect(await scanAll(client, "users")).toEqual([{ id: "u1", name: "Alice" }]);
    expect(await outbox(client)).toMatchObject([{ retryable: false }]);
  });

  it("does not touch the local row for a failure the server says is retryable", async () => {
    const { client } = await createTestSyncClient();
    await asAccessors(client.orm)["users"]!.create({ id: "u1", name: "Alice" });

    const [push] = await syncOnce(client, (event) => ({
      id: event.id,
      success: false,
      error: "db down",
      retryable: true,
      record: null,
    }));

    expect(push).toMatchObject({ failed: 1, unreconciled: 0, pullBlocked: true });
    expect(await scanAll(client, "users")).toEqual([{ id: "u1", name: "Alice" }]);
  });

  describe("when a later local event on the same row is still queued", () => {
    it("leaves the row alone, so the later edit never disappears", async () => {
      const { client } = await createTestSyncClient();
      const users = asAccessors(client.orm)["users"]!;
      await users.create({ id: "u1", name: "Alice" });
      await syncOnce(client, accept);
      await users.where({ id: "u1" }).updateFirst({ name: "First edit" });
      await users.where({ id: "u1" }).updateFirst({ name: "Second edit" });

      // The first edit is rejected with the server's row as it was before the second edit landed.
      const [push] = await syncOnce(client, (event) =>
        (event.payload as { patch?: { name?: string } }).patch?.name === "First edit"
          ? reject({ id: "u1", name: "Server name" })(event)
          : accept(event)
      );

      expect(push).toMatchObject({ synced: 1, failed: 1, unreconciled: 0 });
      expect(await scanAll(client, "users")).toEqual([{ id: "u1", name: "Second edit" }]);
      expect((await versionMeta(client, 'User::"u1"'))?.localChangePending).toBe(false);
    });

    it("holds when the server answers in a different order than the events were sent", async () => {
      const { client } = await createTestSyncClient();
      const users = asAccessors(client.orm)["users"]!;
      await users.create({ id: "u1", name: "Alice" });
      await syncOnce(client, accept);
      await users.where({ id: "u1" }).updateFirst({ name: "First edit" });
      await users.where({ id: "u1" }).updateFirst({ name: "Second edit" });

      const worker = createSyncWorker({
        syncClient: client,
        pushHandler: async (events) =>
          events
            .map((event) =>
              (event.payload as { patch?: { name?: string } }).patch?.name === "First edit"
                ? reject({ id: "u1", name: "Server name" })(event)
                : accept(event)
            )
            .reverse(),
        pullHandler: async () => lastPage(),
      });
      workers.push(worker);
      await worker.forceSync();

      expect(await scanAll(client, "users")).toEqual([{ id: "u1", name: "Second edit" }]);
    });

    it("lets the last rejected event replace the row with its own, newer server row", async () => {
      const { client } = await createTestSyncClient();
      const users = asAccessors(client.orm)["users"]!;
      await users.create({ id: "u1", name: "Alice" });
      await syncOnce(client, accept);
      await users.where({ id: "u1" }).updateFirst({ name: "First edit" });
      await users.where({ id: "u1" }).updateFirst({ name: "Second edit" });

      await syncOnce(client, (event) =>
        reject({
          id: "u1",
          name: (event.payload as { patch?: { name?: string } }).patch?.name === "First edit" ? "Stale" : "Fresh",
        })(event)
      );

      expect(await scanAll(client, "users")).toEqual([{ id: "u1", name: "Fresh" }]);
    });

    it("does not delete a row the user deleted and created again under the same key", async () => {
      const { client } = await createTestSyncClient();
      const users = asAccessors(client.orm)["users"]!;
      await users.create({ id: "u1", name: "Alice" });
      await syncOnce(client, accept);
      await users.where({ id: "u1" }).updateFirst({ name: "Edit" });
      await users.delete("u1");
      await users.create({ id: "u1", name: "Again" });

      // Another device already removed the row, so the update and the delete are rejected; the create is not.
      await syncOnce(client, (event) => (event.operation === "create" ? accept(event) : reject(null)(event)));

      expect(await scanAll(client, "users")).toEqual([{ id: "u1", name: "Again" }]);
    });
  });
});

describe("a rejected edit of a Bytes-key row that an older version queued", () => {
  const id = new Uint8Array([1, 2, 255]);
  // Older versions built the id from the raw bytes, and the event and its metadata still carry it.
  const oldMetaId = `Asset::${JSON.stringify([id, "Infinity"])}`;

  /** A client whose `Asset` rows have a compound Bytes and Float key. */
  async function assetClient() {
    const dbName = testDbName();
    const assets = { name: "assets", keyPath: ["id", "score"] };
    (await openTestDb(dbName, [assets, OUTBOX_STORE, VERSION_META_STORE, SYNC_META_STORE])).close();
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        Asset: { store: "assets", key: ["id", "score"], fields: { id: "Bytes", score: "Float", name: "String" } },
      },
    }) as unknown as IdbContract;
    return createSyncIdbClient({ contract, dbName }) as unknown as TestClient;
  }

  /** Gives the queued events and their metadata the id an older version would have used. */
  async function useOldIds(client: TestClient, operation?: string): Promise<void> {
    await client.withTransaction([OUTBOX_STORE.name, VERSION_META_STORE.name], async (scope) => {
      const run = (plan: object) => scope.execute(plan as never);
      for (const event of await run({ kind: "cursor-scan", storeName: OUTBOX_STORE.name })) {
        const record = { ...event, ...(operation && { operation }), versionMetaId: oldMetaId };
        await run({ kind: "put", storeName: OUTBOX_STORE.name, record });
      }
      const [meta] = await run({ kind: "cursor-scan", storeName: VERSION_META_STORE.name });
      await run({ kind: "delete", storeName: VERSION_META_STORE.name, key: meta!["id"] });
      await run({ kind: "put", storeName: VERSION_META_STORE.name, record: { ...meta, id: oldMetaId } });
    });
  }

  it.each([
    ["a create, which it removes", "create", null, []],
    [
      "an update, which it replaces",
      "update",
      { id: "AQL/", score: "Infinity", name: "Server" },
      [{ id, score: Infinity, name: "Server" }],
    ],
  ] as const)("undoes %s", async (_name, operation, record, expected) => {
    const client = await assetClient();
    try {
      await asAccessors(client.orm)["assets"]!.create({ id, score: Infinity, name: "Local" });
      await useOldIds(client, operation);

      const [push] = await syncOnce(client, reject(record));

      expect(push).toMatchObject({ failed: 1, unreconciled: 0 });
      expect(await scanAll(client, "assets")).toEqual(expected);
    } finally {
      await client.close();
    }
  });

  it("keeps the row while a second edit with the old id is queued, though a pull added metadata without one", async () => {
    const client = await assetClient();
    try {
      const assets = asAccessors(client.orm)["assets"]!;
      await assets.create({ id, score: Infinity, name: "First" });
      await assets.where({ name: "First" }).updateFirst({ name: "Second" });
      await useOldIds(client);
      await client.withTransaction([VERSION_META_STORE.name], (scope) =>
        scope.execute({
          kind: "put",
          storeName: VERSION_META_STORE.name,
          record: {
            id: versionMetaKey("Asset", [id, Infinity]),
            model: "Asset",
            key: ["AQL/", "Infinity"],
            lastAppliedChangeId: "1",
            localChangePending: false,
          },
        } as never)
      );

      await syncOnce(client, (event) => (event.operation === "create" ? reject(null)(event) : accept(event)), {
        batchSize: 1,
      });

      expect(await scanAll(client, "assets")).toEqual([{ id, score: Infinity, name: "Second" }]);
    } finally {
      await client.close();
    }
  });
});

describe("a rejected transaction that moved a unique value between rows", () => {
  async function boardClient(keyType: "String" | "Bytes" = "String", id: unknown = "a"): Promise<TestClient> {
    const dbName = testDbName();
    const boards = { name: "boards", keyPath: "id", indexes: [{ name: "bySlug", keyPath: "slug", unique: true }] };
    (await openTestDb(dbName, [boards, OUTBOX_STORE, VERSION_META_STORE, SYNC_META_STORE])).close();
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        Board: {
          store: "boards",
          key: "id",
          fields: { id: keyType, slug: "String" },
          indexes: { bySlug: { keyPath: "slug", unique: true } },
        },
      },
    }) as unknown as IdbContract;
    const client = createSyncIdbClient({ contract, dbName });
    await client.withoutTracking((orm) => asAccessors(orm)["boards"]!.create({ id, slug: "home" }));
    return client as unknown as TestClient;
  }

  it("restores both rows instead of failing on the unique index", async () => {
    const client = await boardClient();
    try {
      await client.transaction(["boards"], async (tx) => {
        const accessor = asAccessors(tx)["boards"]!;
        await accessor.delete("a");
        await accessor.create({ id: "b", slug: "home" });
      });

      const [push] = await syncOnce(client, (event) =>
        reject(event.operation === "delete" ? { id: "a", slug: "home" } : null)(event)
      );

      expect(push).toMatchObject({ failed: 2, unreconciled: 0, pullBlocked: false });
      expect(await scanAll(client, "boards")).toEqual([{ id: "a", slug: "home" }]);
    } finally {
      await client.close();
    }
  });

  it("leaves a row alone, and still records the results, while a newer edit keeps its value on another row", async () => {
    const client = await boardClient();
    try {
      await client.transaction(["boards"], async (tx) => {
        const accessor = asAccessors(tx)["boards"]!;
        await accessor.where({ id: "a" }).updateFirst({ slug: "old" });
        await accessor.create({ id: "b", slug: "home" });
      });
      await asAccessors(client.orm)["boards"]!.where({ id: "b" }).updateFirst({ slug: "home" });

      // The first request carries the group, and the second the newer edit of a row the server doesn't have.
      let edits = 0;
      const [push] = await syncOnce(
        client,
        (event) => {
          if (event.operation === "create") return reject(null)(event);
          return edits++ === 0 ? reject({ id: "a", slug: "home" })(event) : reject(null)(event);
        },
        { batchSize: 1 }
      );

      expect(push).toMatchObject({ failed: 3, unreconciled: 1, pullBlocked: false });
      expect(await scanAll(client, "boards")).toEqual([{ id: "a", slug: "old" }]);
    } finally {
      await client.close();
    }
  });

  it("restores a row with a Bytes key that already holds the unique value itself", async () => {
    const id = new Uint8Array([1, 2]);
    const client = await boardClient("Bytes", id);
    try {
      await asAccessors(client.orm)["boards"]!.where({ slug: "home" }).updateFirst({ slug: "home" });

      const [push] = await syncOnce(client, reject({ id: "AQI=", slug: "home" }));

      expect(push).toMatchObject({ failed: 1, unreconciled: 0 });
      expect(await scanAll(client, "boards")).toEqual([{ id, slug: "home" }]);
    } finally {
      await client.close();
    }
  });
});

describe("the version of a restored row", () => {
  const stale = (event: OutboxEvent): PushResult => ({
    ...reject({ id: "u1", name: "Server name" })(event),
    version: changelogId(9),
  });

  it.each([
    ["a row and its version", (event: OutboxEvent) => stale(event)],
    ["no row and no version", (event: OutboxEvent) => reject(null)(event)],
  ])("is ignored with its row if another tab already pulled a newer row (%s)", async (_name, answer) => {
    const { client } = await createTestSyncClient();
    await asAccessors(client.orm)["users"]!.create({ id: "u1", name: "Alice" });
    const worker = createSyncWorker({
      syncClient: client,
      pushHandler: async (events) => {
        // The other tab settles the event and pulls before this tab gets its answer.
        await syncOnce(client, answer);
        const log = {
          model: "User",
          keyPath: "u1",
          operation: "update" as const,
          record: { id: "u1", name: "Newest" },
        };
        await applyPull(client, [{ ...log, changelogId: changelogId(12) }]);
        return events.map(answer);
      },
      pullHandler: async () => lastPage(),
    });
    workers.push(worker);
    await worker.forceSync();

    expect(await scanAll(client, "users")).toEqual([{ id: "u1", name: "Newest" }]);
    expect((await versionMeta(client, 'User::"u1"'))?.lastAppliedChangeId).toBe(changelogId(12));
  });

  it("stays settled when this tab's own request then fails", async () => {
    const { client } = await createTestSyncClient();
    await asAccessors(client.orm)["users"]!.create({ id: "u1", name: "Alice" });
    const worker = createSyncWorker({
      syncClient: client,
      pushHandler: async () => {
        await syncOnce(client, stale);
        throw new Error("timed out");
      },
      pullHandler: async () => lastPage(),
    });
    workers.push(worker);
    await expect(worker.forceSync()).rejects.toThrow("timed out");

    expect(await client.outbox.pendingCount()).toBe(0);
  });

  it("can be older than the last pulled entry, which a skipped event wrote", async () => {
    const { client } = await createTestSyncClient();
    const log = { model: "User", keyPath: "u1", operation: "delete" as const, record: null };
    await applyPull(client, [{ ...log, changelogId: changelogId(12) }]);
    await asAccessors(client.orm)["users"]!.create({ id: "u1", name: "Rejected" });

    await syncOnce(client, (event) => ({ ...reject(null)(event), version: changelogId(9) }));

    expect(await scanAll(client, "users")).toEqual([]);
  });

  it("is the base of the next edit", async () => {
    const { client } = await createTestSyncClient();
    const users = asAccessors(client.orm)["users"]!;
    await users.create({ id: "u1", name: "Alice" });

    await syncOnce(client, stale);
    await users.where({ id: "u1" }).updateFirst({ name: "Second edit" });
    const sent: OutboxEvent[] = [];
    await syncOnce(client, (event) => {
      sent.push(event);
      return accept(event);
    });

    expect(sent.map((event) => event.baseVersion)).toEqual([changelogId(9)]);
  });

  it("stays unknown while a newer local edit keeps the row from being restored", async () => {
    const { client } = await createTestSyncClient();
    const users = asAccessors(client.orm)["users"]!;
    await users.create({ id: "u1", name: "Alice" });
    await users.where({ id: "u1" }).updateFirst({ name: "Edit of the stale row" });

    await syncOnce(client, stale, { batchSize: 1 });
    const events = (await outbox(client)).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

    // Both edits were made on the row the server refused, so neither may claim its version.
    expect(events.map((event) => [event.operation, event.baseVersion, event.retryable])).toEqual([
      ["create", null, false],
      ["update", null, false],
    ]);
  });
});
