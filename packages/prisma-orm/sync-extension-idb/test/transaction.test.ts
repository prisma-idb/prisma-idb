/**
 * `SyncIdbClient.transaction()` — typed transactions with outbox tracking.
 *
 * `transaction()` records outbox rows for tracked writes in the same IDB
 * transaction. `rawClient.transaction()` is the untracked counterpart.
 */
import { describe, expect, it, vi } from "vitest";
import { markFailed, markSynced } from "../src/exports/client";
import { IdbTransactionCommittedEarlyError } from "@prisma-idb/client-idb/client";
import { IdbRecordValidationError } from "@prisma-idb/client-idb/orm";
import { asAccessors, createTestSyncClient, scanAll, type TestStoreAccessor } from "./helpers";

type TestTx = Record<string, TestStoreAccessor>;
type LooseTransaction = <T>(rootKeys: string[], fn: (tx: TestTx) => Promise<T>) => Promise<T>;

/** `transaction()` is typed against the contract's roots, which the untyped test contract does not carry. */
function transactionOf(client: { transaction: unknown }): LooseTransaction {
  return client.transaction as LooseTransaction;
}

/**
 * Resolves once the next IndexedDB transaction opened after this call has finished. A timer
 * cannot wait for the auto-commit: it races fake-indexeddb's setImmediate-based commit.
 */
function untilNextTransactionFinishes(): () => Promise<void> {
  const finished: Promise<void>[] = [];
  const open = IDBDatabase.prototype.transaction;
  vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (this: IDBDatabase, ...args) {
    const tx = open.apply(this, args);
    finished.push(
      new Promise<void>((resolve) => {
        for (const event of ["complete", "abort", "error"]) tx.addEventListener(event, () => resolve());
      })
    );
    return tx;
  });
  return () => Promise.all(finished).then(() => undefined);
}

