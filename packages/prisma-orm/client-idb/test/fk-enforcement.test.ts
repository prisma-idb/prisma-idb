/**
 * FK referential action enforcement on delete.
 *
 * Covers:
 *   restrict (default) — throws when children exist; succeeds when none
 *   cascade           — deletes children in the same transaction
 *   setNull           — nulls child FK fields in the same transaction
 *   noAction          — behaves like restrict, as NO ACTION does in SQL
 *   setDefault        — validates and applies the declared default
 *   deleteAll cascade — cascade propagates for every deleted parent
 *   deleteAndCount       — inherits enforcement from deleteAll
 */
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AsyncIterableResult } from "@prisma/orm-framework/components/runtime";
import { defineContract } from "@prisma-idb/family-idb/contract-ts";
import idbFamilyPack from "@prisma-idb/family-idb/pack";
import idbTargetPack from "@prisma-idb/target-idb/pack";
import { createIDBRuntimeDriver, type IdbRuntimeDriverInstance } from "@prisma-idb/driver-idb/runtime";
import type { IdbQueryPlan } from "@prisma-idb/adapter-idb/runtime";
import { all, idbOrm, IdbRecordValidationError } from "../src/exports/orm";
import type { IdbAllRowsFilter, IdbQueryExecutor, IdbQueryExecutorWithTransaction } from "../src/exports/orm";

/** Untyped view of an accessor, for fixtures whose rows aren't worth typing. */
type LooseAccessor = {
  create(d: Record<string, unknown>): Promise<unknown>;
  createAll(d: Record<string, unknown>[]): { toArray(): Promise<unknown[]> };
  upsert(args: {
    where: Record<string, unknown>;
    create: Record<string, unknown>;
    update: Record<string, unknown>;
  }): Promise<unknown>;
  where(w: Record<string, unknown> | IdbAllRowsFilter): {
    updateFirst(p: Record<string, unknown>): Promise<unknown>;
    updateAll(p: Record<string, unknown>): { toArray(): Promise<unknown[]> };
  };
};

// ── Test executor ─────────────────────────────────────────────────────────────

class TestExecutorWithTransaction implements IdbQueryExecutor, IdbQueryExecutorWithTransaction {
  readonly #driver: IdbRuntimeDriverInstance;
  constructor(driver: IdbRuntimeDriverInstance) {
    this.#driver = driver;
  }
  query<Row>(plan: IdbQueryPlan<Row>): AsyncIterableResult<Row> {
    const it = this.#driver.execute(plan.idbPlan);
    return new AsyncIterableResult(
      (async function* () {
        for await (const row of it) yield row as Row;
      })()
    );
  }
  transaction(storeNames: string[], mode?: IDBTransactionMode) {
    return this.#driver.transaction(storeNames, mode);
  }
}

/** A bare executor with no `.transaction()` — verifies `upsert()` rejects when transaction support is absent. */
class BareTestExecutor implements IdbQueryExecutor {
  readonly #driver: IdbRuntimeDriverInstance;
  constructor(driver: IdbRuntimeDriverInstance) {
    this.#driver = driver;
  }
  query<Row>(plan: IdbQueryPlan<Row>): AsyncIterableResult<Row> {
    const it = this.#driver.execute(plan.idbPlan);
    return new AsyncIterableResult(
      (async function* () {
        for await (const row of it) yield row as Row;
      })()
    );
  }
}

// ── DB helpers ────────────────────────────────────────────────────────────────

let dbCounter = 0;
function nextDbName(): string {
  return `fk-enforcement-test-${++dbCounter}`;
}

function openTestDb(name: string): Promise<IDBDatabase> {
  return openTestDbWithStores(name, { users: "id", posts: "id" });
}

type StoreKeyPath = string | string[];

/**
 * Like {@link openTestDb}, but with an arbitrary set of stores. Each entry is a keyPath, or a
 * keyPath with the unique indexes the contract declares. Used by multi-hop/self-referential fixtures.
 */
function openTestDbWithStores(
  name: string,
  stores: Record<string, StoreKeyPath | { keyPath: StoreKeyPath; unique: Record<string, StoreKeyPath> }>
): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const [storeName, spec] of Object.entries(stores)) {
        const { keyPath, unique = {} } = typeof spec === "object" && !Array.isArray(spec) ? spec : { keyPath: spec };
        const store = db.createObjectStore(storeName, { keyPath });
        for (const [indexName, indexKeyPath] of Object.entries(unique)) {
          store.createIndex(indexName, indexKeyPath, { unique: true });
        }
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function getAllRows(db: IDBDatabase, storeName: string): Promise<Record<string, unknown>[]> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction([storeName], "readonly");
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = () => resolve(req.result as Record<string, unknown>[]);
    req.onerror = () => reject(req.error);
  });
}

// ── restrict (default) ────────────────────────────────────────────────────────

const restrictContract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    User: {
      store: "users",
      key: "id",
      fields: { id: "String", name: "String" },
      relations: {
        posts: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["authorId"] } },
      },
    },
    Post: {
      store: "posts",
      key: "id",
      fields: { id: "String", authorId: "String", title: "String" },
      relations: {
        // no onDelete → defaults to restrict
        user: { to: "User", cardinality: "N:1", on: { local: ["authorId"], target: ["id"] }, index: false },
      },
    },
  },
});

describe("delete — restrict (default)", () => {
  let db: IDBDatabase;
  let executor: TestExecutorWithTransaction;

  beforeEach(async () => {
    const name = nextDbName();
    db = await openTestDb(name);
    executor = new TestExecutorWithTransaction(createIDBRuntimeDriver(name).create());
  });
  afterEach(() => db.close());

  it("throws when child records exist", async () => {
    const orm = idbOrm({ contract: restrictContract, executor });
    await orm["users"]!.create({ id: "u1", name: "Alice" } as never);
    await orm["posts"]!.create({ id: "p1", title: "Post", authorId: "u1" } as never);
    await expect(orm["users"]!.delete("u1" as never)).rejects.toThrow(
      /Cannot delete User.*child records.*posts.*foreign-key relation in Post/i
    );
    // Parent and child must both still exist (transaction rolled back).
    expect(await getAllRows(db, "users")).toHaveLength(1);
    expect(await getAllRows(db, "posts")).toHaveLength(1);
  });

  it("succeeds when no child records exist", async () => {
    const orm = idbOrm({ contract: restrictContract, executor });
    await orm["users"]!.create({ id: "u1", name: "Alice" } as never);
    await expect(orm["users"]!.delete("u1" as never)).resolves.toEqual({ id: "u1", name: "Alice" });
    expect(await getAllRows(db, "users")).toHaveLength(0);
  });
});

// ── a one-to-many without a foreign key ───────────────────────────────────────

/** Only User declares the relation, so no foreign key exists, as with a lone `hasMany` in upstream Prisma. */
const listOnlyContract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    User: {
      store: "users",
      key: "id",
      fields: { id: "String", slug: "String" },
      indexes: { bySlug: { keyPath: "slug", unique: true } },
      relations: {
        posts: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["authorId"] } },
        postsBySlug: { to: "Post", cardinality: "1:N", on: { local: ["slug"], target: ["authorSlug"] } },
      },
    },
    Post: { store: "posts", key: "id", fields: { id: "String", authorId: "String", authorSlug: "String" } },
  },
});

describe("a one-to-many relation with no many-to-one side", () => {
  let db: IDBDatabase;
  let executor: TestExecutorWithTransaction;
  const post = { id: "p1", authorId: "u1", authorSlug: "alice" };

  beforeEach(async () => {
    const name = nextDbName();
    db = await openTestDbWithStores(name, { users: slugUsers, posts: "id" });
    executor = new TestExecutorWithTransaction(createIDBRuntimeDriver(name).create());
    const orm = idbOrm({ contract: listOnlyContract, executor });
    await orm["users"]!.create({ id: "u1", slug: "alice" } as never);
    await orm["posts"]!.create(post as never);
  });
  afterEach(() => db.close());

  it("doesn't stop a parent delete, and leaves the children unchanged", async () => {
    await idbOrm({ contract: listOnlyContract, executor })["users"]!.delete("u1" as never);
    expect(await getAllRows(db, "users")).toEqual([]);
    expect(await getAllRows(db, "posts")).toEqual([post]);
  });

  it("doesn't stop a change to a field the children point at", async () => {
    const users = idbOrm({ contract: listOnlyContract, executor })["users"]!;
    await users.where({ id: "u1" } as never).update({ slug: "alice2" } as never);
    expect(await getAllRows(db, "users")).toEqual([{ id: "u1", slug: "alice2" }]);
    expect(await getAllRows(db, "posts")).toEqual([post]);
  });
});

// ── cascade ───────────────────────────────────────────────────────────────────

const cascadeContract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    User: {
      store: "users",
      key: "id",
      fields: { id: "String", name: "String" },
      relations: {
        posts: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["authorId"] } },
      },
    },
    Post: {
      store: "posts",
      key: "id",
      fields: { id: "String", authorId: "String", title: "String" },
      relations: {
        user: {
          to: "User",
          cardinality: "N:1",
          on: { local: ["authorId"], target: ["id"] },
          onDelete: "cascade",
          index: false,
        },
      },
    },
  },
});

const fkSideCascadeContract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    User: {
      store: "users",
      key: "id",
      fields: { id: "String", name: "String" },
      relations: {
        posts: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["authorId"] } },
      },
    },
    Post: {
      store: "posts",
      key: "id",
      fields: { id: "String", authorId: "String", title: "String" },
      relations: {
        author: {
          to: "User",
          cardinality: "N:1",
          on: { local: ["authorId"], target: ["id"] },
          onDelete: "cascade",
          // These tests build their stores by hand, without the foreign-key index.
          index: false,
        },
      },
    },
  },
});

describe("delete — cascade", () => {
  let db: IDBDatabase;
  let executor: TestExecutorWithTransaction;

  beforeEach(async () => {
    const name = nextDbName();
    db = await openTestDb(name);
    executor = new TestExecutorWithTransaction(createIDBRuntimeDriver(name).create());
  });
  afterEach(() => db.close());

  it("falls back to restrict for a contract emitted before actions moved to storage.foreignKeys", async () => {
    // Older versions stored actions in a `storage.relations` map, which the client no longer reads.
    const legacy = structuredClone(cascadeContract) as unknown as typeof cascadeContract & {
      domain: { namespaces: Record<string, { models: Record<string, { storage: Record<string, unknown> }> }> };
    };
    const post = legacy.domain.namespaces["unbound"]!.models["Post"]!;
    delete post.storage["foreignKeys"];
    post.storage["relations"] = { user: { onDelete: "cascade" } };
    const orm = idbOrm({ contract: legacy, executor });
    await orm["users"]!.create({ id: "u1", name: "Alice" } as never);
    await orm["posts"]!.create({ id: "p1", title: "Post 1", authorId: "u1" } as never);
    await expect(orm["users"]!.delete("u1" as never)).rejects.toThrow(/child records exist/);
    expect(await getAllRows(db, "posts")).toHaveLength(1);
  });

  it("deletes parent and all children in the same transaction", async () => {
    const orm = idbOrm({ contract: cascadeContract, executor });
    await orm["users"]!.create({ id: "u1", name: "Alice" } as never);
    await orm["posts"]!.create({ id: "p1", title: "Post 1", authorId: "u1" } as never);
    await orm["posts"]!.create({ id: "p2", title: "Post 2", authorId: "u1" } as never);
    await expect(orm["users"]!.delete("u1" as never)).resolves.toEqual({ id: "u1", name: "Alice" });
    expect(await getAllRows(db, "users")).toHaveLength(0);
    expect(await getAllRows(db, "posts")).toHaveLength(0);
  });

  it("only deletes children belonging to the deleted parent", async () => {
    const orm = idbOrm({ contract: cascadeContract, executor });
    await orm["users"]!.create({ id: "u1", name: "Alice" } as never);
    await orm["users"]!.create({ id: "u2", name: "Bob" } as never);
    await orm["posts"]!.create({ id: "p1", title: "Alice post", authorId: "u1" } as never);
    await orm["posts"]!.create({ id: "p2", title: "Bob post", authorId: "u2" } as never);
    await orm["users"]!.delete("u1" as never);
    expect(await getAllRows(db, "users")).toHaveLength(1);
    const posts = await getAllRows(db, "posts");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.["id"]).toBe("p2");
  });

  it("delete of nonexistent key throws P2025 before applying child actions", async () => {
    const orm = idbOrm({ contract: cascadeContract, executor });
    await orm["users"]!.create({ id: "u1", name: "Alice" } as never);
    await orm["posts"]!.create({ id: "p1", title: "Post", authorId: "u1" } as never);
    await expect(orm["users"]!.delete("ghost" as never)).rejects.toMatchObject({
      name: "PrismaClientKnownRequestError",
      code: "P2025",
      meta: { modelName: "User" },
    });
    expect(await getAllRows(db, "users")).toHaveLength(1);
    expect(await getAllRows(db, "posts")).toHaveLength(1);
  });

  it("honors onDelete stored on the FK-side relation", async () => {
    const orm = idbOrm({ contract: fkSideCascadeContract, executor });
    await orm["users"]!.create({ id: "u1", name: "Alice" } as never);
    await orm["posts"]!.create({ id: "p1", title: "Post", authorId: "u1" } as never);

    await orm["users"]!.delete("u1" as never);

    expect(await getAllRows(db, "users")).toHaveLength(0);
    expect(await getAllRows(db, "posts")).toHaveLength(0);
  });
});

