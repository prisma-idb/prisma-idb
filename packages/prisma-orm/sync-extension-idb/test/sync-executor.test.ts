/**
 * SyncInterceptorExecutor — exercised through a real createSyncIdbClient
 * against fake-indexeddb (not mocked at the plan level), since the whole
 * point is that the extended batch plan actually reaches the driver and
 * commits atomically in one IDB transaction.
 */
import { describe, expect, it, vi } from "vitest";
import { IDBKeyRange as FakeIDBKeyRange } from "fake-indexeddb";
import { AsyncIterableResult } from "@prisma/orm-framework/components/runtime";
import type { IdbQueryPlan } from "@prisma-idb/adapter-idb/runtime";
import { all, type IdbContract, type IdbQueryExecutor } from "@prisma-idb/client-idb/orm";
import { createSyncIdbClient, getNextBatch } from "../src/exports/client";
import { SyncInterceptorExecutor } from "../src/core/sync-executor";
import { defineContract } from "@prisma-idb/family-idb/contract-ts";
import idbFamilyPack from "@prisma-idb/family-idb/pack";
import idbTargetPack from "@prisma-idb/target-idb/pack";
import {
  OUTBOX_STORE,
  SYNC_META_STORE,
  VERSION_META_STORE,
  asAccessors,
  createTestSyncClient,
  keyGet,
  openTestDb,
  scanAll,
  testContract,
  testDbName,
} from "./helpers";
import type { TestStoreAccessor } from "./helpers";
import type { IdbMiddleware } from "@prisma-idb/runtime-idb/runtime";

/** `testContract()` with the `users` store switched to `autoIncrement`. */
function autoIncrementUsersContract(): IdbContract {
  const contract = testContract();
  const stores = contract.storage.stores;
  return {
    ...contract,
    storage: { ...contract.storage, stores: { ...stores, users: { ...stores["users"]!, autoIncrement: true } } },
  } as IdbContract;
}

describe("SyncInterceptorExecutor — autoIncrement keys", () => {
  it("rejects a synced model whose store uses autoIncrement", () => {
    expect(() => createSyncIdbClient({ contract: autoIncrementUsersContract(), dbName: testDbName() })).toThrow(
      /Synced models can't use @default\(autoincrement\(\)\) keys: User\./
    );
  });

  it("allows an autoIncrement model left out of trackedModels", () => {
    expect(() =>
      createSyncIdbClient({ contract: autoIncrementUsersContract(), dbName: testDbName(), trackedModels: ["Post"] })
    ).not.toThrow();
  });
});

describe("SyncInterceptorExecutor — plans that can't sync", () => {
  /** An executor yielding a recognizable row, so delegation is observable in the result. */
  function stubExecutor(): IdbQueryExecutor {
    return {
      query: () =>
        new AsyncIterableResult(
          (async function* () {
            yield { id: "u1", name: "Alice" };
          })()
        ),
    } as never;
  }

  /** A hand-built plan: `client-idb` itself never sends these kinds to a tracked model's `query()`. */
  function handBuiltPlan(ast: NonNullable<IdbQueryPlan["ast"]>): IdbQueryPlan {
    const meta = { target: "idb", storageHash: "test", lane: "test" };
    return { meta, idbPlan: { meta, kind: "cursor-scan", storeName: "users" }, ast } as IdbQueryPlan;
  }

  const unsyncablePlans = [
    { kind: "update", modelName: "User", patch: { name: "Bob" } },
    { kind: "updateAll", modelName: "User", patch: { name: "Bob" } },
    { kind: "deleteAll", modelName: "User" },
  ] as const;

  it.each(unsyncablePlans)('rejects a "$kind" plan on a tracked model before running it', (ast) => {
    const inner = stubExecutor();
    const executor = new SyncInterceptorExecutor(inner, { contract: testContract(), trackedModels: "*" });

    expect(() => executor.query(handBuiltPlan(ast))).toThrow(
      `a "${ast.kind}" plan on the synced model User can't be synced`
    );
  });

  it("returns results for a plan on a model that is not tracked", async () => {
    const inner = stubExecutor();
    const executor = new SyncInterceptorExecutor(inner, { contract: testContract(), trackedModels: ["Post"] });

    const result = executor.query(handBuiltPlan({ kind: "deleteAll", modelName: "User" }));

    expect(await result.toArray()).toEqual([{ id: "u1", name: "Alice" }]);
  });
});

