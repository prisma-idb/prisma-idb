/**
 * `select()` and `include()` shape the rows a write returns, as they shape a read's rows. The relations come from
 * the write's own transaction: the state after a create or update, and the state before a delete.
 */
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AsyncIterableResult } from "@prisma/orm-framework/components/runtime";
import { defineContract } from "@prisma-idb/family-idb/contract-ts";
import idbFamilyPack from "@prisma-idb/family-idb/pack";
import idbTargetPack from "@prisma-idb/target-idb/pack";
import { createAutoMigratingIdbClient } from "../src/exports/client-auto";
import { all, idbOrm, type IdbContract } from "../src/exports/orm";
import { buildContractSpaceFixture } from "./_contract-space-fixture";

const contract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    User: {
      store: "users",
      key: "id",
      fields: { id: "String", slug: "String", mentorSlug: "String?" },
      indexes: { bySlug: { keyPath: "slug", unique: true } },
      relations: {
        posts: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["authorId"] } },
        mentor: {
          to: "User",
          cardinality: "N:1",
          on: { local: ["mentorSlug"], target: ["slug"] },
          onUpdate: "cascade",
        },
      },
    },
    Post: {
      store: "posts",
      key: "id",
      fields: { id: "String", title: "String", authorId: "String?" },
      relations: {
        author: { to: "User", cardinality: "N:1", on: { local: ["authorId"], target: ["id"] }, onDelete: "cascade" },
      },
    },
  },
}) as unknown as IdbContract;

type Row = Record<string, unknown>;
type Rows = { toArray(): Promise<Row[]> };
type Loose = {
  create(data: Row): Promise<Row>;
  createAll(data: Row[]): Rows;
  createAndCount(data: Row[]): Promise<number>;
  upsert(args: { where: Row; create: Row; update: Row }): Promise<Row>;
  delete(key: string): Promise<Row>;
  deleteAll(): Rows;
  deleteAndCount(): Promise<number>;
  updateFirst(patch: Row): Promise<Row | null>;
  updateAll(patch: Row): Rows;
  updateAndCount(patch: Row): Promise<number>;
  all(): Rows;
  limit(n: number): Loose;
  where(filter: unknown): Loose;
  select(...fields: string[]): Loose;
  include(relation: string, refine?: (related: Loose & { count(): unknown }) => unknown): Loose;
};
type Orm = Record<"users" | "posts", Loose>;
type Client = {
  orm: Orm;
  transaction<T>(roots: string[], fn: (tx: Orm) => PromiseLike<T>): Promise<T>;
  close(): Promise<void>;
};

let dbCounter = 0;
let client: Client;
let users: Loose;
let posts: Loose;

const ann = { id: "u1", slug: "ann", mentorSlug: null };
const post = (id: string) => ({ id, title: `Post ${id}`, authorId: "u1" });

beforeEach(async () => {
  client = (await createAutoMigratingIdbClient({
    contractSpace: buildContractSpaceFixture([contract]),
    dbName: `write-row-shape-${++dbCounter}`,
  })) as unknown as Client;
  ({ users, posts } = client.orm);
  await users.create(ann);
  await posts.createAll([post("p1"), post("p2")]).toArray();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await client.close();
});

const oneUser = () => users.where({ id: "u1" });

