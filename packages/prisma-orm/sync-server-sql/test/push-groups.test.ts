import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqlSyncAdapter } from "../src/core/create-adapter";
import { ormRootFor } from "../src/core/orm-root";
import { seed, testContract, testDb, testSyncServer } from "./helpers";

const adapter = createSqlSyncAdapter({ contract: testContract, syncServer: testSyncServer, contractCheck: "off" });

const event = (
  id: string,
  entityType: string,
  operation: "create" | "update" | "delete",
  payload: unknown,
  groupId: string | null = "g"
) => ({ id, entityType, operation, payload, groupId });

const remove = (id: string, entityType: string, key: string) => event(id, entityType, "delete", { key });

const push = async (events: ReturnType<typeof event>[]) =>
  adapter.applyPush(await testDb(), { scopeKey: "u1", events });

async function ids(model: "User" | "Board" | "Todo" | "Changelog"): Promise<unknown[]> {
  const rows: readonly { id: unknown }[] = await (await testDb()).orm.public[model].all().toArray();
  return rows.map((row) => row.id).sort();
}

describe("events one local transaction queued", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps cascaded rows when the server rejects the parent's delete, and returns every row to restore", async () => {
    // PrivateNote is server-only and its foreign key declares no action, so Postgres refuses the user's delete.
    await seed(await testDb(), {
      User: [{ id: "u1", name: "Ann" }],
      Board: [{ id: "b1", ownerId: "u1" }],
      Todo: [{ id: "t1", boardId: "b1" }],
      PrivateNote: [{ id: "n1", title: "kept", secret: "s", ownerId: "u1" }],
    });

    const outcome = await push([remove("e1", "Todo", "t1"), remove("e2", "Board", "b1"), remove("e3", "User", "u1")]);

    expect(outcome).toMatchObject({
      ok: true,
      results: [
        { id: "e1", success: false, retryable: false, error: "GROUP_REJECTED", record: { id: "t1", boardId: "b1" } },
        { id: "e2", success: false, retryable: false, error: "GROUP_REJECTED", record: { id: "b1", ownerId: "u1" } },
        { id: "e3", success: false, retryable: false, error: "Failed to apply event e3", record: { id: "u1" } },
      ],
    });
    expect([await ids("User"), await ids("Board"), await ids("Todo")]).toEqual([["u1"], ["b1"], ["t1"]]);
    expect(await ids("Changelog")).toEqual([]);
  });

  it("keeps a foreign key that a SetNull action cleared when the parent's delete is rejected", async () => {
    // AlternateParent still references the meal, so Postgres refuses the meal's delete.
    await seed(await testDb(), {
      User: [{ id: "u1", name: "Ann" }],
      Meal: [{ id: "m1", userId: "u1" }],
      FoodEntry: [{ id: "f1", userId: "u1", mealId: "m1" }],
      AlternateParent: [{ id: "a1", userId: "u1", mealId: "m1" }],
    });

    const outcome = await push([
      event("e1", "FoodEntry", "update", { key: "f1", patch: { mealId: null } }),
      remove("e2", "Meal", "m1"),
    ]);

    expect(outcome).toMatchObject({
      results: [
        { id: "e1", success: false, record: { id: "f1", mealId: "m1" } },
        { id: "e2", success: false },
      ],
    });
    expect(await ormRootFor(await testDb(), "FoodEntry").first({ id: "f1" })).toMatchObject({ mealId: "m1" });
  });

  it("applies the group once, and logs each event, when the push is retried", async () => {
    await seed(await testDb(), { User: [{ id: "u1", name: "Ann" }], Board: [{ id: "b1", ownerId: "u1" }] });
    const events = [
      event("e1", "Todo", "create", { id: "t1", boardId: "b1", dueAt: null }),
      event("e2", "Todo", "create", { id: "t2", boardId: "b1", dueAt: null }),
    ];
    const applied = {
      ok: true,
      results: [
        { id: "e1", success: true },
        { id: "e2", success: true },
      ],
    };

    expect(await Promise.all([push(events), push(events)])).toEqual([applied, applied]);
    expect(await push(events)).toEqual(applied);

    expect(await ids("Todo")).toEqual(["t1", "t2"]);
    expect(await ids("Changelog")).toHaveLength(2);
  });

  it.each([
    ["is already deleted", []],
    ["belongs to another user", [{ id: "x", ownerId: "u2" }]],
  ])("skips a row that %s, with one answer for both, and applies the rest", async (_name, others) => {
    await seed(await testDb(), {
      User: [
        { id: "u1", name: "Ann" },
        { id: "u2", name: "Bob" },
      ],
      Board: [{ id: "b1", ownerId: "u1" }, ...others],
    });

    const outcome = await push([
      remove("e1", "Board", "x"),
      event("e2", "Board", "update", { key: "x", patch: { ownerId: "u1" } }),
      remove("e3", "Board", "b1"),
    ]);

    const skipped = { success: false, error: "SCOPE_VIOLATION", retryable: false, record: null };
    expect(outcome).toEqual({
      ok: true,
      results: [
        { ...skipped, id: "e1" },
        { ...skipped, id: "e2" },
        { id: "e3", success: true },
      ],
    });
    expect(await ids("Board")).toEqual(others.map((board) => board.id));
    // The logged entries make the client drop its copy of the row, and still show it nothing.
    const page = await adapter.pull(await testDb(), { scopeKey: "u1" });
    expect(page).toMatchObject({ ok: true, logs: [{ record: null }, { record: null }, { record: null }] });
  });

  it("does not run a skipped delete again when the push is retried after the row was recreated", async () => {
    await seed(await testDb(), { User: [{ id: "u1", name: "Ann" }], Board: [{ id: "b1", ownerId: "u1" }] });
    const events = [
      remove("e1", "Todo", "t1"),
      event("e2", "Todo", "create", { id: "t1", boardId: "b1", dueAt: null }),
    ];

    await push(events);
    await push(events);

    expect(await ids("Todo")).toEqual(["t1"]);
  });

  it("does not run a delete that a server without groups refused before it applied the recreate", async () => {
    await seed(await testDb(), { User: [{ id: "u1", name: "Ann" }], Board: [{ id: "b1", ownerId: "u1" }] });
    const events = (groupId: string | null) => [
      event("e1", "Todo", "delete", { key: "t1" }, groupId),
      event("e2", "Todo", "create", { id: "t1", boardId: "b1", dueAt: null }, groupId),
    ];

    // Without group ids, the server handles each event on its own, as an older version does.
    await push(events(null));
    const retried = await push(events("g"));

    expect(retried).toMatchObject({
      results: [
        { id: "e1", success: false, retryable: false, record: { id: "t1" } },
        { id: "e2", success: true },
      ],
    });
    expect(await ids("Todo")).toEqual(["t1"]);
  });

  it("treats an empty group id as a group", async () => {
    await seed(await testDb(), { User: [{ id: "u1", name: "Ann" }] });

    await push([
      event("e1", "Board", "create", { id: "b1", ownerId: "u1" }, ""),
      event("e2", "Board", "create", { id: "b2", ownerId: "other" }, ""),
    ]);

    expect(await ids("Board")).toEqual([]);
  });

  it("applies an event once when a server without groups handles the same push at the same time", async () => {
    await seed(await testDb(), { User: [{ id: "u1", name: "Ann" }] });
    const create = (id: string, groupId: string | null) =>
      event(id, "Board", "create", { id: `b-${id}`, ownerId: "u1" }, groupId);

    const outcomes = await Promise.all([
      push([create("e1", null), create("e2", null)]),
      push([create("e1", "g"), create("e2", "g")]),
    ]);

    const applied = {
      ok: true,
      results: [
        { id: "e1", success: true },
        { id: "e2", success: true },
      ],
    };
    expect(outcomes).toEqual([applied, applied]);
    expect(await ids("Changelog")).toHaveLength(2);
  });

  it.each([
    ["an event that can't be decoded", event("bad", "Board", "create", null), "RECORD_VALIDATION_FAILURE"],
    ["a write outside the scope", event("bad", "Board", "create", { id: "b2", ownerId: "u2" }), "SCOPE_VIOLATION"],
  ])("rejects the whole group for %s, and still applies the events around it", async (_name, bad, error) => {
    await seed(await testDb(), {
      User: [
        { id: "u1", name: "Ann" },
        { id: "u2", name: "Bob" },
      ],
    });

    const outcome = await push([
      event("before", "Board", "create", { id: "b0", ownerId: "u1" }, null),
      event("e1", "Board", "create", { id: "b1", ownerId: "u1" }),
      bad,
      event("after", "Board", "create", { id: "b3", ownerId: "u1" }, null),
    ]);

    expect(outcome).toMatchObject({
      results: [
        { id: "before", success: true },
        { id: "e1", success: false, retryable: false, error: "GROUP_REJECTED", record: null },
        { id: "bad", success: false, retryable: false, error },
        { id: "after", success: true },
      ],
    });
    expect(await ids("Board")).toEqual(["b0", "b3"]);
  });

  it("stops the batch and keeps the group retryable when a write fails for a passing reason", async () => {
    const db = await testDb();
    await seed(db, { User: [{ id: "u1", name: "Ann" }] });
    const failing = new Proxy(db, {
      get: (target, name) =>
        name === "transaction"
          ? () => Promise.reject(Object.assign(new Error("connection lost"), { code: "08006" }))
          : Reflect.get(target, name),
    });

    const outcome = await adapter.applyPush(failing, {
      scopeKey: "u1",
      events: [
        event("e1", "Board", "create", { id: "b1", ownerId: "u1" }),
        event("e2", "Board", "create", { id: "b2", ownerId: "u1" }),
        event("after", "Board", "create", { id: "b3", ownerId: "u1" }, null),
      ],
    });

    expect(outcome).toEqual({
      ok: true,
      results: [
        { id: "e1", success: false, error: "Failed to apply event e1", retryable: true },
        { id: "e2", success: false, error: "GROUP_REJECTED", retryable: true },
      ],
    });
  });
});