describe("SyncInterceptorExecutor", () => {
  it("writes an outbox event + version-meta row alongside a tracked create", async () => {
    const { client } = await createTestSyncClient();

    await asAccessors(client.orm)["users"]!.create({ id: "u1", name: "Alice" });

    const outbox = await scanAll(client, "_idb_sync_outbox");
    expect(outbox).toHaveLength(1);
    const event = outbox[0] as { entityType: string; operation: string; synced: boolean; versionMetaId: string };
    expect(event.entityType).toBe("User");
    expect(event.operation).toBe("create");
    expect(event.synced).toBe(false);
    expect(event.versionMetaId).toBe('User::"u1"');

    const metaRow = await keyGet(client, "_idb_sync_version_meta", event.versionMetaId);
    expect(metaRow).toBeDefined();
    expect((metaRow as { localChangePending: boolean }).localChangePending).toBe(true);
    expect((metaRow as { lastAppliedChangeId: string | null }).lastAppliedChangeId).toBeNull();

    const users = await scanAll(client, "users");
    expect(users).toEqual([{ id: "u1", name: "Alice" }]);
  });

  it("tracks createAll as one outbox event per record, each individually keyed", async () => {
    // Regression test: createAll() always stays on this plan-level path (its
    // batch of `add` ops is atomic on its own, no FK/transaction-scope work
    // needed), and extractKey() used to return undefined for it unconditionally
    // — every record's key IS known statically here (the caller supplies it),
    // but the single-event #buildBatchPlan had no way to express "N records,
    // N keys". The result was one outbox event for the WHOLE array —
    // `{ data: [record, record, ...] }` — which the server couldn't apply at
    // all (it reads payload[keyField] expecting a single flat record).
    const { client } = await createTestSyncClient();
    const users = asAccessors(client.orm)["users"]!;

    await users.createAll([
      { id: "u1", name: "Alice" },
      { id: "u2", name: "Bob" },
    ]);

    const outbox = (await scanAll(client, "_idb_sync_outbox")) as {
      entityType: string;
      operation: string;
      versionMetaId: string | null;
      payload: unknown;
    }[];
    const createEvents = outbox.filter((e) => e.entityType === "User" && e.operation === "create");

    // Two records in, two events out — never one lumped event regardless of
    // how many records createAll() was handed.
    expect(createEvents).toHaveLength(2);
    expect(createEvents.map((e) => e.versionMetaId).sort()).toEqual(['User::"u1"', 'User::"u2"']);
    // Each event's payload is the record itself, not the whole input array —
    // exactly what a single create()'s outbox event already looks like, so
    // the server applies it through the same code path with no special-casing.
    expect(
      createEvents.map((e) => e.payload).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
    ).toEqual([
      { id: "u1", name: "Alice" },
      { id: "u2", name: "Bob" },
    ]);

    for (const event of createEvents) {
      const metaRow = await keyGet(client, "_idb_sync_version_meta", event.versionMetaId!);
      expect(metaRow).toBeDefined();
    }

    // The write and its per-record outbox bookkeeping happened in the same
    // atomic batch plan — both users actually landed.
    expect(await scanAll(client, "users")).toHaveLength(2);
  });

  it('on("outboxwrite") fires once per tracked write, after it\'s committed', async () => {
    const { client } = await createTestSyncClient();
    const users = asAccessors(client.orm)["users"]!;

    const calls: number[] = [];
    const unsubscribe = client.on("outboxwrite", () => calls.push((calls.length ?? 0) + 1));

    await users.create({ id: "u1", name: "Alice" });
    // Fired only after the write actually landed — not eagerly before it.
    expect(await scanAll(client, "_idb_sync_outbox")).toHaveLength(1);
    expect(calls).toHaveLength(1);

    await users.where({ id: "u1" }).updateFirst({ name: "Alicia" });
    expect(calls).toHaveLength(2);

    unsubscribe();
    await users.delete("u1");
    expect(calls).toHaveLength(2); // no longer subscribed
  });

  it('on("outboxwrite") does not fire for an untracked model', async () => {
    const { client } = await createTestSyncClient({ trackedModels: ["Post"] });
    const users = asAccessors(client.orm)["users"]!;

    const calls: number[] = [];
    client.on("outboxwrite", () => calls.push(1));

    await users.create({ id: "u1", name: "Alice" });
    expect(calls).toHaveLength(0);
  });

  it("does not intercept an untracked model", async () => {
    const { client } = await createTestSyncClient({ trackedModels: ["Post"] });

    await asAccessors(client.orm)["users"]!.create({ id: "u1", name: "Alice" });

    const outbox = await scanAll(client, "_idb_sync_outbox");
    expect(outbox).toHaveLength(0);
  });

  it("count() is an untracked read — native or materialized — and never writes an outbox row", async () => {
    const { client } = await createTestSyncClient();
    const users = asAccessors(client.orm)["users"]!;
    await users.create({ id: "u1", name: "Alice" });
    await users.create({ id: "u2", name: "Bob" });

    const outboxBefore = await scanAll(client, "_idb_sync_outbox");
    const calls: number[] = [];
    client.on("outboxwrite", () => calls.push(1));

    expect(await users.count()).toBe(2); // whole-store: native `count` plan
    expect(await users.where({ id: "u1" }).count()).toBe(1); // PK point range: native
    expect(await users.where({ name: "Bob" }).count()).toBe(1); // unindexed: materialized
    expect(await users.where({ id: "u1" }).offset(1).count()).toBe(0);

    expect(calls).toHaveLength(0);
    expect(await scanAll(client, "_idb_sync_outbox")).toEqual(outboxBefore);
  });

  it("writes a delete outbox event with a statically-known key", async () => {
    const { client } = await createTestSyncClient();
    const users = asAccessors(client.orm)["users"]!;

    await users.create({ id: "u1", name: "Alice" });
    await users.delete("u1");

    const outbox = await scanAll(client, "_idb_sync_outbox");
    const deleteEvent = (outbox as { operation: string; versionMetaId: string | null }[]).find(
      (e) => e.operation === "delete"
    );
    expect(deleteEvent).toBeDefined();
    expect(deleteEvent!.versionMetaId).toBe('User::"u1"');
  });

  it("writes an update outbox event keyed by primary key, not a raw filter tree, for a where({id}).updateFirst() with no scalar FK fields", async () => {
    // updateFirst() always routes through executeScalarUpdateWithFkValidation's
    // transaction scope now, whether or not the patch has a scalar FK field
    // — this used to be the plan-level `execute()` path specifically for the
    // no-FK case, which lost the key entirely for anything but a bare
    // equality filter on the primary key (payload carried the AST's raw
    // filter expression instead), silently breaking sync.
    const { client } = await createTestSyncClient();
    const users = asAccessors(client.orm)["users"]!;

    await users.create({ id: "u1", name: "Alice" });
    await users.where({ id: "u1" }).updateFirst({ name: "Alicia" });

    const outbox = await scanAll(client, "_idb_sync_outbox");
    const updateEvent = (
      outbox as {
        operation: string;
        versionMetaId: string | null;
        payload: { patch: unknown; key?: unknown; where?: unknown };
      }[]
    ).find((e) => e.operation === "update");
    expect(updateEvent).toBeDefined();
    expect(updateEvent!.versionMetaId).toBe('User::"u1"');
    expect(updateEvent!.payload.key).toBe("u1");
    expect(updateEvent!.payload.where).toBeUndefined();

    const metaRow = await keyGet(client, "_idb_sync_version_meta", updateEvent!.versionMetaId!);
    expect(metaRow).toBeDefined();
  });

  it("resolves the key from the actually-matched row for a where() filter on a non-key field", async () => {
    // The gap the fix above didn't close: extracting a key by INSPECTING the
    // filter only ever worked for a bare equality check directly on the
    // primary key (`.where({ id })`) — any other field left the key
    // unresolved, and this operation either synced a raw filter tree the
    // server couldn't apply, or (after a later, narrower fix) was rejected
    // outright with "filter does not pin \"id\" by equality". Routing
    // through the transaction scope unconditionally removes the need to
    // guess at all: the key comes from the row the filter actually matched,
    // once it's run — the same mechanism `updateAll()`/cascade deletes
    // already rely on, applied to the single-row case too.
    const { client } = await createTestSyncClient();
    const users = asAccessors(client.orm)["users"]!;

    await users.create({ id: "u1", name: "Alice" });
    await users.where({ name: "Alice" }).updateFirst({ name: "Alicia" });

    const outbox = await scanAll(client, "_idb_sync_outbox");
    const updateEvent = (
      outbox as { operation: string; versionMetaId: string | null; payload: { patch: unknown; key?: unknown } }[]
    ).find((e) => e.operation === "update");
    expect(updateEvent).toBeDefined();
    expect(updateEvent!.payload.key).toBe("u1");
    expect(updateEvent!.versionMetaId).toBe('User::"u1"');

    const metaRow = await keyGet(client, "_idb_sync_version_meta", updateEvent!.versionMetaId!);
    expect(metaRow).toBeDefined();
  });
});

