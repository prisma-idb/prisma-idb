/**
 * Referential actions on a foreign key whose parent declares no inverse
 * relation. The parent's children come from the child's `N:1` relation alone,
 * so every action, every delete and update path, and the store list of an
 * explicit transaction must find them without a parent-side declaration.
 */
import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildSymbolTable } from "@prisma/orm-framework/psl-parser";
import { parse } from "@prisma/orm-framework/psl-parser/syntax";
import { interpretPslDocumentToIdbContract } from "@prisma-idb/family-idb/contract-psl";
import { defineContract } from "@prisma-idb/family-idb/contract-ts";
import idbFamilyPack from "@prisma-idb/family-idb/pack";
import idbTargetPack from "@prisma-idb/target-idb/pack";
import type { IdbReferentialAction } from "@prisma-idb/target-idb/pack";
import type { IdbTransactionScope } from "@prisma-idb/driver-idb/runtime";
import type { IdbFilterExpr } from "@prisma-idb/adapter-idb/runtime";
import { createAutoMigratingIdbClient } from "../src/exports/client-auto";
import { all } from "../src/exports/orm";
import type { IdbAllRowsFilter, IdbContract } from "../src/exports/orm";
import { buildContractSpaceFixture } from "./_contract-space-fixture";

type Row = Record<string, unknown>;
type Accessor = {
  create(data: Row): Promise<Row>;
  createAll(data: Row[]): { toArray(): Promise<Row[]> };
  delete(key: unknown): Promise<Row>;
  deleteAll(): { toArray(): Promise<Row[]> };
  where(
    filter: Row | IdbAllRowsFilter | ((model: { id: { in(values: string[]): IdbFilterExpr } }) => IdbFilterExpr)
  ): Accessor;
  updateFirst(patch: Row): Promise<Row | null>;
  updateAll(patch: Row): { toArray(): Promise<Row[]> };
  upsert(args: { where: Row; create: Row; update: Row }): Promise<Row>;
  all(): { toArray(): Promise<Row[]> };
};
type Client = {
  orm: Record<string, Accessor>;
  transaction<T>(rootKeys: string[], fn: (tx: Record<string, Accessor>) => Promise<T>): Promise<T>;
  withTransaction<T>(stores: string[], fn: (scope: IdbTransactionScope) => Promise<T>): Promise<T>;
  close(): Promise<void>;
};

let dbCounter = 0;
let client: Client | undefined;

async function open(contract: unknown): Promise<Client> {
  client = (await createAutoMigratingIdbClient({
    contractSpace: buildContractSpaceFixture([contract as IdbContract]),
    dbName: `one-sided-referential-actions-${++dbCounter}`,
  })) as unknown as Client;
  return client;
}

afterEach(async () => {
  await client?.close();
  client = undefined;
});

const rows = (model: string) => client!.orm[model]!.all().toArray();

/** `Post.author` references the unique `User.email`; `User` declares no `posts` relation. */
function oneSided(
  author: { onDelete?: IdbReferentialAction; onUpdate?: IdbReferentialAction },
  authorEmail: "String" | "String?" = "String",
  fieldDefaults?: Record<string, string>
) {
  return defineContract({
    family: idbFamilyPack,
    target: idbTargetPack,
    models: {
      User: {
        store: "users",
        key: "id",
        fields: { id: "String", email: "String" },
        indexes: { byEmail: { keyPath: "email", unique: true } },
      },
      Post: {
        store: "posts",
        key: "id",
        fields: { id: "String", authorEmail: authorEmail },
        ...(fieldDefaults ? { fieldDefaults } : {}),
        relations: {
          author: { to: "User", cardinality: "N:1", on: { local: ["authorEmail"], target: ["email"] }, ...author },
        },
      },
    },
  });
}

async function seed(contract: unknown, users: Row[] = [{ id: "u1", email: "a@e.com" }]) {
  const db = await open(contract);
  await db.orm["users"]!.createAll(users).toArray();
  await db.orm["posts"]!.createAll([
    { id: "p1", authorEmail: "a@e.com" },
    { id: "p2", authorEmail: "a@e.com" },
  ]).toArray();
  return db;
}

it("uses each owning relation's action when reciprocal foreign keys share a join", async () => {
  const db = await open(
    defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        A: {
          store: "as",
          key: "code",
          fields: { code: "String" },
          relations: {
            b: { to: "B", cardinality: "N:1", on: { local: ["code"], target: ["code"] }, onDelete: "cascade" },
          },
        },
        B: {
          store: "bs",
          key: "code",
          fields: { code: "String" },
          relations: {
            a: { to: "A", cardinality: "N:1", on: { local: ["code"], target: ["code"] } },
          },
        },
      },
    })
  );
  const row = { code: "same" };
  await db.withTransaction(["as", "bs"], async (scope) => {
    await scope.execute({ kind: "put", storeName: "as", record: row } as never);
    await scope.execute({ kind: "put", storeName: "bs", record: row } as never);
  });
  await expect(db.orm["as"]!.delete(row.code)).rejects.toThrow(/child records exist on relation 'B.a'/);
  expect(await rows("as")).toEqual([row]);
  expect(await rows("bs")).toEqual([row]);
});

