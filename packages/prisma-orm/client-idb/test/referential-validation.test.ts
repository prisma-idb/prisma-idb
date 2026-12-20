import "fake-indexeddb/auto";
import { expect, it } from "vitest";
import { defineContract } from "@prisma-idb/family-idb/contract-ts";
import family from "@prisma-idb/family-idb/pack";
import target from "@prisma-idb/target-idb/pack";
import { createAutoMigratingIdbClient } from "../src/exports/client-auto";
import type { IdbContract } from "../src/exports/orm";
import { buildContractSpaceFixture } from "./_contract-space-fixture";

it.each(["delete", "update"] as const)(
  "does not require a SetDefault value when %s has no matching children",
  async (kind) => {
    const contract = defineContract({
      family,
      target,
      models: {
        Parent: {
          store: "parents",
          key: "id",
          fields: { id: "String", code: "String" },
          indexes: { code: { keyPath: "code", unique: true } },
        },
        Child: {
          store: "children",
          key: "id",
          fields: { id: "String", parentCode: "String" },
          relations: {
            parent: {
              to: "Parent",
              cardinality: "N:1",
              onDelete: "setDefault",
              onUpdate: "setDefault",
              on: { local: ["parentCode"], target: ["code"] },
            },
          },
        },
      },
    });
    const client = await createAutoMigratingIdbClient({
      contractSpace: buildContractSpaceFixture([contract]),
      dbName: `referential-missing-default-${crypto.randomUUID()}`,
    });
    try {
      await client.orm["parents"]!.create({ id: "p", code: "old" });
      if (kind === "delete") {
        await client.orm["parents"]!.delete("p");
        expect(await client.orm["parents"]!.findUnique("p")).toBeNull();
      } else {
        await client.orm["parents"]!.where({ id: "p" }).update({ code: "new" });
        expect(await client.orm["parents"]!.findUnique("p")).toMatchObject({ code: "new" });
      }
    } finally {
      await client.close();
    }
  }
);

function open(contract: IdbContract, dbName = `referential-validation-${crypto.randomUUID()}`) {
  return createAutoMigratingIdbClient({ contractSpace: buildContractSpaceFixture([contract]), dbName });
}

/** Writes a row straight to its store, bypassing the client's checks, as an older version might have. */
function putRaw(dbName: string, storeName: string, row: Record<string, unknown>): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(dbName);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction([storeName], "readwrite");
      tx.objectStore(storeName).put(row);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  });
}

it("checks both SetDefault writes when store names and keys contain separators", async () => {
  const child = (store: string, parentDefault: string) =>
    ({
      store,
      key: "id",
      fields: { id: "String", parentId: "String" },
      fieldDefaults: { parentId: parentDefault },
      relations: {
        parent: {
          to: "Parent",
          cardinality: "N:1",
          on: { local: ["parentId"], target: ["id"] },
          onDelete: "setDefault",
        },
      },
    }) as const;

  const client = await open(
    defineContract({
      family,
      target,
      models: {
        Parent: { store: "parents", key: "id", fields: { id: "String" } },
        Child: child("children", "available"),
        Extra: child("children::extra", "missing"),
      },
    })
  );
  try {
    await client.orm["parents"]!.createAll([{ id: "old" }, { id: "available" }]).toArray();
    await client.orm["children"]!.create({ id: "extra::1", parentId: "old" });
    await client.orm["children::extra"]!.create({ id: "1", parentId: "old" });
    await expect(client.orm["parents"]!.delete("old")).rejects.toThrow(/does not reference a real row/);
    expect(await client.orm["parents"]!.findUnique("old")).toEqual({ id: "old" });
    expect(await client.orm["children"]!.findUnique("extra::1")).toMatchObject({ parentId: "old" });
    expect(await client.orm["children::extra"]!.findUnique("1")).toMatchObject({ parentId: "old" });
  } finally {
    await client.close();
  }
});