// ── setNull ───────────────────────────────────────────────────────────────────

const setNullContract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    User: {
      store: "users",
      key: "id",
      fields: { id: "String", name: "String" },
      relations: {
        posts: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["authorId"] } },
      },
    },
    Post: {
      store: "posts",
      key: "id",
      fields: { id: "String", authorId: "String?", title: "String" },
      relations: {
        user: {
          to: "User",
          cardinality: "N:1",
          on: { local: ["authorId"], target: ["id"] },
          onDelete: "setNull",
          index: false,
        },
      },
    },
  },
});

describe("delete — setNull", () => {
  let db: IDBDatabase;
  let executor: TestExecutorWithTransaction;

  beforeEach(async () => {
    const name = nextDbName();
    db = await openTestDb(name);
    executor = new TestExecutorWithTransaction(createIDBRuntimeDriver(name).create());
  });
  afterEach(() => db.close());

  it("nulls FK on children and deletes parent", async () => {
    const orm = idbOrm({ contract: setNullContract, executor });
    await orm["users"]!.create({ id: "u1", name: "Alice" } as never);
    await orm["posts"]!.create({ id: "p1", title: "Post", authorId: "u1" } as never);
    await expect(orm["users"]!.delete("u1" as never)).resolves.toEqual({ id: "u1", name: "Alice" });
    expect(await getAllRows(db, "users")).toHaveLength(0);
    const posts = await getAllRows(db, "posts");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.["authorId"]).toBeNull();
  });
});

// ── noAction ──────────────────────────────────────────────────────────────────

const noActionContract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    User: {
      store: "users",
      key: "id",
      fields: { id: "String", name: "String" },
      relations: {
        posts: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["authorId"] } },
      },
    },
    Post: {
      store: "posts",
      key: "id",
      fields: { id: "String", authorId: "String", title: "String" },
      relations: {
        user: {
          to: "User",
          cardinality: "N:1",
          on: { local: ["authorId"], target: ["id"] },
          onDelete: "noAction",
          index: false,
        },
      },
    },
  },
});

describe("delete — noAction", () => {
  let db: IDBDatabase;
  let executor: TestExecutorWithTransaction;

  beforeEach(async () => {
    const name = nextDbName();
    db = await openTestDb(name);
    executor = new TestExecutorWithTransaction(createIDBRuntimeDriver(name).create());
  });
  afterEach(() => db.close());

  // Postgres rejects this delete for the same schema (NO ACTION only defers
  // the check), so the client must too, or a synced app diverges.
  it("behaves like restrict: refuses to delete a parent that has children", async () => {
    const orm = idbOrm({ contract: noActionContract, executor });
    await orm["users"]!.create({ id: "u1", name: "Alice" } as never);
    await orm["posts"]!.create({ id: "p1", title: "Post", authorId: "u1" } as never);
    await expect(orm["users"]!.delete("u1" as never)).rejects.toThrow(/child records exist/);
    expect(await getAllRows(db, "users")).toHaveLength(1);
    expect(await getAllRows(db, "posts")).toHaveLength(1);
  });
});

// ── setDefault ───────────────────────────────────────────────────────────────

const setDefaultContract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    User: {
      store: "users",
      key: "id",
      fields: { id: "String", name: "String" },
      relations: {
        posts: {
          to: "Post",
          cardinality: "1:N",
          on: { local: ["id"], target: ["authorId"] },
        },
      },
    },
    Post: {
      store: "posts",
      key: "id",
      fields: { id: "String", authorId: "String", title: "String" },
      fieldDefaults: { authorId: "system" },
      relations: {
        user: {
          to: "User",
          cardinality: "N:1",
          on: { local: ["authorId"], target: ["id"] },
          onDelete: "setDefault",
          index: false,
        },
      },
    },
  },
});

const setDefaultNoDefaultContract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    User: {
      store: "users",
      key: "id",
      fields: { id: "String", name: "String" },
      relations: {
        posts: {
          to: "Post",
          cardinality: "1:N",
          on: { local: ["id"], target: ["authorId"] },
        },
      },
    },
    Post: {
      store: "posts",
      key: "id",
      fields: { id: "String", authorId: "String?", title: "String" },
      // No default for authorId. It is optional because authoring refuses SetDefault
      // on a required foreign key without one.
      relations: {
        user: {
          to: "User",
          cardinality: "N:1",
          on: { local: ["authorId"], target: ["id"] },
          onDelete: "setDefault",
          index: false,
        },
      },
    },
  },
});

describe("delete — setDefault", () => {
  let db: IDBDatabase;
  let executor: TestExecutorWithTransaction;

  beforeEach(async () => {
    const name = nextDbName();
    db = await openTestDb(name);
    executor = new TestExecutorWithTransaction(createIDBRuntimeDriver(name).create());
  });
  afterEach(() => db.close());

  it("resets child FK fields to their declared literal default and deletes parent", async () => {
    const orm = idbOrm({ contract: setDefaultContract, executor });
    // The default value must reference a real row — same as SQL's `ON DELETE
    // SET DEFAULT` only being safe because the FK constraint re-checks the
    // new value transactionally. A "system" sentinel row is required here.
    await orm["users"]!.create({ id: "system", name: "System" } as never);
    await orm["users"]!.create({ id: "u1", name: "Alice" } as never);
    await orm["posts"]!.create({ id: "p1", title: "Post", authorId: "u1" } as never);
    await orm["users"]!.delete("u1" as never);
    expect(await getAllRows(db, "users")).toHaveLength(1);
    const posts = await getAllRows(db, "posts");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.["authorId"]).toBe("system");
  });

  it("throws when the default value does not reference an existing row", async () => {
    const orm = idbOrm({ contract: setDefaultContract, executor });
    await orm["users"]!.create({ id: "u1", name: "Alice" } as never);
    await orm["posts"]!.create({ id: "p1", title: "Post", authorId: "u1" } as never);
    // No "system" user exists — the delete must be rejected, not silently
    // write a dangling authorId.
    await expect(orm["users"]!.delete("u1" as never)).rejects.toThrow(
      /a referential action set .*, but no User with .* exists/
    );
    expect(await getAllRows(db, "users")).toHaveLength(1);
    const posts = await getAllRows(db, "posts");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.["authorId"]).toBe("u1");
  });

  it("throws when the target field has no declared default", async () => {
    const orm = idbOrm({ contract: setDefaultNoDefaultContract, executor });
    await orm["users"]!.create({ id: "u1", name: "Alice" } as never);
    await orm["posts"]!.create({ id: "p1", title: "Post", authorId: "u1" } as never);
    await expect(orm["users"]!.delete("u1" as never)).rejects.toThrow(/no default is registered/i);
  });
});

// ── scalar FK validation — compound (multi-field) ──────────────────────────────

/** A users store with the unique slug index that the onUpdate fixtures reference. */
const slugUsers = { keyPath: "id", unique: { bySlug: "slug" } };

/** A users store with the unique (orgId, id) index that the compound fixtures reference. */
const orgScopedUsers = { keyPath: "id", unique: { byOrgId: ["orgId", "id"] } };

const compoundFkContract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    User: {
      store: "users",
      key: "id",
      fields: { id: "String", orgId: "String", name: "String" },
      indexes: { byOrgId: { keyPath: ["orgId", "id"], unique: true } },
    },
    Post: {
      store: "posts",
      key: "id",
      fields: { id: "String", postOrgId: "String?", authorId: "String", title: "String" },
      relations: {
        author: {
          to: "User",
          cardinality: "N:1",
          on: { local: ["postOrgId", "authorId"], target: ["orgId", "id"] },
        },
      },
    },
  },
});

// Users are keyed by a compound primary key declared as [orgId, id]; the
// relation lists the same fields in the other order, so the parent check has
// to match the values by field, not by position.
const compoundPkParentContract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    User: { store: "users", key: ["orgId", "id"], fields: { orgId: "String", id: "String", name: "String" } },
    Post: {
      store: "posts",
      key: "id",
      fields: { id: "String", authorId: "String", authorOrgId: "String", title: "String" },
      relations: {
        author: { to: "User", cardinality: "N:1", on: { local: ["authorId", "authorOrgId"], target: ["id", "orgId"] } },
      },
    },
  },
});

describe("scalar FK validation — compound (multi-field)", () => {
  let db: IDBDatabase;
  let executor: TestExecutorWithTransaction;
  let orm: Record<string, LooseAccessor>;

  beforeEach(async () => {
    const name = nextDbName();
    db = await openTestDbWithStores(name, { users: orgScopedUsers, posts: "id" });
    executor = new TestExecutorWithTransaction(createIDBRuntimeDriver(name).create());
    orm = idbOrm({ contract: compoundFkContract, executor }) as unknown as Record<string, LooseAccessor>;
    await orm["users"]!.create({ id: "u1", orgId: "org-A", name: "Alice" });
    await orm["users"]!.create({ id: "u2", orgId: "org-B", name: "Bob" });
  });
  afterEach(() => db.close());

  it("accepts a create whose whole tuple matches one parent", async () => {
    await orm["posts"]!.create({ id: "p1", postOrgId: "org-A", authorId: "u1", title: "Post" });
    expect(await getAllRows(db, "posts")).toHaveLength(1);
  });

  // Each value matches *some* User (org-A is u1's, u2 is Bob), but no single
  // User has both. Checking the fields one at a time would let this through.
  it("rejects a tuple assembled from two different parents", async () => {
    await expect(orm["posts"]!.create({ id: "p1", postOrgId: "org-A", authorId: "u2", title: "Post" })).rejects.toThrow(
      /FK violation on relation 'author': no User with orgId='org-A', id='u2'/
    );
    expect(await getAllRows(db, "posts")).toHaveLength(0);
  });

  it("doesn't check a tuple with a null field, like SQL's MATCH SIMPLE", async () => {
    await orm["posts"]!.create({ id: "p1", postOrgId: null, authorId: "nobody", title: "Post" });
    expect(await getAllRows(db, "posts")).toHaveLength(1);
  });

  it("update: checks a partly-set key against the row's other key field", async () => {
    await orm["posts"]!.create({ id: "p1", postOrgId: "org-A", authorId: "u1", title: "Post" });
    // p1 stays in org-A, and u2 isn't in org-A.
    await expect(orm["posts"]!.where({ id: "p1" }).updateFirst({ authorId: "u2" })).rejects.toThrow(/FK violation/);
    expect((await getAllRows(db, "posts"))[0]?.["authorId"]).toBe("u1");
    // Moving both fields together is fine.
    await orm["posts"]!.where({ id: "p1" }).updateFirst({ authorId: "u2", postOrgId: "org-B" });
    expect((await getAllRows(db, "posts"))[0]?.["authorId"]).toBe("u2");
  });

  it("updateAll: checks each row's tuple and writes nothing if one fails", async () => {
    await orm["users"]!.create({ id: "u3", orgId: "org-A", name: "Carol" });
    await orm["posts"]!.create({ id: "p1", postOrgId: "org-A", authorId: "u1", title: "A" });
    await orm["posts"]!.create({ id: "p2", postOrgId: "org-B", authorId: "u2", title: "B" });
    // u3 is in org-A: fine for p1, a violation for p2.
    await expect(orm["posts"]!.where(all()).updateAll({ authorId: "u3" }).toArray()).rejects.toThrow(/FK violation/);
    expect((await getAllRows(db, "posts")).map((p) => p["authorId"]).sort()).toEqual(["u1", "u2"]);
  });

  it("checks the parent of a compound primary key declared in a different order", async () => {
    const name = nextDbName();
    const keyedDb = await openTestDbWithStores(name, { users: ["orgId", "id"], posts: "id" });
    const keyedExecutor = new TestExecutorWithTransaction(createIDBRuntimeDriver(name).create());
    const keyed = idbOrm({ contract: compoundPkParentContract, executor: keyedExecutor }) as unknown as Record<
      string,
      LooseAccessor
    >;
    try {
      await keyed["users"]!.create({ orgId: "org-A", id: "u1", name: "Alice" });
      await keyed["posts"]!.create({ id: "p1", authorId: "u1", authorOrgId: "org-A", title: "ok" });
      await expect(
        keyed["posts"]!.create({ id: "p2", authorId: "u1", authorOrgId: "org-B", title: "bad" })
      ).rejects.toThrow(/FK violation/);
      expect(await getAllRows(keyedDb, "posts")).toHaveLength(1);
    } finally {
      keyedDb.close();
    }
  });
});