it("gives every parent alias of a join the foreign key's action", async () => {
  const db = await open(
    defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: {
          store: "users",
          key: "id",
          fields: { id: "String" },
          relations: {
            posts: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["authorId"] } },
            articles: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["authorId"] } },
          },
        },
        Post: {
          store: "posts",
          key: "id",
          fields: { id: "String", authorId: "String" },
          relations: {
            author: {
              to: "User",
              cardinality: "N:1",
              on: { local: ["authorId"], target: ["id"] },
              onDelete: "cascade",
            },
          },
        },
      },
    })
  );
  await db.orm["users"]!.create({ id: "u1" });
  await db.orm["posts"]!.create({ id: "p1", authorId: "u1" });
  await db.orm["users"]!.delete("u1");
  expect(await rows("users")).toEqual([]);
  expect(await rows("posts")).toEqual([]);
});

/** A child with two foreign keys over the same parent fields, declared in either order. */
function twoForeignKeys(second: IdbReferentialAction | undefined, secondFirst: boolean) {
  const cascading = {
    to: "Parent",
    cardinality: "N:1",
    on: { local: ["parentCode", "parentGroup"], target: ["code", "group"] },
    onDelete: "cascade",
    onUpdate: "cascade",
  } as const;
  const other = {
    to: "Parent",
    cardinality: "N:1",
    on: { local: ["parentGroup", "parentCode"], target: ["group", "code"] },
    ...(second === undefined ? {} : { onDelete: second, onUpdate: second }),
  } as const;
  return defineContract({
    family: idbFamilyPack,
    target: idbTargetPack,
    models: {
      Parent: {
        store: "parents",
        key: "id",
        fields: { id: "String", group: "String", code: "String" },
        indexes: { byGroupCode: { keyPath: ["group", "code"], unique: true } },
      },
      Child: {
        store: "children",
        key: "id",
        fields: { id: "String", parentGroup: "String", parentCode: "String" },
        relations: secondFirst ? { other, cascading } : { cascading, other },
      },
    },
  });
}

describe("foreign keys run in declaration order, as Postgres runs constraints in creation order", () => {
  const parent = { id: "p", group: "g", code: "old" };
  const child = { id: "c", parentGroup: "g", parentCode: "old" };

  it.each([
    { action: "restrict", first: true },
    { action: "noAction", first: true },
    { action: undefined, first: true },
  ] as const)("$action declared before a cascade on the same fields blocks the change", async ({ action, first }) => {
    const db = await open(twoForeignKeys(action, first));
    await db.orm["parents"]!.create(parent);
    await db.orm["children"]!.create(child);

    await expect(db.orm["parents"]!.where({ id: "p" }).updateFirst({ code: "new" })).rejects.toThrow(
      /still reference the old values/
    );
    await expect(db.orm["parents"]!.delete("p")).rejects.toThrow(/child records exist/);
    expect(await rows("parents")).toEqual([parent]);
    expect(await rows("children")).toEqual([child]);
  });

  it.each([
    { action: "restrict", first: false },
    { action: "noAction", first: false },
    { action: undefined, first: false },
  ] as const)(
    "a cascade declared before $action on the same fields removes the child first",
    async ({ action, first }) => {
      const db = await open(twoForeignKeys(action, first));
      await db.orm["parents"]!.create(parent);
      await db.orm["children"]!.create(child);

      await db.orm["parents"]!.where({ id: "p" }).updateFirst({ code: "new" });
      expect(await rows("children")).toEqual([{ ...child, parentCode: "new" }]);
      await db.orm["parents"]!.delete("p");
      expect(await rows("parents")).toEqual([]);
      expect(await rows("children")).toEqual([]);
    }
  );

  /** `Post` references `User` twice, through `editorId` and `authorId`, in the given order. */
  function editorAndAuthor(editorFirst: boolean) {
    const editor = { to: "User", cardinality: "N:1", on: { local: ["editorId"], target: ["id"] } } as const;
    const author = {
      to: "User",
      cardinality: "N:1",
      on: { local: ["authorId"], target: ["id"] },
      onDelete: "cascade",
    } as const;
    return defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: { store: "users", key: "id", fields: { id: "String" } },
        Post: {
          store: "posts",
          key: "id",
          fields: { id: "String", editorId: "String", authorId: "String" },
          relations: editorFirst ? { editor, author } : { author, editor },
        },
      },
    });
  }

  it.each([
    { editorFirst: true, outcome: "rejects" },
    { editorFirst: false, outcome: "deletes" },
  ] as const)(
    "applies the order across foreign keys on different fields (editor declared first: $editorFirst)",
    async ({ editorFirst, outcome }) => {
      const db = await open(editorAndAuthor(editorFirst));
      await db.orm["users"]!.create({ id: "u1" });
      await db.orm["posts"]!.create({ id: "p1", editorId: "u1", authorId: "u1" });

      if (outcome === "rejects") {
        await expect(db.orm["users"]!.delete("u1")).rejects.toThrow(/child records exist/);
        expect(await rows("posts")).toHaveLength(1);
      } else {
        await db.orm["users"]!.delete("u1");
        expect(await rows("users")).toEqual([]);
        expect(await rows("posts")).toEqual([]);
      }
    }
  );

  it("keeps the declaration order after emission sorts object keys", async () => {
    // Emitting a contract sorts object keys, so `author` now comes before `editor` in `relations`.
    const sortKeys = (value: unknown): unknown =>
      Array.isArray(value)
        ? value.map(sortKeys)
        : value !== null && typeof value === "object"
          ? Object.fromEntries(
              Object.keys(value)
                .sort()
                .map((key) => [key, sortKeys((value as Row)[key])])
            )
          : value;
    const db = await open(sortKeys(editorAndAuthor(true)));
    await db.orm["users"]!.create({ id: "u1" });
    await db.orm["posts"]!.create({ id: "p1", editorId: "u1", authorId: "u1" });

    await expect(db.orm["users"]!.delete("u1")).rejects.toThrow(/child records exist/);
  });

  // `Comment` restricts the user directly and cascades from `Post`, which cascades from the user.
  // Whichever store runs first, the comment's own check runs before the cascade through the post
  // reaches it, so Postgres rejects the delete in both orders.
  it.each([
    { postStore: "a_posts", commentStore: "b_comments" },
    { postStore: "b_posts", commentStore: "a_comments" },
  ] as const)(
    "checks a direct reference before a deeper cascade reaches it ($postStore, $commentStore)",
    async ({ postStore, commentStore }) => {
      const db = await open(
        defineContract({
          family: idbFamilyPack,
          target: idbTargetPack,
          models: {
            User: { store: "users", key: "id", fields: { id: "String" } },
            Post: {
              store: postStore,
              key: "id",
              fields: { id: "String", authorId: "String" },
              relations: {
                author: {
                  to: "User",
                  cardinality: "N:1",
                  on: { local: ["authorId"], target: ["id"] },
                  onDelete: "cascade",
                },
              },
            },
            Comment: {
              store: commentStore,
              key: "id",
              fields: { id: "String", postId: "String", userId: "String" },
              relations: {
                post: {
                  to: "Post",
                  cardinality: "N:1",
                  on: { local: ["postId"], target: ["id"] },
                  onDelete: "cascade",
                },
                user: { to: "User", cardinality: "N:1", on: { local: ["userId"], target: ["id"] } },
              },
            },
          },
        })
      );
      await db.orm["users"]!.create({ id: "u1" });
      await db.orm[postStore]!.create({ id: "p1", authorId: "u1" });
      await db.orm[commentStore]!.create({ id: "c1", postId: "p1", userId: "u1" });

      await expect(db.orm["users"]!.delete("u1")).rejects.toThrow(/child records exist on relation 'Comment.user'/);
      expect(await rows(postStore)).toHaveLength(1);
      expect(await rows(commentStore)).toHaveLength(1);
    }
  );
});