it("checks a foreign key that shares a field with the one a cascade changes", async () => {
  // Post.author cascades the user's tenant into posts.tenant, which is also
  // part of Post.category, so Postgres checks the category key too.
  const client = await open(
    defineContract({
      family,
      target,
      models: {
        User: {
          store: "users",
          key: "id",
          fields: { id: "String", tenant: "String" },
          indexes: { byTenantId: { keyPath: ["tenant", "id"], unique: true } },
        },
        Category: { store: "categories", key: ["tenant", "id"], fields: { tenant: "String", id: "String" } },
        Post: {
          store: "posts",
          key: "id",
          fields: { id: "String", tenant: "String", authorId: "String", categoryId: "String" },
          relations: {
            author: {
              to: "User",
              cardinality: "N:1",
              onUpdate: "cascade",
              on: { local: ["tenant", "authorId"], target: ["tenant", "id"] },
            },
            category: {
              to: "Category",
              cardinality: "N:1",
              on: { local: ["tenant", "categoryId"], target: ["tenant", "id"] },
            },
          },
        },
      },
    })
  );
  try {
    await client.orm["users"]!.create({ id: "u1", tenant: "old" });
    await client.orm["categories"]!.create({ tenant: "old", id: "c1" });
    await client.orm["posts"]!.create({ id: "p1", tenant: "old", authorId: "u1", categoryId: "c1" });

    const user = client.orm["users"]!.where({ id: "u1" });
    await expect(user.update({ tenant: "new" })).rejects.toThrow(
      /Cannot update Post 'p1': the cascade action on relation 'Post.author' would set its foreign key on relation 'category'.*no Category/
    );
    expect(await client.orm["posts"]!.findUnique("p1")).toMatchObject({ tenant: "old" });
    expect(await client.orm["users"]!.findUnique("u1")).toMatchObject({ tenant: "old" });

    await client.orm["categories"]!.create({ tenant: "new", id: "c1" });
    await user.update({ tenant: "new" });
    expect(await client.orm["posts"]!.findUnique("p1")).toMatchObject({ tenant: "new" });
  } finally {
    await client.close();
  }
});

it("checks the final foreign key when an action temporarily set it to null", async () => {
  const client = await open(
    defineContract({
      family,
      target,
      models: {
        Category: {
          store: "categories",
          key: "code",
          fields: { code: "String" },
          relations: {
            notes: { to: "Note", cardinality: "1:N", on: { local: ["code"], target: ["parentCode"] } },
          },
        },
        Note: {
          store: "notes",
          key: "id",
          fields: { id: "String", slug: "String", parentCode: "String?" },
          indexes: { bySlug: { keyPath: "slug", unique: true } },
          relations: {
            parent: {
              to: "Note",
              cardinality: "N:1",
              on: { local: ["parentCode"], target: ["slug"] },
              onUpdate: "setNull",
            },
          },
        },
      },
    })
  );
  try {
    await client.orm["categories"]!.createAll([{ code: "old" }, { code: "other" }]).toArray();
    const notes = client.orm["notes"]!;
    await notes.create({ id: "root", slug: "old", parentCode: null });
    await notes.create({ id: "other", slug: "other", parentCode: null });
    const root = notes.where({ id: "root" });
    await root.update({ parentCode: "old" });
    await expect(root.update({ slug: "new", parentCode: "other" })).resolves.toMatchObject({
      slug: "new",
      parentCode: "other",
    });
  } finally {
    await client.close();
  }
});

it("does not recheck a foreign key whose values a SetDefault keeps", async () => {
  // The default rewrites posts.tenant with the value it already has, so
  // Post.category doesn't change and Postgres doesn't check it, even though
  // it points at no category.
  const dbName = `referential-validation-${crypto.randomUUID()}`;
  const client = await open(
    defineContract({
      family,
      target,
      models: {
        User: { store: "users", key: ["tenant", "id"], fields: { tenant: "String", id: "String" } },
        Category: { store: "categories", key: ["tenant", "id"], fields: { tenant: "String", id: "String" } },
        Post: {
          store: "posts",
          key: "id",
          fields: { id: "String", tenant: "String", authorId: "String", categoryId: "String" },
          fieldDefaults: { tenant: "t", authorId: "fallback" },
          relations: {
            author: {
              to: "User",
              cardinality: "N:1",
              onDelete: "setDefault",
              on: { local: ["tenant", "authorId"], target: ["tenant", "id"] },
            },
            category: {
              to: "Category",
              cardinality: "N:1",
              on: { local: ["tenant", "categoryId"], target: ["tenant", "id"] },
              index: false,
            },
          },
        },
      },
    }),
    dbName
  );
  try {
    await client.orm["users"]!.createAll([
      { tenant: "t", id: "initial" },
      { tenant: "t", id: "fallback" },
    ]).toArray();
    await putRaw(dbName, "posts", { id: "p", tenant: "t", authorId: "initial", categoryId: "missing" });
    await client.orm["users"]!.delete(["t", "initial"]);
    expect(await client.orm["posts"]!.findUnique("p")).toMatchObject({ tenant: "t", authorId: "fallback" });
  } finally {
    await client.close();
  }
});