describe("SyncIdbClient.transaction()", () => {
  it("commits tracked writes when the callback returns an ORM result directly", async () => {
    const { client } = await createTestSyncClient();
    const emitted: number[] = [];
    client.on("outboxwrite", (entries) => emitted.push(entries.length));
    const user = { id: "u1", name: "Alice" };

    const rows = await client.transaction(["users"], (tx) => tx["users"]!.createAll([user]));

    expect(rows).toEqual([user]);
    expect(await scanAll(client, "users")).toEqual([user]);
    expect(await scanAll(client, "_idb_sync_outbox")).toHaveLength(1);
    expect(emitted).toEqual([1]);
  });

  it("rolls back tracked writes when a directly returned ORM result rejects", async () => {
    const { client } = await createTestSyncClient();
    const emitted: number[] = [];
    client.on("outboxwrite", (entries) => emitted.push(entries.length));

    await expect(
      client.transaction(["users"], (tx) =>
        tx["users"]!.createAll([
          { id: "u1", name: "Alice" },
          { id: "u2", name: 3 },
        ])
      )
    ).rejects.toThrow(IdbRecordValidationError);

    expect(await scanAll(client, "users")).toEqual([]);
    expect(await scanAll(client, "_idb_sync_outbox")).toEqual([]);
    expect(emitted).toEqual([]);
  });

  it("accepts a direct ORM result on the untracked transaction API", async () => {
    const { client } = await createTestSyncClient();
    const emitted: number[] = [];
    client.on("outboxwrite", (entries) => emitted.push(entries.length));
    const user = { id: "u1", name: "Alice" };

    const rows = await client.rawClient.transaction(["users"], (tx) => tx["users"]!.createAll([user]));

    expect(rows).toEqual([user]);
    expect(await scanAll(client, "users")).toEqual([user]);
    expect(await scanAll(client, "_idb_sync_outbox")).toEqual([]);
    expect(emitted).toEqual([]);
  });

  it.each([false, true])("rolls back scalar failures, outbox rows and notifications (caught: %s)", async (caught) => {
    const { client } = await createTestSyncClient();
    const emitted: number[] = [];
    let caughtError: unknown;
    client.on("outboxwrite", (entries) => emitted.push(entries.length));
    await expect(
      transactionOf(client)(["users"], async (tx) => {
        await tx["users"]!.create({ id: "u1", name: "Alice" });
        const invalid = tx["users"]!.where({ id: "u1" }).updateFirst({ name: 3 });
        if (caught)
          await invalid.catch((error: unknown) => {
            caughtError = error;
          });
        else await invalid;
      })
    ).rejects.toThrow();
    if (caught) expect(caughtError).toBeInstanceOf(IdbRecordValidationError);
    expect(await scanAll(client, "users")).toEqual([]);
    expect(await scanAll(client, "_idb_sync_outbox")).toEqual([]);
    expect(emitted).toEqual([]);
  });

  it("rolls back nested scalar failures and their tracked writes", async () => {
    const { client } = await createTestSyncClient();
    const emitted: number[] = [];
    client.on("outboxwrite", (entries) => emitted.push(entries.length));
    await expect(
      asAccessors(client.orm)["users"]!.create({
        id: "u1",
        name: "Alice",
        posts: (rel: { create(data: Record<string, unknown>[]): unknown }) =>
          rel.create([
            { id: "p1", title: "valid" },
            { id: "p2", title: 3 },
          ]),
      })
    ).rejects.toThrow(IdbRecordValidationError);
    expect(await scanAll(client, "users")).toEqual([]);
    expect(await scanAll(client, "posts")).toEqual([]);
    expect(await scanAll(client, "_idb_sync_outbox")).toEqual([]);
    expect(emitted).toEqual([]);
  });
  it("records outbox rows for every tracked write and notifies once the transaction commits", async () => {
    const { client } = await createTestSyncClient();
    const emitted: number[] = [];
    const changes: Promise<number>[] = [];
    client.on("outboxchange", () => changes.push(client.outbox.pendingCount()));
    client.on("outboxwrite", (entries) => emitted.push(entries.length));
    let emittedInsideCallback = -1;

    await transactionOf(client)(["users", "posts"], async (tx) => {
      await tx["users"]!.create({ id: "u1", name: "Alice" });
      await tx["posts"]!.create({ id: "p1", title: "First", authorId: "u1" });
      emittedInsideCallback = emitted.length;
      expect(changes).toEqual([]);
    });

    expect(emittedInsideCallback).toBe(0);
    expect(emitted).toEqual([2]);
    expect(await Promise.all(changes)).toEqual([2]);
    const outbox = await scanAll(client, "_idb_sync_outbox");
    expect(outbox.map((row) => row["entityType"]).sort()).toEqual(["Post", "User"]);
  });

  it("leaves no outbox rows and sends no notification when the callback throws", async () => {
    const { client } = await createTestSyncClient();
    const emitted: number[] = [];
    const changes: Promise<number>[] = [];
    client.on("outboxchange", () => changes.push(client.outbox.pendingCount()));
    client.on("outboxwrite", (entries) => emitted.push(entries.length));

    await expect(
      transactionOf(client)(["users"], async (tx) => {
        await tx["users"]!.create({ id: "u1", name: "Alice" });
        throw new Error("boom");
      })
    ).rejects.toThrow("boom");

    expect(emitted).toEqual([]);
    expect(await Promise.all(changes)).toEqual([]);
    expect(await scanAll(client, "_idb_sync_outbox")).toEqual([]);
    expect(await scanAll(client, "users")).toEqual([]);
  });

  it("notifies about the outbox rows that persisted when IndexedDB commits the transaction before the callback ends", async () => {
    const { client } = await createTestSyncClient();
    const emitted: number[] = [];
    client.on("outboxwrite", (entries) => emitted.push(entries.length));
    const finished = untilNextTransactionFinishes();

    const failure = await transactionOf(client)(["users"], async (tx) => {
      await tx["users"]!.create({ id: "u1", name: "Alice" });
      await finished();
    }).catch((error: unknown) => error);
    vi.restoreAllMocks();

    expect(failure).toBeInstanceOf(IdbTransactionCommittedEarlyError);
    expect(await scanAll(client, "_idb_sync_outbox")).toHaveLength(1);
    expect(emitted).toEqual([1]);
  });

  it("notifies about persisted outbox rows when a validation failure follows the early commit", async () => {
    const { client } = await createTestSyncClient();
    const emitted: number[] = [];
    client.on("outboxwrite", (entries) => emitted.push(entries.length));
    const finished = untilNextTransactionFinishes();

    const failure = await transactionOf(client)(["users"], async (tx) => {
      await tx["users"]!.create({ id: "u1", name: "Alice" });
      await finished();
      // Rejected before it reaches IndexedDB, so the rollback it requests finds a finished transaction.
      await tx["users"]!.create({ id: "u2", name: 42 });
    }).catch((error: unknown) => error);
    vi.restoreAllMocks();

    expect(failure).toBeInstanceOf(IdbTransactionCommittedEarlyError);
    expect((failure as IdbTransactionCommittedEarlyError).cause).toBeInstanceOf(IdbRecordValidationError);
    expect(await scanAll(client, "users")).toHaveLength(1);
    expect(await scanAll(client, "_idb_sync_outbox")).toHaveLength(1);
    expect(emitted).toEqual([1]);
  });

  it("records updates and deletes of existing rows", async () => {
    const { client } = await createTestSyncClient();
    await asAccessors(client.orm)["users"]!.create({ id: "u1", name: "Alice" });
    await asAccessors(client.orm)["users"]!.create({ id: "u2", name: "Bob" });

    await transactionOf(client)(["users"], async (tx) => {
      await tx["users"]!.where({ id: "u1" }).updateFirst({ name: "Alicia" });
      await tx["users"]!.delete("u2");
    });

    const operations = (await scanAll(client, "_idb_sync_outbox")).map((row) => row["operation"]);
    expect(operations.filter((operation) => operation === "update")).toHaveLength(1);
    expect(operations.filter((operation) => operation === "delete")).toHaveLength(1);
  });
});