describe("one-sided foreign key: actions that keep the child", () => {
  it.each([
    { action: "setNull", contract: oneSided({ onDelete: "setNull", onUpdate: "setNull" }, "String?"), value: null },
    {
      action: "setDefault",
      contract: oneSided({ onDelete: "setDefault", onUpdate: "setDefault" }, "String", { authorEmail: "sys@e.com" }),
      value: "sys@e.com",
    },
  ] as const)(
    "$action rewrites the children on delete and on a referenced-field change",
    async ({ contract, value }) => {
      const users = [
        { id: "u0", email: "sys@e.com" },
        { id: "u1", email: "a@e.com" },
      ];
      let db = await seed(contract, users);
      await db.orm["users"]!.where({ id: "u1" }).updateFirst({ email: "b@e.com" });
      expect(await rows("posts")).toEqual([
        { id: "p1", authorEmail: value },
        { id: "p2", authorEmail: value },
      ]);
      await db.close();

      db = await seed(contract, users);
      await db.orm["users"]!.delete("u1");
      expect(await rows("posts")).toEqual([
        { id: "p1", authorEmail: value },
        { id: "p2", authorEmail: value },
      ]);
    }
  );

  it("setDefault refuses a default that points at no parent", async () => {
    const db = await seed(oneSided({ onDelete: "setDefault" }, "String", { authorEmail: "nobody@e.com" }));
    await expect(db.orm["users"]!.delete("u1")).rejects.toThrow(/nobody@e\.com/);
    expect(await rows("users")).toHaveLength(1);
  });
});

describe("one-sided foreign key: restricting actions", () => {
  it.each([
    {},
    { onDelete: "noAction", onUpdate: "noAction" },
    { onDelete: "restrict", onUpdate: "restrict" },
  ] as const)("%o refuses a delete and a referenced-field change while children exist", async (actions) => {
    const db = await seed(oneSided(actions));
    await expect(db.orm["users"]!.delete("u1")).rejects.toThrow(
      /Cannot delete User 'u1': child records exist on relation 'Post\.author'/
    );
    await expect(db.orm["users"]!.where({ id: "u1" }).updateFirst({ email: "b@e.com" })).rejects.toThrow(
      /Cannot update User 'u1': changing field\(s\) email .*'Post\.author'/
    );
    expect(await rows("users")).toEqual([{ id: "u1", email: "a@e.com" }]);
    expect(await rows("posts")).toHaveLength(2);
  });

  it("lets a referenced-field change through when no child points at the old value", async () => {
    const db = await seed(oneSided({}), [
      { id: "u1", email: "a@e.com" },
      { id: "u2", email: "c@e.com" },
    ]);
    await db.orm["users"]!.where({ id: "u2" }).updateFirst({ email: "d@e.com" });
    expect((await rows("users")).map((row) => row["email"])).toEqual(["a@e.com", "d@e.com"]);
  });
});