const compoundSetDefaultContract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    User: {
      store: "users",
      key: "id",
      fields: { id: "String", orgId: "String", name: "String" },
      indexes: { byOrgId: { keyPath: ["orgId", "id"], unique: true } },
      relations: {
        posts: {
          to: "Post",
          cardinality: "1:N",
          on: { local: ["orgId", "id"], target: ["postOrgId", "authorId"] },
        },
      },
    },
    Post: {
      store: "posts",
      key: "id",
      fields: { id: "String", postOrgId: "String", authorId: "String", title: "String" },
      fieldDefaults: { postOrgId: "org-S", authorId: "system" },
      relations: {
        user: {
          to: "User",
          cardinality: "N:1",
          on: { local: ["postOrgId", "authorId"], target: ["orgId", "id"] },
          onDelete: "setDefault",
          index: false,
        },
      },
    },
  },
});

describe("delete — setDefault on a compound relation", () => {
  let db: IDBDatabase;
  let orm: Record<string, LooseAccessor & { delete(k: unknown): Promise<unknown> }>;

  beforeEach(async () => {
    const name = nextDbName();
    db = await openTestDbWithStores(name, { users: orgScopedUsers, posts: "id" });
    const executor = new TestExecutorWithTransaction(createIDBRuntimeDriver(name).create());
    orm = idbOrm({ contract: compoundSetDefaultContract, executor }) as unknown as typeof orm;
    await orm["users"]!.create({ id: "u1", orgId: "org-A", name: "Alice" });
    await orm["posts"]!.create({ id: "p1", postOrgId: "org-A", authorId: "u1", title: "Post" });
  });
  afterEach(() => db.close());

  it("re-points children at the default tuple when one parent matches all of it", async () => {
    await orm["users"]!.create({ id: "system", orgId: "org-S", name: "System" });
    await orm["users"]!.delete("u1");
    const post = (await getAllRows(db, "posts"))[0];
    expect([post?.["postOrgId"], post?.["authorId"]]).toEqual(["org-S", "system"]);
  });

  it("refuses when the default tuple matches no single parent", async () => {
    // A "system" user exists, but in the wrong org.
    await orm["users"]!.create({ id: "system", orgId: "org-X", name: "System" });
    await expect(orm["users"]!.delete("u1")).rejects.toThrow(/a referential action set .*, but no User with .* exists/);
    expect(await getAllRows(db, "users")).toHaveLength(2);
  });
});

describe("scalar FK validation — createAll and upsert", () => {
  let db: IDBDatabase;
  let orm: Record<string, LooseAccessor>;

  beforeEach(async () => {
    const name = nextDbName();
    db = await openTestDbWithStores(name, { users: orgScopedUsers, posts: "id" });
    const executor = new TestExecutorWithTransaction(createIDBRuntimeDriver(name).create());
    orm = idbOrm({ contract: compoundFkContract, executor }) as unknown as Record<string, LooseAccessor>;
    await orm["users"]!.create({ id: "u1", orgId: "org-A", name: "Alice" });
  });
  afterEach(() => db.close());

  it("createAll checks every row and writes none if one fails", async () => {
    const rows = [
      { id: "p1", postOrgId: "org-A", authorId: "u1", title: "ok" },
      { id: "p2", postOrgId: "org-A", authorId: "ghost", title: "bad" },
    ];
    await expect(orm["posts"]!.createAll(rows).toArray()).rejects.toThrow(/FK violation/);
    expect(await getAllRows(db, "posts")).toHaveLength(0);

    expect(await orm["posts"]!.createAll(rows.slice(0, 1)).toArray()).toHaveLength(1);
  });

  it("upsert checks the create branch", async () => {
    await expect(
      orm["posts"]!.upsert({
        where: { id: "p1" },
        create: { id: "p1", postOrgId: "org-A", authorId: "ghost", title: "bad" },
        update: {},
      })
    ).rejects.toThrow(/FK violation/);
    expect(await getAllRows(db, "posts")).toHaveLength(0);
  });

  it("upsert checks the update branch, using the existing row for a partly-set key", async () => {
    await orm["posts"]!.create({ id: "p1", postOrgId: "org-A", authorId: "u1", title: "ok" });
    await expect(
      orm["posts"]!.upsert({
        where: { id: "p1" },
        create: { id: "p1", postOrgId: "org-A", authorId: "u1", title: "ok" },
        update: { authorId: "ghost" },
      })
    ).rejects.toThrow(/FK violation/);
    expect((await getAllRows(db, "posts"))[0]?.["authorId"]).toBe("u1");
  });
});

// ── deleteAll with cascade ────────────────────────────────────────────────────

describe("deleteAll — cascade", () => {
  let db: IDBDatabase;
  let executor: TestExecutorWithTransaction;

  beforeEach(async () => {
    const name = nextDbName();
    db = await openTestDb(name);
    executor = new TestExecutorWithTransaction(createIDBRuntimeDriver(name).create());
  });
  afterEach(() => db.close());

  it("cascade-deletes children for every deleted parent", async () => {
    const orm = idbOrm({ contract: cascadeContract, executor });
    await orm["users"]!.create({ id: "u1", name: "Alice" } as never);
    await orm["users"]!.create({ id: "u2", name: "Bob" } as never);
    await orm["posts"]!.create({ id: "p1", title: "A post", authorId: "u1" } as never);
    await orm["posts"]!.create({ id: "p2", title: "B post", authorId: "u2" } as never);
    const deleted = await orm["users"]!.where(all()).deleteAll().toArray();
    expect(deleted).toHaveLength(2);
    expect(await getAllRows(db, "users")).toHaveLength(0);
    expect(await getAllRows(db, "posts")).toHaveLength(0);
  });

  it("deleteAll with a where filter only deletes matching parents and their children", async () => {
    const orm = idbOrm({ contract: cascadeContract, executor });
    await orm["users"]!.create({ id: "u1", name: "Alice" } as never);
    await orm["users"]!.create({ id: "u2", name: "Bob" } as never);
    await orm["posts"]!.create({ id: "p1", title: "A post", authorId: "u1" } as never);
    await orm["posts"]!.create({ id: "p2", title: "B post", authorId: "u2" } as never);
    await orm["users"]!.where({ id: "u1" } as never)
      .deleteAll()
      .toArray();
    expect(await getAllRows(db, "users")).toHaveLength(1);
    const posts = await getAllRows(db, "posts");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.["id"]).toBe("p2");
  });
});

// ── deleteAndCount with cascade ──────────────────────────────────────────────────

describe("deleteAndCount — cascade", () => {
  let db: IDBDatabase;
  let executor: TestExecutorWithTransaction;

  beforeEach(async () => {
    const name = nextDbName();
    db = await openTestDb(name);
    executor = new TestExecutorWithTransaction(createIDBRuntimeDriver(name).create());
  });
  afterEach(() => db.close());

  it("returns the count of deleted parents and cascades children", async () => {
    const orm = idbOrm({ contract: cascadeContract, executor });
    await orm["users"]!.create({ id: "u1", name: "Alice" } as never);
    await orm["users"]!.create({ id: "u2", name: "Bob" } as never);
    await orm["posts"]!.create({ id: "p1", title: "Post", authorId: "u1" } as never);
    const count = await orm["users"]!.where(all()).deleteAndCount();
    expect(count).toBe(2);
    expect(await getAllRows(db, "posts")).toHaveLength(0);
  });
});

// ── recursive (multi-hop) cascade ──────────────────────────────────────────────

const multiHopCascadeContract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    User: {
      store: "users",
      key: "id",
      fields: { id: "String", name: "String" },
      relations: {
        posts: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["authorId"] } },
      },
    },
    Post: {
      store: "posts",
      key: "id",
      fields: { id: "String", authorId: "String", title: "String" },
      relations: {
        user: {
          to: "User",
          cardinality: "N:1",
          on: { local: ["authorId"], target: ["id"] },
          onDelete: "cascade",
          index: false,
        },
        comments: {
          to: "Comment",
          cardinality: "1:N",
          on: { local: ["id"], target: ["postId"] },
        },
      },
    },
    Comment: {
      store: "comments",
      key: "id",
      fields: { id: "String", postId: "String", text: "String" },
      relations: {
        post: {
          to: "Post",
          cardinality: "N:1",
          on: { local: ["postId"], target: ["id"] },
          onDelete: "cascade",
          index: false,
        },
      },
    },
  },
});

describe("delete — recursive cascade (multi-hop)", () => {
  let db: IDBDatabase;
  let executor: TestExecutorWithTransaction;

  beforeEach(async () => {
    const name = nextDbName();
    db = await openTestDbWithStores(name, { users: "id", posts: "id", comments: "id" });
    executor = new TestExecutorWithTransaction(createIDBRuntimeDriver(name).create());
  });
  afterEach(() => db.close());

  it("cascades through a User -> Post -> Comment chain", async () => {
    const orm = idbOrm({ contract: multiHopCascadeContract, executor });
    await orm["users"]!.create({ id: "u1", name: "Alice" } as never);
    await orm["posts"]!.create({ id: "p1", title: "Post", authorId: "u1" } as never);
    await orm["comments"]!.create({ id: "c1", text: "Comment", postId: "p1" } as never);

    await orm["users"]!.delete("u1" as never);

    expect(await getAllRows(db, "users")).toHaveLength(0);
    expect(await getAllRows(db, "posts")).toHaveLength(0);
    expect(await getAllRows(db, "comments")).toHaveLength(0);
  });
});

const cascadeStopsAtLeafContract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    User: {
      store: "users",
      key: "id",
      fields: { id: "String", name: "String" },
      relations: {
        posts: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["authorId"] } },
      },
    },
    Post: {
      store: "posts",
      key: "id",
      fields: { id: "String", authorId: "String?", title: "String" },
      relations: {
        user: {
          to: "User",
          cardinality: "N:1",
          on: { local: ["authorId"], target: ["id"] },
          onDelete: "setNull",
          index: false,
        },
        comments: {
          to: "Comment",
          cardinality: "1:N",
          on: { local: ["id"], target: ["postId"] },
        },
      },
    },
    Comment: {
      store: "comments",
      key: "id",
      fields: { id: "String", postId: "String", text: "String" },
      relations: {
        post: {
          to: "Post",
          cardinality: "N:1",
          on: { local: ["postId"], target: ["id"] },
          onDelete: "cascade",
          index: false,
        },
      },
    },
  },
});