describe("SyncIdbClient.rawClient.transaction()", () => {
  it("validates untracked ORM writes and rolls back earlier writes", async () => {
    const { client } = await createTestSyncClient();
    await expect(
      transactionOf(client.rawClient)(["users"], async (tx) => {
        await tx["users"]!.create({ id: "u1", name: "Alice" });
        await tx["users"]!.create({ id: "u2", name: 3 });
      })
    ).rejects.toThrow(IdbRecordValidationError);
    expect(await scanAll(client, "users")).toEqual([]);
    expect(await scanAll(client, "_idb_sync_outbox")).toEqual([]);
  });
  it("writes the models without recording outbox rows", async () => {
    const { client } = await createTestSyncClient();

    await transactionOf(client.rawClient)(["users"], async (tx) => {
      await tx["users"]!.create({ id: "u1", name: "Alice" });
    });

    expect(await scanAll(client, "users")).toHaveLength(1);
    expect(await scanAll(client, "_idb_sync_outbox")).toEqual([]);
  });
});

// A failed batch must not make subscribers display status that never committed.
describe("outbox status transactions", () => {
  it.each(["sync client", "raw client"] as const)(
    "publishes committed status changes after the %s callback throws",
    async (api) => {
      const { client } = await createTestSyncClient();
      try {
        await asAccessors(client.orm)["users"]!.createAll([
          { id: "u1", name: "Alice" },
          { id: "u2", name: "Bob" },
        ]);
        const [first, second] = await scanAll(client, "_idb_sync_outbox");
        const changes: Promise<number>[] = [];
        const writes = vi.fn();
        client.on("outboxchange", () => changes.push(client.outbox.pendingCount()));
        client.on("outboxwrite", writes);
        const finished = untilNextTransactionFinishes();
        const original = new Error("after status commit");
        const db = api === "raw client" ? client.rawClient : client;

        await expect(
          db.withTransaction(["_idb_sync_outbox", "_idb_sync_version_meta"], async (scope) => {
            await markSynced(scope, first!["id"] as string);
            await markFailed(scope, second!["id"] as string, "rejected", false);
            await finished();
            throw original;
          })
        ).rejects.toBe(original);

        expect(await client.outbox.pendingCount()).toBe(0);
        expect(await Promise.all(changes)).toEqual([0]);
        expect(writes).not.toHaveBeenCalled();
      } finally {
        vi.restoreAllMocks();
        await client.close();
      }
    }
  );

  it("publishes mark-synced and mark-failed changes after commit, and suppresses aborted or empty batches", async () => {
    const { client } = await createTestSyncClient();
    await asAccessors(client.orm)["users"]!.createAll([
      { id: "u1", name: "Alice" },
      { id: "u2", name: "Bob" },
    ]);
    const [first, second] = await scanAll(client, "_idb_sync_outbox");
    const pending: Promise<number>[] = [];
    const unsubscribe = client.on("outboxchange", () => pending.push(client.outbox.pendingCount()));
    const stores = ["_idb_sync_outbox", "_idb_sync_version_meta"];
    await client.withTransaction(stores, (scope) => markSynced(scope, "missing"));
    await expect(
      client.withTransaction(stores, async (scope) => {
        await markSynced(scope, first!["id"] as string);
        await markFailed(scope, second!["id"] as string, "rejected", false);
        throw new Error("abort batch");
      })
    ).rejects.toThrow("abort batch");
    expect(await client.outbox.pendingCount()).toBe(2);
    expect(pending).toEqual([]);

    await client.withTransaction(stores, async (scope) => {
      await markSynced(scope, first!["id"] as string);
      await markFailed(scope, second!["id"] as string, "rejected", false);
      expect(pending).toEqual([]);
    });
    expect(await Promise.all(pending)).toEqual([0]);
    unsubscribe();
    await asAccessors(client.orm)["users"]!.create({ id: "u3", name: "Carol" });
    expect(await client.outbox.hasPending()).toBe(true);
    expect(await Promise.all(pending)).toEqual([0]);
    await client.close();
  });
});