describe("one-sided foreign key: bulk writes", () => {
  const users = [
    { id: "u1", email: "a@e.com" },
    { id: "u2", email: "b@e.com" },
  ];

  it("deleteAll() cascades to the children of every deleted row", async () => {
    const db = await seed(oneSided({ onDelete: "cascade" }), users);
    await db.orm["posts"]!.create({ id: "p3", authorEmail: "b@e.com" });
    expect(await db.orm["users"]!.where(all()).deleteAll().toArray()).toHaveLength(2);
    expect(await rows("posts")).toEqual([]);
  });

  it("deleteAll() restricts and deletes nothing while any row has children", async () => {
    const db = await seed(oneSided({}), users);
    await expect(db.orm["users"]!.where(all()).deleteAll().toArray()).rejects.toThrow(
      /child records exist on relation 'Post\.author'/
    );
    expect(await rows("users")).toHaveLength(2);
  });

  it("updateAll() cascades each row's referenced-field change", async () => {
    const db = await seed(oneSided({ onUpdate: "cascade" }), users);
    await db.orm["users"]!.where({ id: "u1" }).updateAll({ email: "z@e.com" }).toArray();
    expect((await rows("posts")).map((row) => row["authorEmail"])).toEqual(["z@e.com", "z@e.com"]);
  });
});

describe("one-sided foreign key inside db.transaction()", () => {
  it("declares the child store when only the parent root is opened", async () => {
    const db = await seed(oneSided({ onDelete: "cascade", onUpdate: "cascade" }), [
      { id: "u1", email: "a@e.com" },
      { id: "u2", email: "b@e.com" },
    ]);
    await db.orm["posts"]!.create({ id: "p3", authorEmail: "b@e.com" });
    await db.transaction(["users"], async (tx) => {
      await tx["users"]!.where({ id: "u1" }).updateFirst({ email: "z@e.com" });
      await tx["users"]!.delete("u2");
    });
    expect(await rows("posts")).toEqual([
      { id: "p1", authorEmail: "z@e.com" },
      { id: "p2", authorEmail: "z@e.com" },
    ]);
  });
});

describe("one-sided compound foreign key", () => {
  const contract = defineContract({
    family: idbFamilyPack,
    target: idbTargetPack,
    models: {
      User: {
        store: "users",
        key: "id",
        fields: { id: "String", tenant: "String", handle: "String" },
        indexes: { byTenantHandle: { keyPath: ["tenant", "handle"], unique: true } },
      },
      Post: {
        store: "posts",
        key: "id",
        fields: { id: "String", tenant: "String", authorHandle: "String" },
        relations: {
          author: {
            to: "User",
            cardinality: "N:1",
            on: { local: ["tenant", "authorHandle"], target: ["tenant", "handle"] },
            onDelete: "cascade",
            onUpdate: "cascade",
          },
        },
      },
    },
  });

  async function seedCompound() {
    const db = await open(contract);
    await db.orm["users"]!.createAll([
      { id: "u1", tenant: "t1", handle: "ann" },
      { id: "u2", tenant: "t2", handle: "ann" },
    ]).toArray();
    await db.orm["posts"]!.createAll([
      { id: "p1", tenant: "t1", authorHandle: "ann" },
      { id: "p2", tenant: "t2", authorHandle: "ann" },
    ]).toArray();
    return db;
  }

  it("cascades a delete only to the children that match every field", async () => {
    const db = await seedCompound();
    await db.orm["users"]!.delete("u1");
    expect(await rows("posts")).toEqual([{ id: "p2", tenant: "t2", authorHandle: "ann" }]);
  });

  it("cascades a change of one referenced field to the matching children", async () => {
    const db = await seedCompound();
    await db.orm["users"]!.where({ id: "u1" }).updateFirst({ handle: "bea" });
    expect(await rows("posts")).toEqual([
      { id: "p1", tenant: "t1", authorHandle: "bea" },
      { id: "p2", tenant: "t2", authorHandle: "ann" },
    ]);
  });
});

describe("one-sided self-relation", () => {
  it("cascades a delete down the whole chain and leaves other rows alone", async () => {
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: {
          store: "users",
          key: "id",
          fields: { id: "String", managerId: "String?" },
          relations: {
            manager: {
              to: "User",
              cardinality: "N:1",
              on: { local: ["managerId"], target: ["id"] },
              onDelete: "cascade",
            },
          },
        },
      },
    });
    const db = await open(contract);
    for (const row of [
      { id: "u1", managerId: null },
      { id: "u2", managerId: "u1" },
      { id: "u3", managerId: "u2" },
      { id: "u4", managerId: null },
    ])
      await db.orm["users"]!.create(row);
    await db.orm["users"]!.delete("u1");
    expect(await rows("users")).toEqual([{ id: "u4", managerId: null }]);
  });
});