describe("include() on a write", () => {
  it("adds the relations to created and upserted rows, on both paths of each", async () => {
    // A row without a foreign key takes the path that needs no transaction.
    expect(await users.include("posts").create({ id: "u2", slug: "bob" })).toMatchObject({ id: "u2", posts: [] });
    expect(await posts.include("author").create(post("p3"))).toEqual({ ...post("p3"), author: ann });
    expect(await posts.include("author").create({ id: "p4", title: "t" })).toMatchObject({ id: "p4", author: null });
    expect(
      await users
        .include("posts")
        .createAll([{ id: "u3", slug: "cy" }])
        .toArray()
    ).toMatchObject([{ posts: [] }]);
    expect(
      await posts
        .include("author")
        .createAll([post("p5")])
        .toArray()
    ).toEqual([{ ...post("p5"), author: ann }]);

    const update = { where: { id: "p1" }, create: post("p1"), update: { title: "New" } };
    expect(await posts.include("author").upsert(update)).toEqual({ ...post("p1"), title: "New", author: ann });
    const insert = { where: { id: "p6" }, create: post("p6"), update: {} };
    expect(await posts.include("author").upsert(insert)).toEqual({ ...post("p6"), author: ann });
  });

  it("returns the rows a nested create inserted", async () => {
    const created = await users.include("posts").create({
      id: "u2",
      slug: "bob",
      posts: (related: { create(rows: Row[]): unknown }) => related.create([{ id: "p9", title: "Nested" }]),
    });

    expect(created).toMatchObject({ id: "u2", posts: [{ id: "p9", title: "Nested", authorId: "u2" }] });
  });

  it("adds the relations to updated rows, with a refinement and a count", async () => {
    const titled = oneUser().include("posts", (related) => related.where({ id: "p2" }));
    expect(await titled.updateFirst({ slug: "annie" })).toEqual({ ...ann, slug: "annie", posts: [post("p2")] });
    const counted = users.where(all()).include("posts", (related) => related.count());
    expect(await counted.updateAll({ mentorSlug: null }).toArray()).toEqual([{ ...ann, slug: "annie", posts: 2 }]);
    expect(await users.where({ id: "none" }).include("posts").updateFirst({ slug: "x" })).toBeNull();
    expect(await users.where(all()).limit(0).include("posts").updateFirst({ slug: "x" })).toBeNull();
  });

  it("returns an updated row as a cascade of the same update left it", async () => {
    await oneUser().updateFirst({ mentorSlug: "ann" });

    const updated = await oneUser().include("mentor").updateFirst({ slug: "annie" });

    const current = { id: "u1", slug: "annie", mentorSlug: "annie" };
    expect(updated).toEqual({ ...current, mentor: current });
  });

  it("returns deleted rows with the relations they had", async () => {
    expect(await posts.include("author").delete("p2")).toEqual({ ...post("p2"), author: ann });
    expect(await users.include("posts").delete("u1")).toEqual({ ...ann, posts: [post("p1")] });
    expect(await posts.all().toArray()).toEqual([]);
    await expect(users.include("posts").delete("u1")).rejects.toMatchObject({ code: "P2025" });

    await users.create(ann);
    await posts.create(post("p1"));
    expect(await users.where(all()).include("posts").deleteAll().toArray()).toEqual([{ ...ann, posts: [post("p1")] }]);
  });

  it("returns every row a delete removed when another operation of the transaction adds one meanwhile", async () => {
    await client.transaction(["users", "posts"], async (tx) => {
      const [deleted] = await Promise.all([
        tx.posts.where(all()).include("author").deleteAll().toArray(),
        tx.posts.create({ id: "p3", title: "Late" }),
      ]);
      const left = await tx.posts.all().toArray();
      expect([...deleted, ...left].map((row) => row["id"]).sort()).toEqual(["p1", "p2", "p3"]);
    });
  });

  it("undoes the write when a relation can't be read", async () => {
    for (const { prototype } of [IDBObjectStore, IDBIndex]) {
      for (const method of ["getAll", "openCursor"] as const) {
        vi.spyOn(prototype, method).mockImplementation(() => {
          throw new DOMException("read failed", "UnknownError");
        });
      }
    }

    await expect(users.include("posts").create({ id: "u2", slug: "bob" })).rejects.toThrow("read failed");

    vi.restoreAllMocks();
    expect(await users.all().toArray()).toEqual([ann]);
  });

  it("joins db.transaction(), which still rolls everything back", async () => {
    const run = client.transaction(["users", "posts"], async (tx) => {
      const created = await tx.posts.include("author").create(post("p3"));
      expect(created).toEqual({ ...post("p3"), author: ann });
      throw new Error("stop");
    });

    await expect(run).rejects.toThrow("stop");
    expect(await posts.where({ id: "p3" }).all().toArray()).toEqual([]);
  });
});

describe("select() on a write", () => {
  it("keeps the selected fields and the included relations", async () => {
    expect(await posts.select("id").create(post("p3"))).toEqual({ id: "p3" });
    expect(
      await posts
        .select("id")
        .createAll([post("p4")])
        .toArray()
    ).toEqual([{ id: "p4" }]);
    expect(await posts.where({ id: "p1" }).select("title").updateFirst({ title: "New" })).toEqual({ title: "New" });
    expect(await posts.where({ id: "p1" }).select("title").updateAll({ title: "Two" }).toArray()).toEqual([
      { title: "Two" },
    ]);
    const upsert = { where: { id: "p1" }, create: post("p1"), update: { title: "Three" } };
    expect(await posts.select("title").upsert(upsert)).toEqual({ title: "Three" });
    expect(await posts.select("id").include("author").delete("p1")).toEqual({ id: "p1", author: ann });
    expect(await posts.where({ id: "p2" }).select("id").deleteAll().toArray()).toEqual([{ id: "p2" }]);
  });

  it("does not load relations for the counting writes", async () => {
    const opened = vi.spyOn(IDBDatabase.prototype, "transaction");
    const shaped = posts.where(all()).select("id").include("author");

    expect(await shaped.createAndCount([{ id: "p3", title: "t" }])).toBe(1);
    expect(await shaped.updateAndCount({ title: "x" })).toBe(3);
    expect(await shaped.deleteAndCount()).toBe(3);

    const stores = opened.mock.calls.map(([names]) => [names].flat());
    expect(stores.length).toBeGreaterThanOrEqual(3);
    expect(stores.flat()).not.toContain("users");
  });
});

describe("a write without include()", () => {
  it("streams the rows of createAll()", async () => {
    const seen: string[] = [];
    const executor = {
      query: () =>
        new AsyncIterableResult(
          (async function* () {
            for (const id of ["u2", "u3"]) {
              seen.push(id);
              yield { id, slug: id };
            }
          })()
        ),
    };
    const orm = idbOrm({ contract, executor: executor as never }) as unknown as Orm;

    for await (const row of orm.users.select("id").createAll([
      { id: "u2", slug: "u2" },
      { id: "u3", slug: "u3" },
    ]) as unknown as AsyncIterable<Row>) {
      expect(row).toEqual({ id: "u2" });
      break;
    }

    expect(seen).toEqual(["u2"]);
  });
});