describe("delete — cascade stops at a setNull/setDefault leaf", () => {
  let db: IDBDatabase;
  let executor: TestExecutorWithTransaction;

  beforeEach(async () => {
    const name = nextDbName();
    db = await openTestDbWithStores(name, { users: "id", posts: "id", comments: "id" });
    executor = new TestExecutorWithTransaction(createIDBRuntimeDriver(name).create());
  });
  afterEach(() => db.close());

  it("does not cascade into a setNull child's own children, since that child row survives", async () => {
    const orm = idbOrm({ contract: cascadeStopsAtLeafContract, executor });
    await orm["users"]!.create({ id: "u1", name: "Alice" } as never);
    await orm["posts"]!.create({ id: "p1", title: "Post", authorId: "u1" } as never);
    await orm["comments"]!.create({ id: "c1", text: "Comment", postId: "p1" } as never);

    await orm["users"]!.delete("u1" as never);

    expect(await getAllRows(db, "users")).toHaveLength(0);
    const posts = await getAllRows(db, "posts");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.["authorId"]).toBeNull();
    // Post survived (only nulled), so its own cascade to Comment never fires.
    expect(await getAllRows(db, "comments")).toHaveLength(1);
  });
});

const cascadeRestrictInteractionContract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    User: {
      store: "users",
      key: "id",
      fields: { id: "String", name: "String" },
      relations: {
        posts: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["authorId"] } },
      },
    },
    Post: {
      store: "posts",
      key: "id",
      fields: { id: "String", authorId: "String", title: "String" },
      relations: {
        user: {
          to: "User",
          cardinality: "N:1",
          on: { local: ["authorId"], target: ["id"] },
          onDelete: "cascade",
          index: false,
        },
        comments: { to: "Comment", cardinality: "1:N", on: { local: ["id"], target: ["postId"] } },
      },
    },
    Comment: {
      store: "comments",
      key: "id",
      fields: { id: "String", postId: "String", text: "String" },
      relations: {
        // no onDelete → defaults to restrict
        post: { to: "Post", cardinality: "N:1", on: { local: ["postId"], target: ["id"] }, index: false },
      },
    },
  },
});

describe("delete — cascade + restrict interaction across hops", () => {
  let db: IDBDatabase;
  let executor: TestExecutorWithTransaction;

  beforeEach(async () => {
    const name = nextDbName();
    db = await openTestDbWithStores(name, { users: "id", posts: "id", comments: "id" });
    executor = new TestExecutorWithTransaction(createIDBRuntimeDriver(name).create());
  });
  afterEach(() => db.close());

  it("a restrict two hops down aborts the whole delete and rolls back every hop", async () => {
    const orm = idbOrm({ contract: cascadeRestrictInteractionContract, executor });
    await orm["users"]!.create({ id: "u1", name: "Alice" } as never);
    await orm["posts"]!.create({ id: "p1", title: "Post", authorId: "u1" } as never);
    await orm["comments"]!.create({ id: "c1", text: "Comment", postId: "p1" } as never);

    await expect(orm["users"]!.delete("u1" as never)).rejects.toThrow(/Cannot delete Post.*comments/i);

    expect(await getAllRows(db, "users")).toHaveLength(1);
    expect(await getAllRows(db, "posts")).toHaveLength(1);
    expect(await getAllRows(db, "comments")).toHaveLength(1);
  });
});

const selfReferentialCascadeContract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    Employee: {
      store: "employees",
      key: "id",
      fields: { id: "String", managerId: "String?", name: "String" },
      relations: {
        manager: {
          to: "Employee",
          cardinality: "N:1",
          on: { local: ["managerId"], target: ["id"] },
          onDelete: "cascade",
          onUpdate: "cascade",
          index: false,
        },
        reports: {
          to: "Employee",
          cardinality: "1:N",
          on: { local: ["id"], target: ["managerId"] },
        },
      },
    },
  },
});

describe("delete — cascade on a self-referential model", () => {
  let db: IDBDatabase;
  let executor: TestExecutorWithTransaction;

  beforeEach(async () => {
    const name = nextDbName();
    db = await openTestDbWithStores(name, { employees: "id" });
    executor = new TestExecutorWithTransaction(createIDBRuntimeDriver(name).create());
  });
  afterEach(() => db.close());

  it("cascades down a multi-level management chain", async () => {
    const orm = idbOrm({ contract: selfReferentialCascadeContract, executor });
    await orm["employees"]!.create({ id: "root", managerId: null, name: "Root" } as never);
    await orm["employees"]!.create({ id: "a", managerId: "root", name: "A" } as never);
    await orm["employees"]!.create({ id: "b", managerId: "a", name: "B" } as never);
    await orm["employees"]!.create({ id: "c", managerId: "b", name: "C" } as never);

    await orm["employees"]!.delete("root" as never);

    expect(await getAllRows(db, "employees")).toHaveLength(0);
  });

  it("terminates on a mutual-reference cycle instead of hanging or stack-overflowing", async () => {
    const orm = idbOrm({ contract: selfReferentialCascadeContract, executor });
    // x and y point at each other through the same self-relation.
    await orm["employees"]!.create({ id: "x", managerId: null, name: "X" } as never);
    await orm["employees"]!.create({ id: "y", managerId: "x", name: "Y" } as never);
    await orm["employees"]!.where({ id: "x" } as never).updateFirst({ managerId: "y" } as never);

    await orm["employees"]!.delete("x" as never);

    expect(await getAllRows(db, "employees")).toHaveLength(0);
  });
});

describe("deleteAll — recursive cascade with multiple independent trees", () => {
  let db: IDBDatabase;
  let executor: TestExecutorWithTransaction;

  beforeEach(async () => {
    const name = nextDbName();
    db = await openTestDbWithStores(name, { users: "id", posts: "id", comments: "id" });
    executor = new TestExecutorWithTransaction(createIDBRuntimeDriver(name).create());
  });
  afterEach(() => db.close());

  it("cascades each independent tree fully — the visited set must not be shared across top-level rows", async () => {
    const orm = idbOrm({ contract: multiHopCascadeContract, executor });
    await orm["users"]!.create({ id: "u1", name: "Alice" } as never);
    await orm["users"]!.create({ id: "u2", name: "Bob" } as never);
    await orm["posts"]!.create({ id: "p1", title: "Post 1", authorId: "u1" } as never);
    await orm["posts"]!.create({ id: "p2", title: "Post 2", authorId: "u2" } as never);
    await orm["comments"]!.create({ id: "c1", text: "Comment 1", postId: "p1" } as never);
    await orm["comments"]!.create({ id: "c2", text: "Comment 2", postId: "p2" } as never);

    const deleted = await orm["users"]!.where(all()).deleteAll().toArray();

    expect(deleted).toHaveLength(2);
    expect(await getAllRows(db, "users")).toHaveLength(0);
    expect(await getAllRows(db, "posts")).toHaveLength(0);
    expect(await getAllRows(db, "comments")).toHaveLength(0);
  });
});

// ── onUpdate ─────────────────────────────────────────────────────────────────
//
// Relations below target a non-key unique field (`slug`), not the model's
// own `@id` — IDB derives an object store's key from `keyPath` at `put()`
// time, so patching the `@id` field itself would silently insert a second
// record under the new key instead of renaming the existing one (a
// pre-existing IDB quirk, unrelated to onUpdate enforcement, out of scope
// here). Every fixture below sidesteps it by relating on `slug` instead.

const onUpdateCascadeContract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    User: {
      store: "users",
      key: "id",
      fields: { id: "String", slug: "String", name: "String" },
      indexes: { bySlug: { keyPath: "slug", unique: true } },
      relations: {
        posts: {
          to: "Post",
          cardinality: "1:N",
          on: { local: ["slug"], target: ["authorSlug"] },
        },
      },
    },
    Post: {
      store: "posts",
      key: "id",
      fields: { id: "String", authorSlug: "String", title: "String" },
      relations: {
        user: {
          to: "User",
          cardinality: "N:1",
          on: { local: ["authorSlug"], target: ["slug"] },
          onUpdate: "cascade",
          index: false,
        },
      },
    },
  },
});

describe("onUpdate — cascade", () => {
  let db: IDBDatabase;
  let executor: TestExecutorWithTransaction;

  beforeEach(async () => {
    const name = nextDbName();
    db = await openTestDbWithStores(name, { users: slugUsers, posts: "id" });
    executor = new TestExecutorWithTransaction(createIDBRuntimeDriver(name).create());
  });
  afterEach(() => db.close());

  it("propagates a changed referenced value to children", async () => {
    const orm = idbOrm({ contract: onUpdateCascadeContract, executor });
    await orm["users"]!.create({ id: "u1", slug: "alice", name: "Alice" } as never);
    await orm["posts"]!.create({ id: "p1", authorSlug: "alice", title: "Post" } as never);

    await orm["users"]!.where({ id: "u1" } as never).updateFirst({ slug: "alice2" } as never);

    const posts = await getAllRows(db, "posts");
    expect(posts[0]?.["authorSlug"]).toBe("alice2");
  });

  it("is a no-op when the patch sets the field to its existing value", async () => {
    const orm = idbOrm({ contract: onUpdateCascadeContract, executor });
    await orm["users"]!.create({ id: "u1", slug: "alice", name: "Alice" } as never);
    await orm["posts"]!.create({ id: "p1", authorSlug: "alice", title: "Post" } as never);

    await orm["users"]!.where({ id: "u1" } as never).updateFirst({ slug: "alice" } as never);

    const posts = await getAllRows(db, "posts");
    expect(posts[0]?.["authorSlug"]).toBe("alice");
  });

  it("is a no-op when the patch only touches an unrelated field", async () => {
    const orm = idbOrm({ contract: onUpdateCascadeContract, executor });
    await orm["users"]!.create({ id: "u1", slug: "alice", name: "Alice" } as never);
    await orm["posts"]!.create({ id: "p1", authorSlug: "alice", title: "Post" } as never);

    await orm["users"]!.where({ id: "u1" } as never).updateFirst({ name: "Alicia" } as never);

    const posts = await getAllRows(db, "posts");
    expect(posts[0]?.["authorSlug"]).toBe("alice");
    const users = await getAllRows(db, "users");
    expect(users[0]?.["name"]).toBe("Alicia");
  });
});

const onUpdateSetNullContract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    User: {
      store: "users",
      key: "id",
      fields: { id: "String", slug: "String", name: "String" },
      indexes: { bySlug: { keyPath: "slug", unique: true } },
      relations: {
        posts: {
          to: "Post",
          cardinality: "1:N",
          on: { local: ["slug"], target: ["authorSlug"] },
        },
      },
    },
    Post: {
      store: "posts",
      key: "id",
      fields: { id: "String", authorSlug: "String?", title: "String" },
      relations: {
        user: {
          to: "User",
          cardinality: "N:1",
          on: { local: ["authorSlug"], target: ["slug"] },
          onUpdate: "setNull",
          index: false,
        },
      },
    },
  },
});

describe("onUpdate — setNull", () => {
  let db: IDBDatabase;
  let executor: TestExecutorWithTransaction;

  beforeEach(async () => {
    const name = nextDbName();
    db = await openTestDbWithStores(name, { users: slugUsers, posts: "id" });
    executor = new TestExecutorWithTransaction(createIDBRuntimeDriver(name).create());
  });
  afterEach(() => db.close());

  it("nulls the child FK field instead of propagating the new value", async () => {
    const orm = idbOrm({ contract: onUpdateSetNullContract, executor });
    await orm["users"]!.create({ id: "u1", slug: "alice", name: "Alice" } as never);
    await orm["posts"]!.create({ id: "p1", authorSlug: "alice", title: "Post" } as never);

    await orm["users"]!.where({ id: "u1" } as never).updateFirst({ slug: "alice2" } as never);

    const posts = await getAllRows(db, "posts");
    expect(posts[0]?.["authorSlug"]).toBeNull();
  });
});