/** A self-relation on the unique `handle` field, so the referenced value can change. */
function selfHandleRelation() {
  return defineContract({
    family: idbFamilyPack,
    target: idbTargetPack,
    models: {
      User: {
        store: "users",
        key: "id",
        fields: { id: "String", handle: "String", managerHandle: "String?" },
        indexes: { byHandle: { keyPath: "handle", unique: true } },
        relations: {
          manager: {
            to: "User",
            cardinality: "N:1",
            on: { local: ["managerHandle"], target: ["handle"] },
          },
        },
      },
    },
  });
}

/** `u1` references itself by handle; `u2` exists so `zed` is a valid manager target. */
async function seedSelfHandle(): Promise<Client> {
  const db = await open(selfHandleRelation());
  await db.orm["users"]!.createAll([
    { id: "u1", handle: "ann", managerHandle: null },
    { id: "u2", handle: "zed", managerHandle: null },
  ]).toArray();
  await db.orm["users"]!.where({ id: "u1" }).updateFirst({ managerHandle: "ann" });
  return db;
}

describe("one-sided self-relation: restricting an update", () => {
  it("counts the row itself while its own foreign key still points at the old value", async () => {
    const db = await seedSelfHandle();
    await expect(db.orm["users"]!.where({ id: "u1" }).updateFirst({ handle: "ann2" })).rejects.toThrow(
      /Cannot update User 'u1': changing field\(s\) handle .*'User\.manager'/
    );
    expect(await rows("users")).toEqual([
      { id: "u1", handle: "ann", managerHandle: "ann" },
      { id: "u2", handle: "zed", managerHandle: null },
    ]);
  });

  it("lets the row through when the patch moves its own foreign key off the old value", async () => {
    const db = await seedSelfHandle();
    await db.orm["users"]!.where({ id: "u1" }).updateFirst({ handle: "ann2", managerHandle: "zed" });
    expect(await rows("users")).toEqual([
      { id: "u1", handle: "ann2", managerHandle: "zed" },
      { id: "u2", handle: "zed", managerHandle: null },
    ]);
  });

  it("still restricts when another row keeps pointing at the old value", async () => {
    const db = await seedSelfHandle();
    await db.orm["users"]!.where({ id: "u2" }).updateFirst({ managerHandle: "ann" });
    await expect(
      db.orm["users"]!.where({ id: "u1" }).updateFirst({ handle: "ann2", managerHandle: "zed" })
    ).rejects.toThrow(/Cannot update User 'u1': changing field\(s\) handle .*'User\.manager'/);
    expect(await rows("users")).toEqual([
      { id: "u1", handle: "ann", managerHandle: "ann" },
      { id: "u2", handle: "zed", managerHandle: "ann" },
    ]);
  });

  it("counts the row itself when the patch moves its own foreign key onto the old value", async () => {
    // `u1` points at `zed`, so the child scan does not see it under its stored
    // foreign key. The patch renames `ann` to `ann2` and points `u1` at `ann`,
    // which no row will carry afterwards — Postgres counts the row itself and
    // rejects the update.
    const db = await open(selfHandleRelation());
    await db.orm["users"]!.createAll([
      { id: "u1", handle: "ann", managerHandle: null },
      { id: "u2", handle: "zed", managerHandle: null },
    ]).toArray();
    await db.orm["users"]!.where({ id: "u1" }).updateFirst({ managerHandle: "zed" });
    await expect(
      db.orm["users"]!.where({ id: "u1" }).updateFirst({ handle: "ann2", managerHandle: "ann" })
    ).rejects.toThrow(/Cannot update User 'u1': changing field\(s\) handle .*'User\.manager'/);
    expect(await rows("users")).toEqual([
      { id: "u1", handle: "ann", managerHandle: "zed" },
      { id: "u2", handle: "zed", managerHandle: null },
    ]);
  });
});

