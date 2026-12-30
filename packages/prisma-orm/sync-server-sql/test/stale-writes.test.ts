import pg from "pg";
import { domainModelsAtDefaultNamespace } from "@prisma/orm-framework/contract/types";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { afterEach, describe, expect, it } from "vitest";
import { defineContract } from "@prisma-idb/family-idb/contract-ts";
import idbFamilyPack from "@prisma-idb/family-idb/pack";
import idbTargetPack from "@prisma-idb/target-idb/pack";
import { createSyncIdbClient } from "@prisma-idb/sync-extension-idb/client";
import { createSqlSyncAdapter } from "../src/exports/index";
import type { SqlPushResult, SqlPushWireEvent } from "../src/exports/index";
import { ormRootFor } from "../src/core/orm-root";
import { canonicalKey } from "../src/core/row-version";
import { seed, testContract, testDb, testSyncServer } from "./helpers";

const adapter = createSqlSyncAdapter({ contract: testContract, syncServer: testSyncServer, contractCheck: "off" });

async function push(
  deviceId: string | undefined,
  events: readonly SqlPushWireEvent[],
  scopeKey = "u1"
): Promise<readonly SqlPushResult[]> {
  const outcome = await adapter.applyPush(await testDb(), { scopeKey, deviceId, events });
  if (!outcome.ok) throw new Error(outcome.reason);
  return outcome.results;
}

async function changelogIds(): Promise<string[]> {
  const page = await adapter.pull(await testDb(), { scopeKey: "u1" });
  if (!page.ok) throw new Error(page.reason);
  return page.logs.map((log) => log.changelogId);
}

const create = (id: string, key: string, baseVersion?: string | null): SqlPushWireEvent => ({
  id,
  entityType: "Board",
  operation: "create",
  payload: { id: key, ownerId: "u1" },
  baseVersion,
});
const remove = (id: string, key: string, baseVersion?: string | null): SqlPushWireEvent => ({
  id,
  entityType: "Board",
  operation: "delete",
  payload: { key },
  baseVersion,
});
const rename = (id: string, name: string, baseVersion?: string | null): SqlPushWireEvent => ({
  id,
  entityType: "User",
  operation: "update",
  payload: { key: "u1", patch: { name } },
  baseVersion,
});
const serverName = async () => (await ormRootFor(await testDb(), "User").first({ id: "u1" }))?.["name"];