const onUpdateSetDefaultContract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    User: {
      store: "users",
      key: "id",
      fields: { id: "String", slug: "String", name: "String" },
      indexes: { bySlug: { keyPath: "slug", unique: true } },
      relations: {
        posts: {
          to: "Post",
          cardinality: "1:N",
          on: { local: ["slug"], target: ["authorSlug"] },
        },
      },
    },
    Post: {
      store: "posts",
      key: "id",
      fields: { id: "String", authorSlug: "String", title: "String" },
      fieldDefaults: { authorSlug: "system" },
      relations: {
        user: {
          to: "User",
          cardinality: "N:1",
          on: { local: ["authorSlug"], target: ["slug"] },
          onUpdate: "setDefault",
          index: false,
        },
      },
    },
  },
});

describe("onUpdate — setDefault", () => {
  let db: IDBDatabase;
  let executor: TestExecutorWithTransaction;

  beforeEach(async () => {
    const name = nextDbName();
    db = await openTestDbWithStores(name, { users: slugUsers, posts: "id" });
    executor = new TestExecutorWithTransaction(createIDBRuntimeDriver(name).create());
  });
  afterEach(() => db.close());

  it("resets the child FK field to its declared literal default", async () => {
    const orm = idbOrm({ contract: onUpdateSetDefaultContract, executor });
    // The default must reference a real row — see the equivalent onDelete test.
    await orm["users"]!.create({ id: "system", slug: "system", name: "System" } as never);
    await orm["users"]!.create({ id: "u1", slug: "alice", name: "Alice" } as never);
    await orm["posts"]!.create({ id: "p1", authorSlug: "alice", title: "Post" } as never);

    await orm["users"]!.where({ id: "u1" } as never).updateFirst({ slug: "alice2" } as never);

    const posts = await getAllRows(db, "posts");
    expect(posts[0]?.["authorSlug"]).toBe("system");
  });

  it("throws when the default value does not reference an existing row, rolling back the update", async () => {
    const orm = idbOrm({ contract: onUpdateSetDefaultContract, executor });
    await orm["users"]!.create({ id: "u1", slug: "alice", name: "Alice" } as never);
    await orm["posts"]!.create({ id: "p1", authorSlug: "alice", title: "Post" } as never);

    await expect(orm["users"]!.where({ id: "u1" } as never).updateFirst({ slug: "alice2" } as never)).rejects.toThrow(
      /a referential action set Post 'p1' to authorSlug='system', but no User with slug='system' exists/
    );

    const users = await getAllRows(db, "users");
    expect(users[0]?.["slug"]).toBe("alice");
    const posts = await getAllRows(db, "posts");
    expect(posts[0]?.["authorSlug"]).toBe("alice");
  });

  // The post references "system", which is also the default. Changing that
  // user's slug resets the post to the same "system", which no row holds
  // once the update is written, so Postgres rejects the update at once.
  it("does not accept the row's own pre-change value as satisfying the default", async () => {
    const orm = idbOrm({ contract: onUpdateSetDefaultContract, executor });
    await orm["users"]!.create({ id: "u1", slug: "system", name: "Coincidence" } as never);
    await orm["posts"]!.create({ id: "p1", authorSlug: "system", title: "Post" } as never);

    await expect(orm["users"]!.where({ id: "u1" } as never).updateFirst({ slug: "alice2" } as never)).rejects.toThrow(
      /Cannot update User 'u1': changing field\(s\) slug is blocked, because child records/
    );
    expect((await getAllRows(db, "users"))[0]?.["slug"]).toBe("system");
    expect((await getAllRows(db, "posts"))[0]?.["authorSlug"]).toBe("system");
  });

  it("updates a row that is the default's target when no child references it", async () => {
    const orm = idbOrm({ contract: onUpdateSetDefaultContract, executor });
    await orm["users"]!.create({ id: "u1", slug: "system", name: "Coincidence" } as never);
    await orm["users"]!.create({ id: "u2", slug: "alice", name: "Alice" } as never);
    await orm["posts"]!.create({ id: "p1", authorSlug: "alice", title: "Post" } as never);

    // No post references "system", so no default is written or checked.
    await orm["users"]!.where({ id: "u1" } as never).updateFirst({ slug: "alice2" } as never);

    expect((await getAllRows(db, "users")).find((u) => u["id"] === "u1")?.["slug"]).toBe("alice2");
    expect((await getAllRows(db, "posts"))[0]?.["authorSlug"]).toBe("alice");
  });
});

const onUpdateRestrictContract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    User: {
      store: "users",
      key: "id",
      fields: { id: "String", slug: "String", name: "String" },
      indexes: { bySlug: { keyPath: "slug", unique: true } },
      relations: {
        posts: {
          to: "Post",
          cardinality: "1:N",
          on: { local: ["slug"], target: ["authorSlug"] },
        },
      },
    },
    Post: {
      store: "posts",
      key: "id",
      fields: { id: "String", authorSlug: "String", title: "String" },
      relations: {
        user: {
          to: "User",
          cardinality: "N:1",
          on: { local: ["authorSlug"], target: ["slug"] },
          onUpdate: "restrict",
          index: false,
        },
      },
    },
  },
});

describe("onUpdate — restrict", () => {
  let db: IDBDatabase;
  let executor: TestExecutorWithTransaction;

  beforeEach(async () => {
    const name = nextDbName();
    db = await openTestDbWithStores(name, { users: slugUsers, posts: "id" });
    executor = new TestExecutorWithTransaction(createIDBRuntimeDriver(name).create());
  });
  afterEach(() => db.close());

  it("aborts the update when child records exist and rolls back", async () => {
    const orm = idbOrm({ contract: onUpdateRestrictContract, executor });
    await orm["users"]!.create({ id: "u1", slug: "alice", name: "Alice" } as never);
    await orm["posts"]!.create({ id: "p1", authorSlug: "alice", title: "Post" } as never);

    await expect(orm["users"]!.where({ id: "u1" } as never).updateFirst({ slug: "alice2" } as never)).rejects.toThrow(
      /Cannot update User.*child records on relation .posts. still reference.*foreign-key relation in Post/i
    );

    const users = await getAllRows(db, "users");
    expect(users[0]?.["slug"]).toBe("alice");
    const posts = await getAllRows(db, "posts");
    expect(posts[0]?.["authorSlug"]).toBe("alice");
  });

  it("aborts a nested update that changes a referenced field", async () => {
    const orm = idbOrm({ contract: onUpdateRestrictContract, executor });
    await orm["users"]!.create({ id: "u1", slug: "alice", name: "Alice" } as never);
    await orm["posts"]!.create({ id: "p1", authorSlug: "alice", title: "Post" } as never);

    await expect(
      orm["users"]!.where({ id: "u1" } as never).updateFirst({
        slug: "alice2",
        posts: (c: Mutator) => c.create([{ id: "p2", title: "New" }]),
      } as never)
    ).rejects.toThrow(/Cannot update User.*child records on relation .posts. still reference/i);

    expect((await getAllRows(db, "users"))[0]?.["slug"]).toBe("alice");
    expect((await getAllRows(db, "posts")).map((p) => p["id"])).toEqual(["p1"]);
  });

  it("succeeds when no child records exist", async () => {
    const orm = idbOrm({ contract: onUpdateRestrictContract, executor });
    await orm["users"]!.create({ id: "u1", slug: "alice", name: "Alice" } as never);

    await orm["users"]!.where({ id: "u1" } as never).updateFirst({ slug: "alice2" } as never);

    const users = await getAllRows(db, "users");
    expect(users[0]?.["slug"]).toBe("alice2");
  });
});

const onUpdateNoActionContract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    User: {
      store: "users",
      key: "id",
      fields: { id: "String", slug: "String", name: "String" },
      indexes: { bySlug: { keyPath: "slug", unique: true } },
      relations: {
        posts: {
          to: "Post",
          cardinality: "1:N",
          on: { local: ["slug"], target: ["authorSlug"] },
        },
      },
    },
    Post: {
      store: "posts",
      key: "id",
      fields: { id: "String", authorSlug: "String", title: "String" },
      relations: {
        user: {
          to: "User",
          cardinality: "N:1",
          on: { local: ["authorSlug"], target: ["slug"] },
          onUpdate: "noAction",
          index: false,
        },
      },
    },
  },
});

describe("onUpdate — noAction", () => {
  let db: IDBDatabase;
  let executor: TestExecutorWithTransaction;

  beforeEach(async () => {
    const name = nextDbName();
    db = await openTestDbWithStores(name, { users: slugUsers, posts: "id" });
    executor = new TestExecutorWithTransaction(createIDBRuntimeDriver(name).create());
  });
  afterEach(() => db.close());

  it("behaves like restrict: refuses to change a value children refer to", async () => {
    const orm = idbOrm({ contract: onUpdateNoActionContract, executor });
    await orm["users"]!.create({ id: "u1", slug: "alice", name: "Alice" } as never);
    await orm["posts"]!.create({ id: "p1", authorSlug: "alice", title: "Post" } as never);

    await expect(orm["users"]!.where({ id: "u1" } as never).updateFirst({ slug: "alice2" } as never)).rejects.toThrow(
      /is blocked, because child records/
    );

    expect((await getAllRows(db, "users"))[0]?.["slug"]).toBe("alice");
    expect((await getAllRows(db, "posts"))[0]?.["authorSlug"]).toBe("alice");
  });

  // Prisma 8 emits no ON UPDATE clause for an undeclared action, so Postgres
  // uses NO ACTION. The client's default must match.
  it("an undeclared onUpdate defaults to restrict", async () => {
    const undeclared = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: {
          store: "users",
          key: "id",
          fields: { id: "String", slug: "String", name: "String" },
          indexes: { bySlug: { keyPath: "slug", unique: true } },
          relations: { posts: { to: "Post", cardinality: "1:N", on: { local: ["slug"], target: ["authorSlug"] } } },
        },
        Post: {
          store: "posts",
          key: "id",
          fields: { id: "String", authorSlug: "String", title: "String" },
          relations: {
            user: { to: "User", cardinality: "N:1", on: { local: ["authorSlug"], target: ["slug"] }, index: false },
          },
        },
      },
    });
    const orm = idbOrm({ contract: undeclared, executor });
    await orm["users"]!.create({ id: "u1", slug: "alice", name: "Alice" } as never);
    await orm["posts"]!.create({ id: "p1", authorSlug: "alice", title: "Post" } as never);

    await expect(orm["users"]!.where({ id: "u1" } as never).updateFirst({ slug: "alice2" } as never)).rejects.toThrow(
      /is blocked, because child records/
    );
    // Changing a field no child refers to is still allowed.
    await orm["users"]!.where({ id: "u1" } as never).updateFirst({ name: "Alicia" } as never);
    expect((await getAllRows(db, "users"))[0]?.["name"]).toBe("Alicia");
  });
});