describe("a delete ignores children the same delete removes", () => {
  /** `A.b` restricts and `B.a` cascades; neither model declares the inverse. */
  const cycle = defineContract({
    family: idbFamilyPack,
    target: idbTargetPack,
    models: {
      A: {
        store: "as",
        key: "id",
        fields: { id: "String", bId: "String?" },
        relations: { b: { to: "B", cardinality: "N:1", on: { local: ["bId"], target: ["id"] } } },
      },
      B: {
        store: "bs",
        key: "id",
        fields: { id: "String", aId: "String" },
        relations: {
          a: { to: "A", cardinality: "N:1", on: { local: ["aId"], target: ["id"] }, onDelete: "cascade" },
        },
      },
    },
  });

  async function seedCycle(extraA?: Row) {
    const db = await open(cycle);
    await db.orm["as"]!.create({ id: "a1", bId: null });
    await db.orm["bs"]!.create({ id: "b1", aId: "a1" });
    await db.orm["as"]!.where({ id: "a1" }).updateFirst({ bId: "b1" });
    if (extraA) await db.orm["as"]!.create(extraA);
    return db;
  }

  it("deletes two rows that reference each other when the cascade reaches back to the deleted row", async () => {
    const db = await seedCycle();
    await db.orm["as"]!.delete("a1");
    expect(await rows("as")).toEqual([]);
    expect(await rows("bs")).toEqual([]);
  });

  it("still blocks the cascade when a row outside the delete references the cascaded child", async () => {
    const db = await seedCycle({ id: "a2", bId: "b1" });
    await expect(db.orm["as"]!.delete("a1")).rejects.toThrow(/Cannot delete B 'b1'/);
    expect(await rows("as")).toHaveLength(2);
    expect(await rows("bs")).toHaveLength(1);
  });

  const tree = defineContract({
    family: idbFamilyPack,
    target: idbTargetPack,
    models: {
      Node: {
        store: "nodes",
        key: "id",
        fields: { id: "String", parentId: "String?" },
        relations: { parent: { to: "Node", cardinality: "N:1", on: { local: ["parentId"], target: ["id"] } } },
      },
    },
  });

  async function seedTree() {
    const db = await open(tree);
    await db.orm["nodes"]!.createAll([
      { id: "n1", parentId: null },
      { id: "n2", parentId: "n1" },
      { id: "n3", parentId: "n2" },
    ]).toArray();
    return db;
  }

  it("deletes a whole self-referencing tree in one deleteAll", async () => {
    const db = await seedTree();
    await db.orm["nodes"]!.where(all()).deleteAll().toArray();
    expect(await rows("nodes")).toEqual([]);
  });

  it("blocks a deleteAll that leaves a child of a deleted row behind", async () => {
    const db = await seedTree();
    const nodes = db.orm["nodes"]!;
    await expect(
      nodes
        .where((m) => m.id.in(["n1", "n2"]))
        .deleteAll()
        .toArray()
    ).rejects.toThrow(/child records exist/);
    expect(await rows("nodes")).toHaveLength(3);
  });
});

describe("a parent relation that lists a compound join in another order", () => {
  it("matches the foreign key by its field pairs and names the parent relation", async () => {
    const db = await open(
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          User: {
            store: "users",
            key: ["tenant", "email"],
            fields: { tenant: "String", email: "String" },
            relations: {
              posts: {
                to: "Post",
                cardinality: "1:N",
                on: { local: ["email", "tenant"], target: ["authorEmail", "tenant"] },
              },
            },
          },
          Post: {
            store: "posts",
            key: "id",
            fields: { id: "String", tenant: "String", authorEmail: "String" },
            relations: {
              author: {
                to: "User",
                cardinality: "N:1",
                on: { local: ["tenant", "authorEmail"], target: ["tenant", "email"] },
              },
            },
          },
        },
      })
    );
    await db.orm["users"]!.create({ tenant: "t1", email: "a" });
    await db.orm["posts"]!.create({ id: "p1", tenant: "t1", authorEmail: "a" });

    // One edge, named after `User.posts`. Matching the fields in order would
    // treat `Post.author` as one-sided and report it under its own name.
    await expect(db.orm["users"]!.delete(["t1", "a"])).rejects.toThrow(/child records exist on relation 'posts'/);
  });
});

/**
 * `User.profile` is the 1:1 side over the unique `email`; `Profile.user` holds
 * the foreign key. `Note.profile` cascades changes of `Profile.userEmail`, and
 * `Profile` declares no relation to `Note`.
 */
async function seedProfiles() {
  const db = await open(
    defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: {
          store: "users",
          key: "id",
          fields: { id: "String", email: "String" },
          indexes: { byEmail: { keyPath: "email", unique: true } },
          relations: {
            profile: { to: "Profile", cardinality: "1:1", on: { local: ["email"], target: ["userEmail"] } },
          },
        },
        Profile: {
          store: "profiles",
          key: "id",
          fields: { id: "String", userEmail: "String?" },
          indexes: { byUserEmail: { keyPath: "userEmail", unique: true } },
          relations: {
            user: { to: "User", cardinality: "N:1", on: { local: ["userEmail"], target: ["email"] } },
          },
        },
        Note: {
          store: "notes",
          key: "id",
          fields: { id: "String", owner: "String?" },
          relations: {
            profile: {
              to: "Profile",
              cardinality: "N:1",
              on: { local: ["owner"], target: ["userEmail"] },
              onUpdate: "cascade",
            },
          },
        },
      },
    })
  );
  await db.orm["users"]!.create({ id: "u1", email: "a@e.com" });
  await db.orm["users"]!.create({ id: "u2", email: "b@e.com" });
  await db.orm["profiles"]!.create({ id: "pr1", userEmail: "a@e.com" });
  await db.orm["notes"]!.create({ id: "n1", owner: "a@e.com" });
  return db;
}