describe("two devices of one user", () => {
  interface Users {
    findUnique(key: string): Promise<{ name: string } | null>;
    where(filter: { id: string }): { updateFirst(patch: { name: string }): Promise<unknown> };
    delete(key: string): Promise<void>;
    create(row: { id: string; name: string }): Promise<unknown>;
  }
  const open: { close(): Promise<void> }[] = [];
  afterEach(async () => {
    for (const client of open.splice(0)) await client.close();
  });

  /** A browser with its own database. `sync` runs one cycle and returns what the server answered to its pushes. */
  async function device({ pullLimit = 50 } = {}) {
    const factory = new IDBFactory();
    await new Promise<void>((resolve, reject) => {
      const request = factory.open("app", 1);
      request.onupgradeneeded = () => {
        for (const store of ["users", "_idb_sync_outbox", "_idb_sync_meta", "_idb_sync_version_meta"]) {
          request.result.createObjectStore(store, { keyPath: "id" });
        }
      };
      request.onsuccess = () => {
        request.result.close();
        resolve();
      };
      request.onerror = () => reject(request.error);
    });
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: { User: { store: "users", key: "id", fields: { id: "String", name: "String" } } },
    });
    const client = createSyncIdbClient({
      contract,
      dbName: "app",
      factory,
      keyRange: IDBKeyRange,
      verifyMarker: false,
    });
    let answers: SqlPushResult[] = [];
    let loseResponse = false;
    let pullOffline = false;
    let afterFirstPage: (() => Promise<void>) | undefined;
    let edit: Promise<void> | undefined;
    const worker = client.createSyncWorker({
      backoffBaseMs: 0,
      pushHandler: async (events, _signal, { deviceId }) => {
        const results = await push(deviceId, JSON.parse(JSON.stringify(events)) as SqlPushWireEvent[]);
        if (loseResponse) throw new Error("response lost");
        answers.push(...results);
        return [...results];
      },
      pullHandler: async (lastChangelogId) => {
        if (pullOffline) return { logs: [], hasMore: false };
        await edit;
        const page = await adapter.pull(await testDb(), { scopeKey: "u1", lastChangelogId, limit: pullLimit });
        if (!page.ok) throw new Error(page.reason);
        return { logs: page.logs as never, hasMore: page.hasMore };
      },
    });
    worker.on("pullcompleted", () => {
      edit = afterFirstPage?.();
      afterFirstPage = undefined;
    });
    open.push({
      close: async () => {
        await worker.stop();
        await client.close();
      },
    });
    const users = (client.orm as unknown as { users: Users }).users;
    return {
      name: async () => (await users.findUnique("u1"))?.name,
      rename: (name: string) => users.where({ id: "u1" }).updateFirst({ name }),
      recreate: async (name: string) => {
        await users.delete("u1");
        await users.create({ id: "u1", name });
      },
      sync: async (
        options: { loseResponse?: boolean; pullOffline?: boolean; afterFirstPage?: () => Promise<void> } = {}
      ) => {
        answers = [];
        loseResponse = options.loseResponse ?? false;
        pullOffline = options.pullOffline ?? false;
        afterFirstPage = options.afterFirstPage;
        await worker.forceSync({ overrideBackoff: true });
        return answers;
      },
    };
  }

  /** Two devices that both hold the user's row as the server has it. */
  async function twoDevices() {
    await push("seed", [
      { id: "seed", entityType: "User", operation: "create", payload: { id: "u1", name: "Ann" }, baseVersion: null },
    ]);
    const [phone, laptop] = [await device(), await device()];
    await phone.sync();
    await laptop.sync();
    expect([await phone.name(), await laptop.name()]).toEqual(["Ann", "Ann"]);
    return { phone, laptop };
  }

  it("drops an old offline edit when the other device changed the row, and accepts the next edit at once", async () => {
    const { phone, laptop } = await twoDevices();
    await phone.rename("Old offline edit");
    await laptop.rename("Newer edit");
    expect(await laptop.sync()).toEqual([{ id: expect.any(String), success: true }]);

    // The pull stays offline, so only the push answer can tell the phone what the server has.
    const [answer] = await phone.sync({ pullOffline: true });
    expect(answer).toMatchObject({ success: false, error: "STALE_WRITE", retryable: false, record: { id: "u1" } });
    expect([await phone.name(), await serverName()]).toEqual(["Newer edit", "Newer edit"]);

    await phone.rename("Edit of the newer row");
    expect(await phone.sync({ pullOffline: true })).toEqual([{ id: expect.any(String), success: true }]);
    expect(await serverName()).toBe("Edit of the newer row");
  });

  it("accepts every offline edit one device made to a row, in order", async () => {
    const { phone } = await twoDevices();
    await phone.rename("First");
    await phone.rename("Second");

    expect(await phone.sync()).toMatchObject([{ success: true }, { success: true }]);
    await phone.rename("Third");
    expect(await phone.sync()).toMatchObject([{ success: true }]);
    expect(await serverName()).toBe("Third");
  });

  it("accepts an edit made between two pull pages, because the first page already held the current row", async () => {
    const { laptop } = await twoDevices();
    await laptop.rename("Laptop");
    await laptop.sync();
    const tablet = await device({ pullLimit: 1 });
    const inCycle = await tablet.sync({
      afterFirstPage: async () => {
        expect(await tablet.name()).toBe("Laptop");
        await tablet.rename("Tablet");
      },
    });

    // The edit is pushed between the pages if it was saved in time, and in the next cycle otherwise.
    const answers = [...inCycle, ...(await tablet.sync())];
    expect(answers).toEqual([{ id: expect.any(String), success: true }]);
    expect([await tablet.name(), await serverName()]).toEqual(["Tablet", "Tablet"]);
  });

  it("shows a row that the other device deleted and created again", async () => {
    const { phone, laptop } = await twoDevices();
    await laptop.recreate("Again");
    expect(await laptop.sync()).toMatchObject([{ success: true }, { success: true }]);

    await phone.sync();
    expect(await phone.name()).toBe("Again");
    await phone.rename("Edit of the new row");
    expect(await phone.sync()).toMatchObject([{ success: true }]);

    // The user can create the row again after the delete's page, without having seen the other device's new row.
    const page = await adapter.pull(await testDb(), { scopeKey: "u1" });
    expect(page.ok && page.logs.map((log) => [log.operation, "version" in log])).toEqual([
      ["create", true],
      ["delete", false],
      ["create", true],
      ["update", false],
    ]);
  });

  it("answers an edit whose first response was lost with success, and still protects the other device's later edit", async () => {
    const { phone, laptop } = await twoDevices();
    await phone.rename("Phone");
    await expect(phone.sync({ loseResponse: true })).rejects.toThrow("response lost");
    await laptop.sync();
    await laptop.rename("Laptop");
    await laptop.sync();

    expect(await phone.sync({ pullOffline: true })).toEqual([{ id: expect.any(String), success: true }]);
    await phone.rename("Made without seeing the laptop's edit");
    expect(await phone.sync()).toMatchObject([{ success: false, error: "STALE_WRITE" }]);
    expect([await phone.name(), await serverName()]).toEqual(["Laptop", "Laptop"]);
  });
});