describe("onUpdate — updateAll / updateAndCount bulk", () => {
  let db: IDBDatabase;
  let executor: TestExecutorWithTransaction;

  beforeEach(async () => {
    const name = nextDbName();
    db = await openTestDbWithStores(name, { users: slugUsers, posts: "id" });
    executor = new TestExecutorWithTransaction(createIDBRuntimeDriver(name).create());
  });
  afterEach(() => db.close());

  it("cascades to each matched row's own children in one updateAll call", async () => {
    // The referenced key is (team, slug), so one constant `team` keeps every row unique.
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: {
          store: "users",
          key: "id",
          fields: { id: "String", team: "String", slug: "String" },
          indexes: { byTeamSlug: { keyPath: ["team", "slug"], unique: true } },
          relations: {
            posts: {
              to: "Post",
              cardinality: "1:N",
              on: { local: ["team", "slug"], target: ["authorTeam", "authorSlug"] },
            },
          },
        },
        Post: {
          store: "posts",
          key: "id",
          fields: { id: "String", authorTeam: "String", authorSlug: "String" },
          relations: {
            user: {
              to: "User",
              cardinality: "N:1",
              on: { local: ["authorTeam", "authorSlug"], target: ["team", "slug"] },
              onUpdate: "cascade",
              index: false,
            },
          },
        },
      },
    });
    const name = nextDbName();
    const teamDb = await openTestDbWithStores(name, {
      users: { keyPath: "id", unique: { byTeamSlug: ["team", "slug"] } },
      posts: "id",
    });
    const orm = idbOrm({ contract, executor: new TestExecutorWithTransaction(createIDBRuntimeDriver(name).create()) });
    try {
      await orm["users"]!.create({ id: "u1", team: "red", slug: "alice" } as never);
      await orm["users"]!.create({ id: "u2", team: "blue", slug: "bob" } as never);
      await orm["posts"]!.create({ id: "p1", authorTeam: "red", authorSlug: "alice" } as never);
      await orm["posts"]!.create({ id: "p2", authorTeam: "blue", authorSlug: "bob" } as never);

      const updated = await orm["users"]!.where(all())
        .updateAll({ team: "merged" } as never)
        .toArray();

      expect(updated).toHaveLength(2);
      const posts = await getAllRows(teamDb, "posts");
      expect(posts.map((p) => [p["authorTeam"], p["authorSlug"]])).toEqual([
        ["merged", "alice"],
        ["merged", "bob"],
      ]);
    } finally {
      teamDb.close();
    }
  });

  it("updateAndCount returns the count of updated rows and still cascades", async () => {
    const orm = idbOrm({ contract: onUpdateCascadeContract, executor });
    await orm["users"]!.create({ id: "u1", slug: "alice", name: "Alice" } as never);
    await orm["posts"]!.create({ id: "p1", authorSlug: "alice", title: "Post 1" } as never);

    const count = await orm["users"]!.where(all()).updateAndCount({ slug: "changed" } as never);

    expect(count).toBe(1);
    const posts = await getAllRows(db, "posts");
    expect(posts[0]?.["authorSlug"]).toBe("changed");
  });
});

describe("onUpdate — upsert update arm", () => {
  let db: IDBDatabase;
  let executor: TestExecutorWithTransaction;

  beforeEach(async () => {
    const name = nextDbName();
    db = await openTestDbWithStores(name, { users: slugUsers, posts: "id" });
    executor = new TestExecutorWithTransaction(createIDBRuntimeDriver(name).create());
  });
  afterEach(() => db.close());

  it("cascades when the update arm changes a referenced field", async () => {
    const orm = idbOrm({ contract: onUpdateCascadeContract, executor });
    await orm["users"]!.create({ id: "u1", slug: "alice", name: "Alice" } as never);
    await orm["posts"]!.create({ id: "p1", authorSlug: "alice", title: "Post" } as never);

    await orm["users"]!.upsert({
      where: { id: "u1" },
      create: { id: "u1", slug: "alice", name: "Alice" },
      update: { slug: "alice2" },
    } as never);

    const posts = await getAllRows(db, "posts");
    expect(posts[0]?.["authorSlug"]).toBe("alice2");
  });

  it("the create arm (no existing row) is unaffected by the onUpdate store-list union", async () => {
    const orm = idbOrm({ contract: onUpdateCascadeContract, executor });

    const created = await orm["users"]!.upsert({
      where: { id: "u1" },
      create: { id: "u1", slug: "alice", name: "Alice" },
      update: { slug: "alice2" },
    } as never);

    expect(created).toMatchObject({ id: "u1", slug: "alice", name: "Alice" });
  });
});

describe("onUpdate — parity between updateFirst() and upsert()'s update arm", () => {
  it("produce the same cascade result for identical input", async () => {
    const nameA = nextDbName();
    const dbA = await openTestDbWithStores(nameA, { users: slugUsers, posts: "id" });
    const executorA = new TestExecutorWithTransaction(createIDBRuntimeDriver(nameA).create());
    const ormA = idbOrm({ contract: onUpdateCascadeContract, executor: executorA });
    await ormA["users"]!.create({ id: "u1", slug: "alice", name: "Alice" } as never);
    await ormA["posts"]!.create({ id: "p1", authorSlug: "alice", title: "Post" } as never);
    await ormA["users"]!.where({ id: "u1" } as never).updateFirst({ slug: "alice2" } as never);

    const nameB = nextDbName();
    const dbB = await openTestDbWithStores(nameB, { users: slugUsers, posts: "id" });
    const executorB = new TestExecutorWithTransaction(createIDBRuntimeDriver(nameB).create());
    const ormB = idbOrm({ contract: onUpdateCascadeContract, executor: executorB });
    await ormB["users"]!.create({ id: "u1", slug: "alice", name: "Alice" } as never);
    await ormB["posts"]!.create({ id: "p1", authorSlug: "alice", title: "Post" } as never);
    await ormB["users"]!.upsert({
      where: { id: "u1" },
      create: { id: "u1", slug: "alice", name: "Alice" },
      update: { slug: "alice2" },
    } as never);

    const postsA = await getAllRows(dbA, "posts");
    const postsB = await getAllRows(dbB, "posts");
    expect(postsA[0]?.["authorSlug"]).toBe(postsB[0]?.["authorSlug"]);

    dbA.close();
    dbB.close();
  });
});

const onUpdateCompoundContract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    User: {
      store: "users",
      key: "id",
      fields: { id: "String", orgId: "String", name: "String" },
      indexes: { byOrgId: { keyPath: ["orgId", "id"], unique: true } },
      relations: {
        posts: {
          to: "Post",
          cardinality: "1:N",
          on: { local: ["orgId", "id"], target: ["postOrgId", "authorId"] },
        },
      },
    },
    Post: {
      store: "posts",
      key: "id",
      fields: { id: "String", postOrgId: "String", authorId: "String", title: "String" },
      relations: {
        user: {
          to: "User",
          cardinality: "N:1",
          on: { local: ["postOrgId", "authorId"], target: ["orgId", "id"] },
          onUpdate: "cascade",
          index: false,
        },
      },
    },
  },
});

describe("onUpdate — compound (multi-field) relation cascade", () => {
  let db: IDBDatabase;
  let executor: TestExecutorWithTransaction;

  beforeEach(async () => {
    const name = nextDbName();
    db = await openTestDbWithStores(name, { users: orgScopedUsers, posts: "id" });
    executor = new TestExecutorWithTransaction(createIDBRuntimeDriver(name).create());
  });
  afterEach(() => db.close());

  it("succeeds — unlike scalar-FK compound validation, both fields come from the same row so there's no cross-row ambiguity", async () => {
    const orm = idbOrm({ contract: onUpdateCompoundContract, executor });
    await orm["users"]!.create({ id: "u1", orgId: "org-A", name: "Alice" } as never);
    await orm["posts"]!.create({ id: "p1", postOrgId: "org-A", authorId: "u1", title: "Post" } as never);

    await orm["users"]!.where({ id: "u1" } as never).updateFirst({ orgId: "org-B" } as never);

    const posts = await getAllRows(db, "posts");
    expect(posts[0]?.["postOrgId"]).toBe("org-B");
    // The untouched half of the compound key is left alone.
    expect(posts[0]?.["authorId"]).toBe("u1");
  });
});

const onUpdateMultiHopContract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    User: {
      store: "users",
      key: "id",
      fields: { id: "String", slug: "String", name: "String" },
      indexes: { bySlug: { keyPath: "slug", unique: true } },
      relations: {
        posts: {
          to: "Post",
          cardinality: "1:N",
          on: { local: ["slug"], target: ["authorSlug"] },
        },
      },
    },
    Post: {
      store: "posts",
      key: "id",
      fields: { id: "String", authorSlug: "String", title: "String" },
      indexes: { byAuthorSlug: { keyPath: "authorSlug", unique: true } },
      relations: {
        user: {
          to: "User",
          cardinality: "N:1",
          on: { local: ["authorSlug"], target: ["slug"] },
          onUpdate: "cascade",
          index: false,
        },
        comments: {
          to: "Comment",
          cardinality: "1:N",
          on: { local: ["authorSlug"], target: ["postAuthorSlug"] },
        },
      },
    },
    Comment: {
      store: "comments",
      key: "id",
      fields: { id: "String", postAuthorSlug: "String", text: "String" },
      relations: {
        post: {
          to: "Post",
          cardinality: "N:1",
          on: { local: ["postAuthorSlug"], target: ["authorSlug"] },
          onUpdate: "cascade",
          index: false,
        },
      },
    },
  },
});

describe("onUpdate — multi-hop cascade (User -> Post -> Comment)", () => {
  let db: IDBDatabase;
  let executor: TestExecutorWithTransaction;

  beforeEach(async () => {
    const name = nextDbName();
    db = await openTestDbWithStores(name, {
      users: slugUsers,
      posts: { keyPath: "id", unique: { byAuthorSlug: "authorSlug" } },
      comments: "id",
    });
    executor = new TestExecutorWithTransaction(createIDBRuntimeDriver(name).create());
  });
  afterEach(() => db.close());

  it("propagates a changed value through two hops when the same field chains two relations", async () => {
    const orm = idbOrm({ contract: onUpdateMultiHopContract, executor });
    await orm["users"]!.create({ id: "u1", slug: "alice", name: "Alice" } as never);
    await orm["posts"]!.create({ id: "p1", authorSlug: "alice", title: "Post" } as never);
    await orm["comments"]!.create({ id: "c1", postAuthorSlug: "alice", text: "hi" } as never);

    await orm["users"]!.where({ id: "u1" } as never).updateFirst({ slug: "alice2" } as never);

    const posts = await getAllRows(db, "posts");
    expect(posts[0]?.["authorSlug"]).toBe("alice2");
    const comments = await getAllRows(db, "comments");
    expect(comments[0]?.["postAuthorSlug"]).toBe("alice2");
  });
});

describe("onUpdate — cascade on a self-referential model", () => {
  let db: IDBDatabase;
  let executor: TestExecutorWithTransaction;

  beforeEach(async () => {
    const name = nextDbName();
    db = await openTestDbWithStores(name, { employees: { keyPath: "id", unique: { bySlug: "slug" } } });
    executor = new TestExecutorWithTransaction(createIDBRuntimeDriver(name).create());
  });
  afterEach(() => db.close());

  // The child FK is changed by onUpdate before the parent's write runs.
  // Rejecting the parent key change must roll that child write back too.
  it("rolls back a self-referential cascade when the primary key change is rejected", async () => {
    const orm = idbOrm({ contract: selfReferentialCascadeContract, executor });
    await orm["employees"]!.create({ id: "root", managerId: null, name: "Root" } as never);
    await orm["employees"]!.create({ id: "a", managerId: "root", name: "A" } as never);

    await expect(
      orm["employees"]!.where({ id: "root" } as never).updateFirst({ id: "root2" } as never)
    ).rejects.toMatchObject({ code: "PRIMARY_KEY_CHANGE_UNSUPPORTED" });
    expect(await getAllRows(db, "employees")).toEqual([
      { id: "a", managerId: "root", name: "A" },
      { id: "root", managerId: null, name: "Root" },
    ]);
  });
  // Preserve the self-store enforcement regression using a mutable non-key reference.
  it("still cascades a changed non-key reference within the same store", async () => {
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        Employee: {
          store: "employees",
          key: "id",
          fields: { id: "String", slug: "String", managerSlug: "String?" },
          indexes: { bySlug: { keyPath: "slug", unique: true } },
          relations: {
            manager: {
              to: "Employee",
              cardinality: "N:1",
              on: { local: ["managerSlug"], target: ["slug"] },
              onUpdate: "cascade",
              index: false,
            },
            reports: {
              to: "Employee",
              cardinality: "1:N",
              on: { local: ["slug"], target: ["managerSlug"] },
            },
          },
        },
      },
    });
    const orm = idbOrm({ contract, executor });
    await orm["employees"]!.create({ id: "root", slug: "old", managerSlug: null } as never);
    await orm["employees"]!.create({ id: "a", slug: "child", managerSlug: "old" } as never);
    await orm["employees"]!.where({ id: "root" } as never).updateFirst({ slug: "new" } as never);
    expect(await getAllRows(db, "employees")).toEqual([
      { id: "a", slug: "child", managerSlug: "new" },
      { id: "root", slug: "new", managerSlug: null },
    ]);
  });
});