describe("SyncInterceptorExecutor.transaction() — relational mutations", () => {
  it("tracks a create on a model with a scalar FK field (previously threw: 'requires transaction support')", async () => {
    const { client } = await createTestSyncClient();
    const users = asAccessors(client.orm)["users"]!;
    const posts = asAccessors(client.orm)["posts"]!;

    await users.create({ id: "u1", name: "Alice" });
    await posts.create({ id: "p1", title: "Hi", authorId: "u1" });

    const outbox = await scanAll(client, "_idb_sync_outbox");
    const postCreate = (outbox as { entityType: string; operation: string; versionMetaId: string | null }[]).find(
      (e) => e.entityType === "Post" && e.operation === "create"
    );
    expect(postCreate).toBeDefined();
    expect(postCreate!.versionMetaId).toBe('Post::"p1"');

    const metaRow = await keyGet(client, "_idb_sync_version_meta", postCreate!.versionMetaId!);
    expect(metaRow).toBeDefined();
  });

  it("tracks a delete on a model with enforceable child relations, cascading the children locally", async () => {
    const { client } = await createTestSyncClient();
    const users = asAccessors(client.orm)["users"]!;
    const posts = asAccessors(client.orm)["posts"]!;

    await users.create({ id: "u1", name: "Alice" });
    await posts.create({ id: "p1", title: "Hi", authorId: "u1" });
    await users.delete("u1");

    // The cascade (onDelete: cascade) removed the child Post locally.
    expect(await scanAll(client, "posts")).toHaveLength(0);

    // The explicitly-deleted User is tracked...
    const outbox = await scanAll(client, "_idb_sync_outbox");
    const userDelete = (outbox as { entityType: string; operation: string }[]).find(
      (e) => e.entityType === "User" && e.operation === "delete"
    );
    expect(userDelete).toBeDefined();

    // ...and so is the cascade-deleted Post: the delete issues one `delete`
    // per row against the same wrapped transaction scope, children first, and
    // every row it removes gets its own outbox event, keyed by that row's own
    // primary key.
    const postDelete = (outbox as { entityType: string; operation: string; versionMetaId: string | null }[]).find(
      (e) => e.entityType === "Post" && e.operation === "delete"
    );
    expect(postDelete).toBeDefined();
    expect(postDelete!.versionMetaId).toBe('Post::"p1"');

    const metaRow = await keyGet(client, "_idb_sync_version_meta", postDelete!.versionMetaId!);
    expect(metaRow).toBeDefined();
  });

  it('on("outboxwrite") fires once per cascaded row now that cascade is recursive (multi-hop)', async () => {
    // Cascade used to be a single blind `scan-write` (write: "delete")
    // touching every matching child in one `execute()` call, so all of them
    // landed in one outbox-write firing. Recursive (multi-hop) cascade
    // requires reading each child individually (cursor-scan, then recurse
    // into ITS OWN children, then delete it) so a deeper cascade can be
    // enforced — that per-row processing means each cascaded child is now
    // its own `execute({ kind: "delete", ... })` call, and therefore its own
    // outbox-write firing. Every row is still tracked, correctly keyed, and
    // strictly ordered before its parent (see the next test) — only the
    // batching *granularity* changed, not correctness.
    const { client } = await createTestSyncClient();
    const users = asAccessors(client.orm)["users"]!;
    const posts = asAccessors(client.orm)["posts"]!;

    await users.create({ id: "u1", name: "Alice" });
    await posts.create({ id: "p1", title: "Hi", authorId: "u1" });
    await posts.create({ id: "p2", title: "Yo", authorId: "u1" });

    const firings: { modelName: string; operation: string; key: unknown }[][] = [];
    client.on("outboxwrite", (entries) => firings.push([...entries]));

    await users.delete("u1"); // cascades to both posts

    // Firing 1 & 2: one per cascaded Post delete. Firing 3: the User's own delete.
    expect(firings).toHaveLength(3);
    expect(firings.every((f) => f.length === 1)).toBe(true);

    const postFirings = firings.filter((f) => f[0]!.modelName === "Post");
    expect(postFirings.every((f) => f[0]!.operation === "delete")).toBe(true);
    expect(postFirings.map((f) => f[0]!.key).sort()).toEqual(["p1", "p2"]);

    const userFiring = firings.find((f) => f[0]!.modelName === "User")!;
    expect(userFiring).toBeDefined();
    expect(userFiring[0]).toMatchObject({ modelName: "User", operation: "delete", key: "u1" });
  });

  it('on("outboxwrite") carries the resolved key and outbox payload for a plain create', async () => {
    const { client } = await createTestSyncClient();
    const users = asAccessors(client.orm)["users"]!;

    const firings: unknown[] = [];
    client.on("outboxwrite", (entries) => firings.push([...entries]));

    await users.create({ id: "u1", name: "Alice" });

    expect(firings).toEqual([
      [{ modelName: "User", operation: "create", key: "u1", payload: { id: "u1", name: "Alice" } }],
    ]);
  });

  it('on("outboxwrite") batches createAll\'s records into one firing', async () => {
    const { client } = await createTestSyncClient();
    const users = asAccessors(client.orm)["users"]!;

    const firings: { modelName: string; key: unknown }[][] = [];
    client.on("outboxwrite", (entries) => firings.push([...entries]));
    const pending: Promise<number>[] = [];
    client.on("outboxchange", () => pending.push(client.outbox.pendingCount()));

    await users.createAll([
      { id: "u1", name: "Alice" },
      { id: "u2", name: "Bob" },
    ]);

    expect(firings).toHaveLength(1);
    expect(firings[0]!.map((e) => e.key).sort()).toEqual(["u1", "u2"]);
    expect(await Promise.all(pending)).toEqual([2]);
  });

  it("orders a cascade's child-delete outbox events strictly before the parent's — required for the server-side ownership walk", async () => {
    // Todo's ownership check walks Todo→Board→User; pushed out of order
    // (parent Board's delete applied before its Todos'), the child deletes
    // would fail authorization once the Board row is already gone
    // server-side. All of these writes happen synchronously in the same
    // cascade, so without a monotonic tiebreaker their `createdAt` values
    // could tie at millisecond resolution and sort arbitrarily.
    const { client } = await createTestSyncClient();
    const users = asAccessors(client.orm)["users"]!;
    const posts = asAccessors(client.orm)["posts"]!;

    await users.create({ id: "u1", name: "Alice" });
    await posts.create({ id: "p1", title: "Hi", authorId: "u1" });
    await posts.create({ id: "p2", title: "Yo", authorId: "u1" });
    await users.delete("u1"); // cascades to both posts

    const batch = await getNextBatch(client.rawClient, { limit: 20 });
    const deletes = batch.filter((e) => e.operation === "delete");
    expect(deletes.map((e) => e.entityType)).toEqual(["Post", "Post", "User"]);
    // Strictly increasing, not just non-decreasing — the whole point of the
    // monotonic tiebreaker is to break same-millisecond ties deterministically.
    for (let i = 1; i < deletes.length; i++) {
      expect(deletes[i]!.createdAt.getTime()).toBeGreaterThan(deletes[i - 1]!.createdAt.getTime());
    }
  });

  it("tracks updateAll as one outbox event per affected row, each individually keyed", async () => {
    // Regression test: updateAll() used to stay on the plan-level `execute()`
    // path, which can only extend a plan with outbox ops BEFORE it runs —
    // impossible to key per-row for a bulk write, since the affected row set
    // isn't known until the scan-write actually executes. It wrote exactly
    // ONE outbox event for the whole batch, with a raw filter tree instead of
    // a key, which the server could never turn back into "which rows changed"
    // (see sync-sql-adapter.ts's toSyncPushPayload). updateAll() now always
    // routes through the transaction scope instead (store-accessor.ts), so
    // this goes through the exact same per-row tracking as the cascade case
    // above.
    const { client } = await createTestSyncClient();
    const users = asAccessors(client.orm)["users"]!;

    await users.create({ id: "u1", name: "Alice" });
    await users.create({ id: "u2", name: "Bob" });
    await users.create({ id: "u3", name: "Carol" });

    await users.where({ name: "Alice" }).updateAll({ name: "Alicia" }).toArray();
    await users.where(all()).updateAll({ name: "Everyone" }).toArray(); // touches all 3

    const outbox = (await scanAll(client, "_idb_sync_outbox")) as {
      operation: string;
      versionMetaId: string | null;
      payload: { patch: unknown; key?: unknown; where?: unknown };
    }[];
    const updateEvents = outbox.filter((e) => e.operation === "update");

    // 1 (Alice, filtered) + 3 (all rows, unfiltered) — never 1 lump event
    // per updateAll() call regardless of how many rows it actually touched.
    expect(updateEvents).toHaveLength(4);
    for (const event of updateEvents) {
      expect(event.payload.key).toBeDefined();
      expect(event.payload.where).toBeUndefined();
      expect(event.versionMetaId).not.toBeNull();
    }

    const keys = updateEvents.map((e) => e.payload.key).sort();
    expect(keys).toEqual(["u1", "u1", "u2", "u3"]); // Alice's row touched by both calls

    // Same guarantee as the cascade test: the write and its outbox
    // bookkeeping happen in one atomic transaction, not stitched together
    // afterward from a separately-observed result.
    const allUsers = await scanAll(client, "users");
    expect((allUsers as { name: string }[]).every((u) => u.name === "Everyone")).toBe(true);
  });

  it("tracks deleteAll (no child relations) as one outbox event per affected row", async () => {
    // Regression test: deleteAll() only went through the transaction scope
    // when the model had enforceable child relations (for cascade/setNull);
    // otherwise it took the same broken plan-level path as updateAll — one
    // lump event for the batch. Users has no child relations in this test's
    // contract, so this exercises exactly the branch that used to be missed.
    const { client } = await createTestSyncClient();
    const users = asAccessors(client.orm)["users"]!;

    await users.create({ id: "u1", name: "Alice" });
    await users.create({ id: "u2", name: "Bob" });
    await users.create({ id: "u3", name: "Carol" });

    await users.where({ name: "Bob" }).deleteAll().toArray();

    const outbox = (await scanAll(client, "_idb_sync_outbox")) as {
      operation: string;
      versionMetaId: string | null;
      payload: { key: unknown };
    }[];
    const deleteEvents = outbox.filter((e) => e.operation === "delete");
    expect(deleteEvents).toHaveLength(1);
    expect(deleteEvents[0]!.payload.key).toBe("u2");
    expect(deleteEvents[0]!.versionMetaId).toBe('User::"u2"');

    expect(await scanAll(client, "users")).toHaveLength(2);
  });

  it("tracks a scan-write update (executeScalarUpdateWithFkValidation's put-merged path)", async () => {
    const { client } = await createTestSyncClient();
    const users = asAccessors(client.orm)["users"]!;
    const posts = asAccessors(client.orm)["posts"]!;

    await users.create({ id: "u1", name: "Alice" });
    await users.create({ id: "u2", name: "Bob" });
    await posts.create({ id: "p1", title: "Hi", authorId: "u1" });
    // Patching a scalar FK field routes through executeScalarUpdateWithFkValidation
    // (FK-existence validation), which issues a scan-write (put-merged, take: 1)
    // against the transaction scope rather than a plain "update" plan.
    await posts.where({ id: "p1" }).updateFirst({ authorId: "u2" });

    const outbox = await scanAll(client, "_idb_sync_outbox");
    const postUpdate = (outbox as { entityType: string; operation: string; versionMetaId: string | null }[]).find(
      (e) => e.entityType === "Post" && e.operation === "update"
    );
    expect(postUpdate).toBeDefined();
    expect(postUpdate!.versionMetaId).toBe('Post::"p1"');
  });

  it("rejects nonunique upsert filters without changing rows or sync tracking", async () => {
    const { client } = await createTestSyncClient();
    const users = asAccessors(client.orm)["users"]!;
    await users.create({ id: "u1", name: "Alice" });
    const outbox = await scanAll(client, "_idb_sync_outbox");
    const metadata = await scanAll(client, "_idb_sync_version_meta");

    await expect(
      users.upsert({ where: { name: "Alice" }, create: { id: "u2", name: "New" }, update: { name: "Updated" } })
    ).rejects.toThrow(/upsert.*complete primary key or unique index/i);

    expect(await scanAll(client, "users")).toEqual([{ id: "u1", name: "Alice" }]);
    expect(await scanAll(client, "_idb_sync_outbox")).toEqual(outbox);
    expect(await scanAll(client, "_idb_sync_version_meta")).toEqual(metadata);
  });

  it("tracks upsert()'s create branch as a normal, correctly-keyed create event", async () => {
    // upsert() always goes through its own atomic transaction-scope path in
    // real usage (store-accessor.ts checks `typeof exec.transaction ===
    // "function"`, true for every real client — the non-transactional
    // fallback next to it is dead code outside a bare test stub). That path
    // issues a plain `add` atomic plan once it's determined the row doesn't
    // exist yet, which SyncInterceptingTransactionScope's `add` case tracks
    // exactly like a normal create() — same shape, same server code path,
    // no "upsert" operation ever reaches the wire.
    const { client } = await createTestSyncClient();
    const users = asAccessors(client.orm)["users"]!;

    await users.upsert({ where: { id: "u1" }, create: { id: "u1", name: "Alice" }, update: { name: "Alicia" } });

    const outbox = (await scanAll(client, "_idb_sync_outbox")) as {
      operation: string;
      versionMetaId: string | null;
      payload: unknown;
    }[];
    expect(outbox).toHaveLength(1);
    expect(outbox[0]!.operation).toBe("create");
    expect(outbox[0]!.payload).toEqual({ id: "u1", name: "Alice" });
    expect(outbox[0]!.versionMetaId).toBe('User::"u1"');
  });

  it("tracks upsert()'s update branch as a normal, correctly-keyed update event", async () => {
    const { client } = await createTestSyncClient();
    const users = asAccessors(client.orm)["users"]!;

    await users.create({ id: "u1", name: "Alice" });
    await users.upsert({ where: { id: "u1" }, create: { id: "u1", name: "New" }, update: { name: "Updated" } });

    const outbox = (await scanAll(client, "_idb_sync_outbox")) as {
      operation: string;
      versionMetaId: string | null;
      payload: { patch: unknown; key: unknown };
    }[];
    const upsertUpdate = outbox.find((e) => e.operation === "update");
    expect(upsertUpdate).toBeDefined();
    expect(upsertUpdate!.payload).toEqual({ patch: { name: "Updated" }, key: "u1" });
    expect(upsertUpdate!.versionMetaId).toBe('User::"u1"');
  });
});