describe("the version check", () => {
  it("rejects a second, late copy of a rejected edit after the device edited the row again", async () => {
    await push("phone", [
      { id: "e0", entityType: "User", operation: "create", payload: { id: "u1", name: "Ann" }, baseVersion: null },
    ]);
    const [seen] = await changelogIds();
    await push("laptop", [rename("e1", "Laptop", seen)]);
    const old = rename("e2", "Old edit", seen);
    const [answer] = await push("phone", [old]);
    expect(answer).toMatchObject({ error: "STALE_WRITE" });
    // All three were made offline on the laptop's row, so they carry its version.
    const edits = ["First", "Second", "Third"].map((name) => rename(name, name, answer!.version));
    expect((await push("phone", edits)).map((result) => result.success)).toEqual([true, true, true]);

    expect(await push("phone", [old])).toMatchObject([{ success: false, error: "STALE_WRITE" }]);
    expect(await serverName()).toBe("Third");
  });

  it.each([
    ["pg/timestamptz-date@1", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00.000Z"],
    ["pg/uuid@1", "A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11", "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11"],
  ])("knows a row under every spelling of its %s key", (codecId, first, second) => {
    const contract = structuredClone(testContract) as typeof testContract;
    const field = domainModelsAtDefaultNamespace(contract.domain)["User"]!.fields["id"]!;
    Object.assign(field, { type: { kind: "scalar", codecId } });
    const key = (text: string) => canonicalKey(contract, () => "id", "User", text);

    expect(key(first)).toBe(key(second));
  });

  it("keeps a row deleted when an old create arrives again, and says so to the client", async () => {
    await seed(await testDb(), { User: [{ id: "u1", name: "Ann" }] });
    await push("phone", [create("e1", "b1", null)]);
    const [created] = await changelogIds();
    await push("laptop", [remove("e2", "b1", created)]);
    // As after changelog retention: the entry that marks the event as applied is gone.
    await (await testDb()).orm.public.Changelog.where({ outboxEventId: "e1" }).deleteFirst();

    const [, deleted] = [created, ...(await changelogIds())];
    expect(await push("phone", [create("e1", "b1", null)])).toEqual([
      { id: "e1", success: false, error: "STALE_WRITE", retryable: false, record: null, version: deleted },
    ]);
    // A client that saw the delete can create the row again.
    expect(await push("phone", [create("e3", "b1", deleted)])).toEqual([{ id: "e3", success: true }]);
  });

  it("rejects an old create that waited for another device's delete to commit", async () => {
    await seed(await testDb(), { User: [{ id: "u1", name: "Ann" }] });
    await push("phone", [create("e1", "b1", null)]);
    const [created] = await changelogIds();
    await (await testDb()).orm.public.Changelog.where({ outboxEventId: "e1" }).deleteFirst();

    // Stands in for the other device's push: it has deleted the row and written its version, but not committed.
    const other = new pg.Client({ connectionString: process.env["DATABASE_URL"] });
    await other.connect();
    try {
      await other.query("BEGIN");
      await other.query('DELETE FROM "Board" WHERE id = $1', ["b1"]);
      await other.query(`UPDATE "SyncRowVersion" SET version = $1, "deviceId" = 'laptop' WHERE "keyPath" = 'b1'`, [
        `f${created!.slice(1)}`,
      ]);
      const retried = push("phone", [create("e1", "b1", null)]);
      await expect
        .poll(async () => {
          await other.query("SELECT pg_stat_clear_snapshot()");
          const waiting = await other.query(
            "SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))"
          );
          return waiting.rowCount;
        })
        .toBe(1);
      await other.query("COMMIT");
      expect(await retried).toMatchObject([{ success: false, error: "STALE_WRITE", record: null }]);
    } finally {
      await other.end();
    }
    expect(await ormRootFor(await testDb(), "Board").first({ id: "b1" })).toBeNull();
  });

  it("gives a root row that never existed no version, so another device can still create it", async () => {
    expect(await push("phone", [rename("e1", "Nobody", null)])).toEqual([{ id: "e1", success: true }]);
    const user = { ...rename("e2", "Ann", null), operation: "create" as const, payload: { id: "u1", name: "Ann" } };
    expect(await push("laptop", [user])).toEqual([{ id: "e2", success: true }]);
  });

  it("applies an event without a base version, or from a request without a device id", async () => {
    await seed(await testDb(), { User: [{ id: "u1", name: "Ann" }] });
    await push("laptop", [rename("e1", "Laptop")]);

    expect(await push("phone", [rename("e2", "No base")])).toEqual([{ id: "e2", success: true }]);
    expect(await push(undefined, [rename("e3", "No device", null)])).toEqual([{ id: "e3", success: true }]);
    // The write of an unnamed device still counts as another device's.
    expect(await push("phone", [rename("e4", "Late", null)])).toMatchObject([{ error: "STALE_WRITE" }]);
    expect(await push(undefined, [rename("e5", "Still no device", null)])).toEqual([{ id: "e5", success: true }]);
  });

  it("rejects the whole group for one stale row, and restores each row with its version", async () => {
    await seed(await testDb(), { User: [{ id: "u1", name: "Ann" }] });
    await push("phone", [create("e1", "b1", null), rename("e2", "Ann", null)]);
    const [board, user] = await changelogIds();
    await push("laptop", [rename("e3", "Laptop", user)]);
    const renamed = (await changelogIds()).at(-1);

    const group = [remove("e4", "b1", board), rename("e5", "Phone", user)].map((event) => ({ ...event, groupId: "g" }));
    expect(await push("phone", group)).toEqual([
      {
        id: "e4",
        success: false,
        error: "GROUP_REJECTED",
        retryable: false,
        record: { id: "b1", ownerId: "u1" },
        version: board,
      },
      {
        id: "e5",
        success: false,
        error: "STALE_WRITE",
        retryable: false,
        record: { id: "u1", name: "Laptop" },
        version: renamed,
      },
    ]);
  });

  it("skips a row another device deleted, without rejecting the group or changing its version", async () => {
    await seed(await testDb(), { User: [{ id: "u1", name: "Ann" }] });
    await push("phone", [create("e1", "b1", null), create("e2", "b2", null)]);
    const [first, second] = await changelogIds();
    await push("laptop", [remove("e3", "b1", first)]);
    const deleted = (await changelogIds()).at(-1);

    const group = [remove("e4", "b1", first), remove("e5", "b2", second)].map((event) => ({ ...event, groupId: "g" }));
    expect(await push("phone", group)).toEqual([
      { id: "e4", success: false, error: "SCOPE_VIOLATION", retryable: false, record: null, version: deleted },
      { id: "e5", success: true },
    ]);
    // The skipped delete was logged, so a client can hold a newer version than the row has.
    const skipped = (await changelogIds()).at(-2);
    expect(await push("tablet", [create("e6", "b1", skipped)])).toEqual([{ id: "e6", success: true }]);
  });

  it("doesn't let one user's versions affect or reach another", async () => {
    await seed(await testDb(), {
      User: [
        { id: "u1", name: "Ann" },
        { id: "u2", name: "Bob" },
      ],
    });
    await push("phone", [create("e1", "b1", null), remove("e2", "b1", null)]);

    const bobs = { ...create("e3", "b1", null), payload: { id: "b1", ownerId: "u2" } };
    expect(await push("tablet", [bobs], "u2")).toEqual([{ id: "e3", success: true }]);
    expect(await push("tablet", [{ ...remove("e4", "b1", null) }], "u1")).toMatchObject([
      { error: "SCOPE_VIOLATION", record: null },
    ]);
  });
});