describe("upsert — requires a transaction-capable executor", () => {
  let db: IDBDatabase;
  let executor: BareTestExecutor;

  beforeEach(async () => {
    const name = nextDbName();
    db = await openTestDbWithStores(name, { users: slugUsers, posts: "id" });
    executor = new BareTestExecutor(createIDBRuntimeDriver(name).create());
  });
  afterEach(() => db.close());

  // upsert() used to keep a non-atomic two-step fallback for a bare
  // executor (no `.transaction()`), which could silently skip onUpdate
  // referential-action enforcement. That fallback is gone: upsert() now
  // requires transaction support unconditionally, matching
  // create/update/delete/updateAll/deleteAll.
  it("rejects unconditionally on a bare executor, regardless of the patch", async () => {
    const orm = idbOrm({ contract: onUpdateCascadeContract, executor });
    await orm["users"]!.create({ id: "u1", slug: "alice", name: "Alice" } as never);

    await expect(
      orm["users"]!.upsert({
        where: { id: "u1" },
        create: { id: "u1", slug: "alice", name: "Alice" },
        update: { name: "Alicia" },
      } as never)
    ).rejects.toThrow(/requires an executor with transaction support/i);
  });
});

// ── Foreign keys set by defaults and by nested writes ─────────────────────────

// Post.authorId defaults to "system" on create; Post.editorId is set to
// "system" on every update. Both are foreign keys to User.
const defaultedFkContract = (() => {
  const base = defineContract({
    family: idbFamilyPack,
    target: idbTargetPack,
    models: {
      User: {
        store: "users",
        key: "id",
        fields: { id: "String" },
        relations: {
          posts: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["authorId"] } },
        },
      },
      Post: {
        store: "posts",
        key: "id",
        fields: { id: "String", authorId: "String", editorId: "String?", title: "String?" },
        relations: {
          author: {
            to: "User",
            cardinality: "N:1",
            on: { local: ["authorId"], target: ["id"] },
          },
          editor: { to: "User", cardinality: "N:1", on: { local: ["editorId"], target: ["id"] } },
          comments: { to: "Comment", cardinality: "1:N", on: { local: ["id"], target: ["postId"] } },
        },
      },
      Comment: {
        store: "comments",
        key: "id",
        fields: { id: "String", postId: "String" },
        relations: {
          // These tests build their stores by hand, without the foreign-key index.
          post: { to: "Post", cardinality: "N:1", on: { local: ["postId"], target: ["id"] }, index: false },
        },
      },
    },
  });
  const literal = (value: string) => ({ kind: "generator" as const, id: "literal", params: { value } });
  return {
    ...base,
    execution: {
      mutations: {
        defaults: [
          { ref: { namespace: "unbound", entry: "posts", field: "authorId" }, onCreate: literal("system") },
          { ref: { namespace: "unbound", entry: "posts", field: "editorId" }, onUpdate: literal("system") },
        ],
      },
    },
  } as unknown as typeof base;
})();

type NestedAccessor = LooseAccessor & {
  where(w: Record<string, unknown>): {
    updateFirst(p: Record<string, unknown>): Promise<unknown>;
    updateAll(p: Record<string, unknown>): { toArray(): Promise<unknown[]> };
  };
};
type Mutator = { create(rows: Record<string, unknown>[]): unknown };

describe("scalar FK validation — values from defaults and nested writes", () => {
  let db: IDBDatabase;
  let orm: Record<string, NestedAccessor>;

  beforeEach(async () => {
    const name = nextDbName();
    db = await openTestDbWithStores(name, { users: "id", posts: "id", comments: "id" });
    const executor = new TestExecutorWithTransaction(createIDBRuntimeDriver(name).create());
    orm = idbOrm({ contract: defaultedFkContract, executor }) as unknown as Record<string, NestedAccessor>;
    await orm["users"]!.create({ id: "u1" });
  });
  afterEach(() => db.close());

  it("create: checks a foreign key filled in by a default", async () => {
    await expect(orm["posts"]!.create({ id: "p1", editorId: null, title: null })).rejects.toThrow(
      /FK violation on relation 'author'.*id='system'/
    );
    await orm["users"]!.create({ id: "system" });
    await orm["posts"]!.create({ id: "p1", editorId: null, title: null });
    expect((await getAllRows(db, "posts"))[0]?.["authorId"]).toBe("system");
  });

  it("createAll: checks a foreign key filled in by a default", async () => {
    await expect(
      orm["posts"]!.createAll([
        { id: "p1", authorId: "u1", editorId: null, title: null },
        { id: "p2", editorId: null, title: null },
      ]).toArray()
    ).rejects.toThrow(/FK violation on relation 'author'/);
    expect(await getAllRows(db, "posts")).toHaveLength(0);
  });

  it("upsert: checks a foreign key filled in by a default on either branch", async () => {
    await expect(
      orm["posts"]!.upsert({
        where: { id: "p1" },
        create: { id: "p1", editorId: null, title: null },
        update: {},
      })
    ).rejects.toThrow(/FK violation on relation 'author'/);
    await orm["posts"]!.create({ id: "p1", authorId: "u1", editorId: null, title: null });
    await expect(
      orm["posts"]!.upsert({
        where: { id: "p1" },
        create: { id: "p1", authorId: "u1", editorId: null, title: null },
        update: { title: "t" },
      })
    ).rejects.toThrow(/FK violation on relation 'editor'/);
  });

  it("update and updateAll: check a foreign key filled in by an onUpdate default", async () => {
    await orm["posts"]!.create({ id: "p1", authorId: "u1", editorId: null, title: null });
    await expect(orm["posts"]!.where({ id: "p1" }).updateFirst({ title: "t" })).rejects.toThrow(
      /FK violation on relation 'editor'/
    );
    await expect(orm["posts"]!.where(all()).updateAll({ title: "t" }).toArray()).rejects.toThrow(
      /FK violation on relation 'editor'/
    );
    await orm["users"]!.create({ id: "system" });
    await orm["posts"]!.where({ id: "p1" }).updateFirst({ title: "t" });
    expect((await getAllRows(db, "posts"))[0]?.["editorId"]).toBe("system");
  });

  it("nested create: checks the parent row's own foreign keys", async () => {
    await expect(
      orm["posts"]!.create({
        id: "p1",
        authorId: "ghost",
        editorId: null,
        title: null,
        comments: (c: Mutator) => c.create([{ id: "c1" }]),
      })
    ).rejects.toThrow(/FK violation on relation 'author'/);
    expect(await getAllRows(db, "posts")).toHaveLength(0);
    expect(await getAllRows(db, "comments")).toHaveLength(0);
  });

  it("nested update: checks foreign keys in the patch", async () => {
    await orm["users"]!.create({ id: "system" });
    await orm["posts"]!.create({ id: "p1", authorId: "u1", editorId: null, title: null });
    await expect(
      orm["posts"]!.where({ id: "p1" }).updateFirst({
        authorId: "ghost",
        comments: (c: Mutator) => c.create([{ id: "c1" }]),
      })
    ).rejects.toThrow(/FK violation on relation 'author'/);
    expect((await getAllRows(db, "posts"))[0]?.["authorId"]).toBe("u1");
    expect(await getAllRows(db, "comments")).toHaveLength(0);
  });

  it("nested update: refuses to change a referenced primary key", async () => {
    await orm["users"]!.create({ id: "system" });
    await orm["posts"]!.create({ id: "p1", authorId: "u1", editorId: null, title: null });
    await orm["comments"]!.create({ id: "c1", postId: "p1" });
    await expect(
      orm["posts"]!.where({ id: "p1" }).updateFirst({
        id: "p2",
        comments: (c: Mutator) => c.create([{ id: "c2" }]),
      })
    ).rejects.toThrow(/Cannot change the primary key/);
    expect((await getAllRows(db, "posts")).map((p) => p["id"])).toEqual(["p1"]);
  });
});

/** Opens a fresh DB with `stores`, and returns an ORM + the raw db. */
async function setup(contract: ReturnType<typeof defineContract>, stores: Parameters<typeof openTestDbWithStores>[1]) {
  const name = nextDbName();
  const db = await openTestDbWithStores(name, stores);
  const executor = new TestExecutorWithTransaction(createIDBRuntimeDriver(name).create());
  const orm = idbOrm({ contract, executor }) as unknown as Record<
    string,
    {
      create(d: unknown): Promise<unknown>;
      delete(k: unknown): Promise<unknown>;
      where(f: unknown): { updateFirst(p: unknown): Promise<unknown> };
    }
  >;
  return { db, orm };
}

// ── validateScalarFks: FK → primary key ───────────────────────────────────────

// ── DateTime-keyed parent: JS `===` vs IDB key equality ────────────────────────

describe("FK validation — Date-keyed parent", () => {
  const dateContract = defineContract({
    family: idbFamilyPack,
    target: idbTargetPack,
    models: {
      Period: {
        store: "periods",
        key: "startsAt",
        fields: { startsAt: "DateTime", label: "String" },
        relations: {
          entries: { to: "Entry", cardinality: "1:N", on: { local: ["startsAt"], target: ["periodStart"] } },
        },
      },
      Entry: {
        store: "entries",
        key: "id",
        fields: { id: "String", periodStart: "DateTime" },
        relations: {
          period: { to: "Period", cardinality: "N:1", on: { local: ["periodStart"], target: ["startsAt"] } },
        },
      },
    },
  });

  let db: IDBDatabase;
  let orm: Awaited<ReturnType<typeof setup>>["orm"];

  beforeEach(async () => {
    ({ db, orm } = await setup(dateContract, { periods: "startsAt", entries: "id" }));
    await orm["periods"]!.create({ startsAt: new Date("2026-01-01T00:00:00Z"), label: "Jan" });
  });
  afterEach(() => db.close());

  it("accepts an FK equal BY VALUE to an existing parent's Date key", async () => {
    // Two distinct-but-equal Date objects: JS `===` is false, IDB key equality is true.
    await orm["entries"]!.create({ id: "e1", periodStart: new Date("2026-01-01T00:00:00Z") });
    expect(await getAllRows(db, "entries")).toHaveLength(1);
  });

  it("still rejects a Date that matches no parent", async () => {
    await expect(orm["entries"]!.create({ id: "e1", periodStart: new Date("2027-01-01T00:00:00Z") })).rejects.toThrow(
      /FK violation on relation 'period'/
    );
  });
});

// ── Lookups that aren't a primary-key match ───────────────────────────────────