describe("SyncInterceptorExecutor — rejected primary-key changes", () => {
  it.each(["update", "updateAll"] as const)(
    "%s preserves rows, outbox and version metadata",
    async (operation) => {
      const { client } = await createTestSyncClient();
      try {
        const users = asAccessors(client.orm)["users"]!;
        await users.create({ id: "u1", name: "Alice" });
        const outbox = await scanAll(client, "_idb_sync_outbox");
        const versions = await scanAll(client, "_idb_sync_version_meta");
        const result =
          operation === "update"
            ? users.where({ id: "u1" }).updateFirst({ id: "u2" })
            : users.where(all()).updateAll({ id: "u2" }).toArray();
        await expect(result).rejects.toMatchObject({ code: "PRIMARY_KEY_CHANGE_UNSUPPORTED" });
        expect(await scanAll(client, "users")).toEqual([{ id: "u1", name: "Alice" }]);
        expect(await scanAll(client, "_idb_sync_outbox")).toEqual(outbox);
        expect(await scanAll(client, "_idb_sync_version_meta")).toEqual(versions);
      } finally {
        await client.close();
      }
    },
    1000
  );
});

describe("a sync client with an injected key range and no global one", () => {
  it("tracks a cascading delete", async () => {
    const dbName = testDbName();
    const stores = [
      { name: "users", keyPath: "id" },
      { name: "posts", keyPath: "id", indexes: [{ name: "authorId", keyPath: "authorId" }] },
      OUTBOX_STORE,
      VERSION_META_STORE,
      SYNC_META_STORE,
    ];
    (await openTestDb(dbName, stores)).close();
    const client = createSyncIdbClient({
      contract: testContract(),
      dbName,
      trackedModels: "*",
      keyRange: FakeIDBKeyRange,
    });
    try {
      const accessors = asAccessors(client.orm);
      await accessors["users"]!.create({ id: "u1", name: "Alice" });
      await accessors["posts"]!.create({ id: "p1", title: "Hi", authorId: "u1" });
      vi.stubGlobal("IDBKeyRange", undefined);

      await accessors["users"]!.delete("u1");

      const deletes = (await scanAll(client, "_idb_sync_outbox")).filter((event) => event["operation"] === "delete");
      expect(deletes.map((event) => event["entityType"]).sort()).toEqual(["Post", "User"]);
    } finally {
      vi.unstubAllGlobals();
      await client.close();
    }
  });
});