describe("a one-to-one whose parent declares the 1:1 side over a unique field", () => {
  it("names the parent's relation when it restricts a delete", async () => {
    const db = await seedProfiles();

    await expect(db.orm["users"]!.delete("u1")).rejects.toThrow(/child records exist on relation 'profile'/);
    expect(await rows("profiles")).toHaveLength(1);
  });

  it("cascades a nested connect to the profile's own children", async () => {
    const db = await seedProfiles();

    await db.orm["users"]!.where({ id: "u2" }).updateFirst({
      profile: (p: { connect(where: Row): unknown }) => p.connect({ id: "pr1" }),
    });

    expect(await rows("profiles")).toEqual([{ id: "pr1", userEmail: "b@e.com" }]);
    expect(await rows("notes")).toEqual([{ id: "n1", owner: "b@e.com" }]);
  });

  it("cascades a nested disconnect to the profile's own children", async () => {
    const db = await seedProfiles();

    await db.orm["users"]!.where({ id: "u1" }).updateFirst({
      profile: (p: { disconnect(): unknown }) => p.disconnect(),
    });

    expect(await rows("profiles")).toEqual([{ id: "pr1", userEmail: null }]);
    expect(await rows("notes")).toEqual([{ id: "n1", owner: null }]);
  });

  it.each<
    [
      string,
      (rel: { connect(where: Row): unknown; create(data: Row): unknown; disconnect(): unknown }) => unknown,
      string | null,
    ]
  >([
    ["connect", (rel) => rel.connect({ id: "u2" }), "b@e.com"],
    ["create", (rel) => rel.create({ id: "u3", email: "c@e.com" }), "c@e.com"],
    ["disconnect", (rel) => rel.disconnect(), null],
  ])("cascades a %s through the profile's own relation to the profile's children", async (_kind, user, email) => {
    const db = await seedProfiles();

    await db.orm["profiles"]!.where({ id: "pr1" }).updateFirst({ user });

    expect(await rows("profiles")).toEqual([{ id: "pr1", userEmail: email }]);
    expect(await rows("notes")).toEqual([{ id: "n1", owner: email }]);
  });

  it("cascades a nested connect and disconnect inside a db.transaction() that opens only users", async () => {
    const db = await seedProfiles();

    await db.transaction(["users"], async (tx) => {
      await tx["users"]!.where({ id: "u2" }).updateFirst({
        profile: (p: { connect(where: Row): unknown }) => p.connect({ id: "pr1" }),
      });
    });
    expect(await rows("notes")).toEqual([{ id: "n1", owner: "b@e.com" }]);

    await db.transaction(["users"], async (tx) => {
      await tx["users"]!.where({ id: "u2" }).updateFirst({
        profile: (p: { disconnect(): unknown }) => p.disconnect(),
      });
    });
    expect(await rows("notes")).toEqual([{ id: "n1", owner: null }]);
  });
});

/** `User.posts` is the opened model's relation. `Post` also has a `Category` parent and `Comment` children. */
async function seedBlog() {
  const db = await open(
    defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: {
          store: "users",
          key: "id",
          fields: { id: "String", name: "String" },
          relations: { posts: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["authorId"] } } },
        },
        Category: { store: "categories", key: "id", fields: { id: "String" } },
        Post: {
          store: "posts",
          key: "id",
          fields: { id: "String", authorId: "String?", categoryId: "String?" },
          relations: {
            author: { to: "User", cardinality: "N:1", on: { local: ["authorId"], target: ["id"] } },
            category: { to: "Category", cardinality: "N:1", on: { local: ["categoryId"], target: ["id"] } },
          },
        },
        Comment: {
          store: "comments",
          key: "id",
          fields: { id: "String", postId: "String" },
          relations: { post: { to: "Post", cardinality: "N:1", on: { local: ["postId"], target: ["id"] } } },
        },
      },
    })
  );
  await db.orm["users"]!.create({ id: "u1", name: "Ann" });
  await db.orm["categories"]!.create({ id: "c1" });
  await db.orm["posts"]!.create({ id: "p1", authorId: null, categoryId: "c1" });
  return db;
}

describe("the stores a db.transaction() opens for nested writes", () => {
  it("opens the child's other parents, whose foreign keys a nested write checks", async () => {
    const db = await seedBlog();

    await db.transaction(["users"], async (tx) => {
      await tx["users"]!.where({ id: "u1" }).updateFirst({
        posts: (p: { connect(where: Row): unknown }) => p.connect({ id: "p1" }),
      });
      await tx["users"]!.where({ id: "u1" }).updateFirst({
        posts: (p: { create(rows: Row[]): unknown }) => p.create([{ id: "p2", categoryId: "c1" }]),
      });
    });

    expect(await rows("posts")).toEqual([
      { id: "p1", authorId: "u1", categoryId: "c1" },
      { id: "p2", authorId: "u1", categoryId: "c1" },
    ]);
  });

  it("leaves out the child's own children when a nested write can't change what they reference", async () => {
    // Connecting a post changes only Post.authorId, and comments reference
    // Post.id. Opening `comments` would block every other write to it.
    const db = await seedBlog();
    const opened = vi.spyOn(IDBDatabase.prototype, "transaction");
    try {
      await db.transaction(["users"], async (tx) => {
        await tx["users"]!.where({ id: "u1" }).updateFirst({ name: "Bea" });
      });
      expect(opened.mock.calls.map(([stores]) => [...stores].sort())).toEqual([["categories", "posts", "users"]]);
    } finally {
      opened.mockRestore();
    }
  });
});