describe("FK validation — target isn't exactly the parent's primary key", () => {
  it("target field is NOT the parent's primary key", async () => {
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: {
          store: "users",
          key: "id",
          fields: { id: "String", email: "String" },
          indexes: { byEmail: { keyPath: "email", unique: true } },
          relations: { posts: { to: "Post", cardinality: "1:N", on: { local: ["email"], target: ["authorEmail"] } } },
        },
        Post: {
          store: "posts",
          key: "id",
          fields: { id: "String", authorEmail: "String" },
          relations: { author: { to: "User", cardinality: "N:1", on: { local: ["authorEmail"], target: ["email"] } } },
        },
      },
    });
    const { db, orm } = await setup(contract, { users: { keyPath: "id", unique: { byEmail: "email" } }, posts: "id" });
    await orm["users"]!.create({ id: "u1", email: "a@e.com" });
    await orm["posts"]!.create({ id: "p1", authorEmail: "a@e.com" });
    await expect(orm["posts"]!.create({ id: "p2", authorEmail: "nobody@e.com" })).rejects.toThrow(/FK violation/);
    db.close();
  });

  it("parent has a COMPOUND primary key, even when the FK targets one member of it", async () => {
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        Org: {
          store: "orgs",
          key: ["orgId", "region"],
          fields: { orgId: "String", region: "String" },
          indexes: { byOrgId: { keyPath: "orgId", unique: true } },
          relations: { members: { to: "Member", cardinality: "1:N", on: { local: ["orgId"], target: ["orgId"] } } },
        },
        Member: {
          store: "members",
          key: "id",
          fields: { id: "String", orgId: "String" },
          relations: { org: { to: "Org", cardinality: "N:1", on: { local: ["orgId"], target: ["orgId"] } } },
        },
      },
    });
    const { db, orm } = await setup(contract, {
      orgs: { keyPath: ["orgId", "region"], unique: { byOrgId: "orgId" } },
      members: "id",
    });
    await orm["orgs"]!.create({ orgId: "o1", region: "eu" });
    await orm["members"]!.create({ id: "m1", orgId: "o1" });
    await expect(orm["members"]!.create({ id: "m2", orgId: "nope" })).rejects.toThrow(/FK violation/);
    db.close();
  });

  it("rejects NaN before the FK lookup without an IndexedDB DataError", async () => {
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        Team: {
          store: "teams",
          key: "id",
          fields: { id: "Int" },
          relations: { members: { to: "Member", cardinality: "1:N", on: { local: ["id"], target: ["teamId"] } } },
        },
        Member: {
          store: "members",
          key: "id",
          fields: { id: "String", teamId: "Int" },
          relations: { team: { to: "Team", cardinality: "N:1", on: { local: ["teamId"], target: ["id"] } } },
        },
      },
    });
    const { db, orm } = await setup(contract, { teams: "id", members: "id" });
    await orm["teams"]!.create({ id: 1 });
    await expect(orm["members"]!.create({ id: "m1", teamId: Number.NaN })).rejects.toThrow(IdbRecordValidationError);
    await orm["members"]!.create({ id: "m2", teamId: 1 });
    db.close();
  });
});

// ── setDefault: parent-side validation ────────────────────────────────────────

describe("setDefault validation — default references the parent's primary key", () => {
  const contract = defineContract({
    family: idbFamilyPack,
    target: idbTargetPack,
    models: {
      User: {
        store: "users",
        key: "id",
        fields: { id: "String", name: "String" },
        relations: {
          posts: {
            to: "Post",
            cardinality: "1:N",
            on: { local: ["id"], target: ["authorId"] },
          },
        },
      },
      Post: {
        store: "posts",
        key: "id",
        fields: { id: "String", authorId: "String", title: "String" },
        fieldDefaults: { authorId: "system" },
        relations: {
          user: {
            to: "User",
            cardinality: "N:1",
            on: { local: ["authorId"], target: ["id"] },
            onDelete: "setDefault",
            index: false,
          },
        },
      },
    },
  });

  let db: IDBDatabase;
  let orm: Awaited<ReturnType<typeof setup>>["orm"];

  beforeEach(async () => {
    ({ db, orm } = await setup(contract, { users: "id", posts: "id" }));
  });
  afterEach(() => db.close());

  it("passes when the default points at a real parent row", async () => {
    await orm["users"]!.create({ id: "system", name: "System" });
    await orm["users"]!.create({ id: "u1", name: "Alice" });
    await orm["posts"]!.create({ id: "p1", title: "x", authorId: "u1" });
    await orm["users"]!.delete("u1");
    expect((await getAllRows(db, "posts"))[0]!["authorId"]).toBe("system");
  });

  it("throws when the default points at no row", async () => {
    await orm["users"]!.create({ id: "u1", name: "Alice" });
    await orm["posts"]!.create({ id: "p1", title: "x", authorId: "u1" });
    await expect(orm["users"]!.delete("u1")).rejects.toThrow(/a referential action set .*, but no User with .* exists/);
    expect((await getAllRows(db, "posts"))[0]!["authorId"]).toBe("u1");
    expect(await getAllRows(db, "users")).toHaveLength(1);
  });

  it("self-exclusion: the row being deleted can't satisfy its own default", async () => {
    // Deleting "system" would reset p1.authorId to "system" — the very row going away.
    await orm["users"]!.create({ id: "system", name: "System" });
    await orm["posts"]!.create({ id: "p1", title: "x", authorId: "system" });
    await expect(orm["users"]!.delete("system")).rejects.toThrow(/Cannot delete User .system.: child records exist/);
    expect(await getAllRows(db, "users")).toHaveLength(1);
  });
});

// ── restrict on a shared-primary-key 1:1 ──────────────────────────────────────

describe("restrict — shared-primary-key 1:1 (child's own PK is the FK)", () => {
  const contract = defineContract({
    family: idbFamilyPack,
    target: idbTargetPack,
    models: {
      User: {
        store: "users",
        key: "id",
        fields: { id: "String", name: "String" },
        relations: { profile: { to: "Profile", cardinality: "1:1", on: { local: ["id"], target: ["userId"] } } },
      },
      Profile: {
        store: "profiles",
        key: "userId",
        fields: { userId: "String", bio: "String" },
        relations: { user: { to: "User", cardinality: "N:1", on: { local: ["userId"], target: ["id"] } } },
      },
    },
  });

  let db: IDBDatabase;
  let orm: Awaited<ReturnType<typeof setup>>["orm"];

  beforeEach(async () => {
    ({ db, orm } = await setup(contract, { users: "id", profiles: "userId" }));
    await orm["users"]!.create({ id: "u1", name: "Alice" });
    await orm["users"]!.create({ id: "u2", name: "Bob" });
    await orm["profiles"]!.create({ userId: "u1", bio: "hi" });
  });
  afterEach(() => db.close());

  it("blocks deleting a parent whose profile exists", async () => {
    await expect(orm["users"]!.delete("u1")).rejects.toThrow(/Cannot delete User.*child records/);
    expect(await getAllRows(db, "users")).toHaveLength(2);
  });

  it("allows deleting a parent with no profile", async () => {
    await orm["users"]!.delete("u2");
    expect(await getAllRows(db, "users")).toHaveLength(1);
  });
});

// ── restrict and cascade on a 1:N ─────────────────────────────────────────────

// ── restrict with a null referenced value ─────────────────────────────────────

// A child row with a null foreign-key field references no parent (SQL's
// MATCH SIMPLE), so a parent whose referenced field is null has no children,
// however many unrelated children carry null foreign keys.
describe("referential actions — null in the parent's referenced fields", () => {
  type Action = "restrict" | "cascade" | "setNull" | "setDefault";
  function contractFor(action: Action) {
    return defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        Org: {
          store: "orgs",
          key: "id",
          fields: { id: "String", orgId: "String?", handle: "String?" },
          indexes: { byOrgHandle: { keyPath: ["orgId", "handle"], unique: true } },
          relations: {
            members: {
              to: "Member",
              cardinality: "1:N",
              on: { local: ["orgId", "handle"], target: ["memberOrgId", "memberHandle"] },
            },
          },
        },
        Member: {
          store: "members",
          key: "id",
          fields: { id: "String", memberOrgId: "String?", memberHandle: "String?" },
          // SetDefault would point a member at the "full" org.
          fieldDefaults: { memberOrgId: "A", memberHandle: "h" },
          relations: {
            org: {
              to: "Org",
              cardinality: "N:1",
              on: { local: ["memberOrgId", "memberHandle"], target: ["orgId", "handle"] },
              onDelete: action,
              onUpdate: action,
              index: false,
            },
          },
        },
      },
    });
  }

  async function seed(action: Action = "restrict") {
    const { db, orm } = await setup(contractFor(action), {
      orgs: { keyPath: "id", unique: { byOrgHandle: ["orgId", "handle"] } },
      members: "id",
    });
    // Org rows: one fully set, one with a partly null tuple, one fully null.
    await orm["orgs"]!.create({ id: "full", orgId: "A", handle: "h" });
    await orm["orgs"]!.create({ id: "partial", orgId: "A", handle: null });
    await orm["orgs"]!.create({ id: "empty", orgId: null, handle: null });
    // Members with null foreign keys match none of the orgs above.
    await orm["members"]!.create({ id: "m-partial", memberOrgId: "A", memberHandle: null });
    await orm["members"]!.create({ id: "m-empty", memberOrgId: null, memberHandle: null });
    return { db, orm, members: await getAllRows(db, "members") };
  }

  // SetNull on the fully null parent is left out: rewriting nulls with nulls leaves the rows as they were.
  it.each(
    (["cascade", "setNull", "setDefault"] as const).flatMap((action) =>
      (["partial", "empty"] as const)
        .filter((parent) => action !== "setNull" || parent !== "empty")
        .flatMap((parent) => (["delete", "update"] as const).map((operation) => [action, operation, parent] as const))
    )
  )("%s on %s of the %s parent leaves rows with null foreign keys alone", async (action, operation, parent) => {
    const { db, orm, members } = await seed(action);
    try {
      if (operation === "delete") {
        await orm["orgs"]!.delete(parent);
      } else {
        await orm["orgs"]!.where({ id: parent }).updateFirst({ handle: "h2" });
      }
      expect(await getAllRows(db, "members")).toEqual(members);
    } finally {
      db.close();
    }
  });

  it.each([false, true])("disconnect: ignores a partly null parent key (with criteria: %s)", async (withFilter) => {
    const { db, orm, members } = await seed();
    try {
      await orm["orgs"]!.where({ id: "partial" }).updateFirst({
        members: (rel: { disconnect(criteria?: { id: string }[]): unknown }) =>
          withFilter ? rel.disconnect([{ id: "m-partial" }]) : rel.disconnect(),
      });
      expect(await getAllRows(db, "members")).toEqual(members);
    } finally {
      db.close();
    }
  });

  it("delete: removes a parent with a partly null tuple and leaves the children alone", async () => {
    const { db, orm, members } = await seed();
    await orm["orgs"]!.delete("partial");
    expect((await getAllRows(db, "orgs")).map((o) => o["id"]).sort()).toEqual(["empty", "full"]);
    expect(await getAllRows(db, "members")).toEqual(members);
    db.close();
  });

  it("delete: removes a parent whose whole tuple is null and leaves the children alone", async () => {
    const { db, orm, members } = await seed();
    await orm["orgs"]!.delete("empty");
    expect((await getAllRows(db, "orgs")).map((o) => o["id"]).sort()).toEqual(["full", "partial"]);
    expect(await getAllRows(db, "members")).toEqual(members);
    db.close();
  });

  it("delete: still restricts a parent whose whole tuple matches a child", async () => {
    const { db, orm, members } = await seed();
    await orm["members"]!.create({ id: "m-full", memberOrgId: "A", memberHandle: "h" });
    await expect(orm["orgs"]!.delete("full")).rejects.toThrow(/Cannot delete Org/);
    expect(await getAllRows(db, "orgs")).toHaveLength(3);
    expect(await getAllRows(db, "members")).toHaveLength(members.length + 1);
    db.close();
  });

  it("update: changes a field of a partly null tuple and leaves the children alone", async () => {
    const { db, orm, members } = await seed();
    await orm["orgs"]!.where({ id: "partial" }).updateFirst({ handle: "h2" });
    expect((await getAllRows(db, "orgs")).find((o) => o["id"] === "partial")?.["handle"]).toBe("h2");
    expect(await getAllRows(db, "members")).toEqual(members);
    db.close();
  });

  it("update: changes a field of a whole-null tuple and leaves the children alone", async () => {
    const { db, orm, members } = await seed();
    await orm["orgs"]!.where({ id: "empty" }).updateFirst({ orgId: "B" });
    expect((await getAllRows(db, "orgs")).find((o) => o["id"] === "empty")?.["orgId"]).toBe("B");
    expect(await getAllRows(db, "members")).toEqual(members);
    db.close();
  });

  it("update: still restricts a change to a tuple that a child references", async () => {
    const { db, orm } = await seed();
    await orm["members"]!.create({ id: "m-full", memberOrgId: "A", memberHandle: "h" });
    await expect(orm["orgs"]!.where({ id: "full" }).updateFirst({ handle: "h2" })).rejects.toThrow(/Cannot update Org/);
    expect((await getAllRows(db, "orgs")).find((o) => o["id"] === "full")?.["handle"]).toBe("h");
    db.close();
  });
});