describe("SyncInterceptorExecutor — outbox order after the clock moves back", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;

  const contract = defineContract({
    family: idbFamilyPack,
    target: idbTargetPack,
    models: { Note: { store: "notes", key: "id", fields: { id: "String", text: "String" } } },
  }) as unknown as IdbContract;

  /** A client whose outbox holds an event stamped one day from now, as another page load left it. */
  async function clientWithLaterEvent(middleware: readonly IdbMiddleware[] = []) {
    const dbName = testDbName();
    (
      await openTestDb(dbName, [{ name: "notes", keyPath: "id" }, OUTBOX_STORE, SYNC_META_STORE, VERSION_META_STORE])
    ).close();
    const client = createSyncIdbClient({ contract, dbName, middleware });
    const earlier = {
      id: "earlier",
      entityType: "Note",
      operation: "create",
      payload: { id: "n0", text: "earlier" },
      createdAt: new Date(Date.now() + DAY_MS),
      synced: false,
      syncedAt: null,
      lastAttemptedAt: null,
      tries: 0,
      lastError: null,
      migrationError: null,
      retryable: true,
      versionMetaId: null,
    };
    await client.withTransaction([OUTBOX_STORE.name], (scope) =>
      scope.execute({ kind: "add", storeName: OUTBOX_STORE.name, record: earlier } as never)
    );
    return client;
  }

  it.each([
    ["a create", (notes: TestStoreAccessor) => notes.create({ id: "n1", text: "a" }), ["n1"]],
    [
      "a bulk create",
      (notes: TestStoreAccessor) =>
        notes
          .createAll([
            { id: "n1", text: "a" },
            { id: "n2", text: "b" },
          ])
          .toArray(),
      ["n1", "n2"],
    ],
    [
      "writes in one transaction",
      (notes: TestStoreAccessor) =>
        notes.upsert({ where: { id: "n1" }, create: { id: "n1", text: "a" }, update: { text: "b" } }),
      ["n1"],
    ],
  ] as const)("queues %s after an event with a later timestamp", async (_name, write, ids) => {
    const client = await clientWithLaterEvent();

    await write(asAccessors(client.orm)["notes"]!);

    const batch = await getNextBatch(client.rawClient, { limit: 20 });
    expect(batch.map((event) => (event.payload as { id: string }).id)).toEqual(["n0", ...ids]);
  });

  it("queues writes issued together in one transaction in order", async () => {
    const client = await clientWithLaterEvent();
    const ids = Array.from({ length: 8 }, (_, i) => `n${i + 1}`);

    await client.transaction(["notes"], async (tx) => {
      const notes = asAccessors(tx)["notes"]!;
      await Promise.all(ids.map((id) => notes.create({ id, text: id })));
    });

    const batch = await getNextBatch(client.rawClient, { limit: 20 });
    expect(batch.map((event) => (event.payload as { id: string }).id)).toEqual(["n0", ...ids]);
    expect(new Set(batch.map((event) => event.createdAt.getTime())).size).toBe(batch.length);
  });

  it("queues a delete after the create of the row it removed, when that commits just before the delete runs", async () => {
    let upserts = 0;
    const client = await clientWithLaterEvent([
      {
        name: "create-before-delete",
        // Awaited after the delete's plan is built and before its transaction opens.
        async beforeEncode(plan) {
          if (plan.kind !== "batch" || !plan.ops.some((op) => op.kind === "delete")) return;
          upserts++;
          await notes.upsert({ where: { id: "n1" }, create: { id: "n1", text: "a" }, update: { text: "b" } });
        },
      },
    ]);
    const notes = asAccessors(client.orm)["notes"]!;

    await notes.delete("n1");

    expect(upserts).toBe(1);
    expect(await notes.count()).toBe(0);
    const batch = await getNextBatch(client.rawClient, { limit: 20 });
    expect(batch.slice(1).map((event) => event.operation)).toEqual(["create", "delete"]);
  });
});