describe("one-sided foreign key: other update paths", () => {
  /** `Post.author` cascades changes of the unique `User.email`. `User` declares only `notes`. */
  async function seed() {
    const db = await open(
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          User: {
            store: "users",
            key: "id",
            fields: { id: "String", email: "String" },
            indexes: { byEmail: { keyPath: "email", unique: true } },
            relations: { notes: { to: "Note", cardinality: "1:N", on: { local: ["id"], target: ["userId"] } } },
          },
          Note: {
            store: "notes",
            key: "id",
            fields: { id: "String", userId: "String?" },
            relations: { user: { to: "User", cardinality: "N:1", on: { local: ["userId"], target: ["id"] } } },
          },
          Post: {
            store: "posts",
            key: "id",
            fields: { id: "String", authorEmail: "String" },
            relations: {
              author: {
                to: "User",
                cardinality: "N:1",
                on: { local: ["authorEmail"], target: ["email"] },
                onUpdate: "cascade",
              },
            },
          },
        },
      })
    );
    await db.orm["users"]!.create({ id: "u1", email: "a" });
    await db.orm["posts"]!.create({ id: "p1", authorEmail: "a" });
    return db;
  }

  it("cascades from a nested update", async () => {
    const db = await seed();
    await db.orm["users"]!.where({ id: "u1" }).updateFirst({
      email: "b",
      notes: (rel: { create(data: Row): unknown }) => rel.create({ id: "n1" }),
    } as never);
    expect(await rows("posts")).toEqual([{ id: "p1", authorEmail: "b" }]);
  });

  it("cascades from the update branch of upsert()", async () => {
    const db = await seed();
    await db.orm["users"]!.upsert({ where: { id: "u1" }, create: { id: "u1", email: "z" }, update: { email: "c" } });
    expect(await rows("posts")).toEqual([{ id: "p1", authorEmail: "c" }]);
  });

  it("cascades from upsert() in a transaction that opens only the parent root", async () => {
    const db = await seed();
    await db.transaction(["users"], async (tx) => {
      await tx["users"]!.upsert({ where: { id: "u1" }, create: { id: "u1", email: "z" }, update: { email: "d" } });
    });
    expect(await rows("posts")).toEqual([{ id: "p1", authorEmail: "d" }]);
  });
});

describe("PSL relations the parent model doesn't declare", () => {
  function contractFromPsl(schema: string): IdbContract {
    const { document, sources } = parse(schema, "schema.prisma");
    const { symbolTable } = buildSymbolTable({ documents: [document], sources, defaultNamespaceId: "unbound" });
    const result = interpretPslDocumentToIdbContract(symbolTable, "schema.prisma");
    if (!result.ok) throw new Error(JSON.stringify(result.failure.diagnostics));
    return result.value as IdbContract;
  }

  /**
   * A one-to-one declared only on `Profile`, referencing the unique
   * `User.email`. Without `action`, the default applies.
   */
  const oneToOne = (action?: string) =>
    contractFromPsl(`
model User {
  id    String @id
  email String @unique
}

model Profile {
  id        String @id
  userEmail String @unique
  user      User   @relation(fields: [userEmail], references: [email]${action ? `, onDelete: ${action}, onUpdate: ${action}` : ""})
}
`);

  it("cascades a delete and a referenced-field change through a one-to-one", async () => {
    const db = await open(oneToOne("Cascade"));
    await db.orm["user"]!.create({ id: "u1", email: "a@e.com" });
    await db.orm["profile"]!.create({ id: "pr1", userEmail: "a@e.com" });

    await db.orm["user"]!.where({ id: "u1" }).updateFirst({ email: "b@e.com" });
    expect(await rows("profile")).toEqual([{ id: "pr1", userEmail: "b@e.com" }]);

    await db.orm["user"]!.delete("u1");
    expect(await rows("profile")).toEqual([]);
  });

  it("restricts a delete through a one-to-one by default", async () => {
    const db = await open(oneToOne());
    await db.orm["user"]!.create({ id: "u1", email: "a@e.com" });
    await db.orm["profile"]!.create({ id: "pr1", userEmail: "a@e.com" });

    await expect(db.orm["user"]!.delete("u1")).rejects.toThrow(/child records exist on relation 'Profile.user'/);
    expect(await rows("user")).toHaveLength(1);
  });

  it("enforces a one-to-one whose parent declares a singular backrelation", async () => {
    const db = await open(
      contractFromPsl(`
model User {
  id      String   @id
  email   String   @unique
  profile Profile?
}

model Profile {
  id        String @id
  userEmail String @unique
  user      User   @relation(fields: [userEmail], references: [email], onUpdate: Cascade)
}
`)
    );
    await db.orm["user"]!.create({ id: "u1", email: "a@e.com" });
    await db.orm["profile"]!.create({ id: "pr1", userEmail: "a@e.com" });

    await db.orm["user"]!.where({ id: "u1" }).updateFirst({ email: "b@e.com" });
    expect(await rows("profile")).toEqual([{ id: "pr1", userEmail: "b@e.com" }]);
    await expect(db.orm["user"]!.delete("u1")).rejects.toThrow(/child records exist on relation 'profile'/);
    expect(await rows("profile")).toHaveLength(1);
  });
});
