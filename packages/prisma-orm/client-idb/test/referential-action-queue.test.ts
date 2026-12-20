/**
 * Referential actions follow Postgres's per-statement queue: a delete or
 * update queues each row's foreign-key actions, runs them in constraint order
 * (child tables by name, then foreign keys in declaration order), and queues
 * the actions of the rows a cascade reaches at the end.
 *
 * Each case notes what Postgres does with the same schema.
 */
import "fake-indexeddb/auto";
import { afterEach, describe, expect, it } from "vitest";
import { AsyncIterableResult } from "@prisma/orm-framework/components/runtime";
import { defineContract, gen } from "@prisma-idb/family-idb/contract-ts";
import idbFamilyPack from "@prisma-idb/family-idb/pack";
import idbTargetPack from "@prisma-idb/target-idb/pack";
import {
  createIDBRuntimeDriver,
  type IdbAtomicPlan,
  type IdbRuntimeDriverInstance,
  type IdbTransactionScope,
} from "@prisma-idb/driver-idb/runtime";
import type { IdbQueryPlan } from "@prisma-idb/adapter-idb/runtime";
import { idbOrm } from "../src/exports/orm";
import type { IdbQueryExecutor, IdbQueryExecutorWithTransaction } from "../src/exports/orm";

/** Records every write a transaction scope runs, in order, as `store:kind:key`. */
class RecordingExecutor implements IdbQueryExecutor, IdbQueryExecutorWithTransaction {
  readonly writes: string[] = [];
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
  async transaction(storeNames: string[], mode?: IDBTransactionMode): Promise<IdbTransactionScope> {
    const scope = await this.#driver.transaction(storeNames, mode);
    const writes = this.writes;
    return {
      execute(plan: IdbAtomicPlan) {
        if (plan.kind === "delete" || plan.kind === "update") {
          writes.push(`${plan.storeName}:${plan.kind}:${String(plan.key)}`);
        }
        return scope.execute(plan);
      },
      commit: () => scope.commit(),
      rollback: () => scope.rollback(),
    };
  }
}

let dbCounter = 0;

type StoreSpecs = Record<
  string,
  { keyPath: string | string[]; indexes?: Record<string, { keyPath: string | string[]; unique?: boolean }> }
>;

/** Opens a database with every store and index `contract` declares. */
function openDb(name: string, contract: { storage: { stores: object } }): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => {
      for (const [storeName, spec] of Object.entries(contract.storage.stores as StoreSpecs)) {
        const store = req.result.createObjectStore(storeName, { keyPath: spec.keyPath });
        for (const [indexName, index] of Object.entries(spec.indexes ?? {})) {
          store.createIndex(indexName, index.keyPath, { unique: index.unique ?? false });
        }
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function getAllRows(db: IDBDatabase, storeName: string): Promise<Record<string, unknown>[]> {
  return new Promise((resolve, reject) => {
    const req = db.transaction([storeName], "readonly").objectStore(storeName).getAll();
    req.onsuccess = () => resolve(req.result as Record<string, unknown>[]);
    req.onerror = () => reject(req.error);
  });
}

type Loose = {
  create(d: Record<string, unknown>): Promise<unknown>;
  delete(key: unknown): Promise<unknown>;
  where(w: Record<string, unknown>): {
    update(p: Record<string, unknown>): Promise<unknown>;
    deleteAll(): { toArray(): Promise<unknown[]> };
  };
  deleteAll(): { toArray(): Promise<unknown[]> };
  updateAll(p: Record<string, unknown>): { toArray(): Promise<unknown[]> };
};

/** Opens a fresh database and an ORM over `contract`. */
async function setup(contract: { storage: { stores: object } }) {
  const name = `referential-action-queue-${++dbCounter}`;
  const db = await openDb(name, contract);
  const executor = new RecordingExecutor(createIDBRuntimeDriver(name).create());
  const orm = idbOrm({ contract: contract as never, executor }) as unknown as Record<string, Loose>;
  return { db, executor, orm };
}

let db: IDBDatabase | undefined;
afterEach(() => db?.close());

// ── Deep cascades ─────────────────────────────────────────────────────────────

/**
 * users ← posts (cascade) ← comments (cascade), and comments → users with
 * the default action. The comment's own reference to the user is checked
 * before the cascade through the post reaches the comment, whichever table
 * sorts first, so Postgres rejects the delete.
 */
function blogContract(commentStore: string) {
  return defineContract({
    family: idbFamilyPack,
    target: idbTargetPack,
    models: {
      User: {
        store: "users",
        key: "id",
        fields: { id: "String" },
        relations: {
          posts: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["authorId"] } },
          comments: { to: "Comment", cardinality: "1:N", on: { local: ["id"], target: ["userId"] } },
        },
      },
      Post: {
        store: "posts",
        key: "id",
        fields: { id: "String", authorId: "String" },
        relations: {
          author: { to: "User", cardinality: "N:1", on: { local: ["authorId"], target: ["id"] }, onDelete: "cascade" },
          comments: { to: "Comment", cardinality: "1:N", on: { local: ["id"], target: ["postId"] } },
        },
      },
      Comment: {
        store: commentStore,
        key: "id",
        fields: { id: "String", postId: "String", userId: "String" },
        relations: {
          post: { to: "Post", cardinality: "N:1", on: { local: ["postId"], target: ["id"] }, onDelete: "cascade" },
          user: { to: "User", cardinality: "N:1", on: { local: ["userId"], target: ["id"] } },
        },
      },
    },
  });
}

describe("deep cascades", () => {
  it.each([
    ["comments table sorts first", "comments"],
    ["posts table sorts first", "zcomments"],
  ])("rejects a cascade that reaches a row another reference still blocks (%s)", async (_label, commentStore) => {
    const env = await setup(blogContract(commentStore));
    db = env.db;
    const { orm } = env;
    await orm["users"]!.create({ id: "u1" });
    await orm["posts"]!.create({ id: "p1", authorId: "u1" });
    await orm[commentStore]!.create({ id: "c1", postId: "p1", userId: "u1" });

    await expect(orm["users"]!.delete("u1")).rejects.toThrow(/Cannot delete User 'u1'.*'comments'/);
    expect(await getAllRows(env.db, "users")).toHaveLength(1);
    expect(await getAllRows(env.db, "posts")).toHaveLength(1);
    expect(await getAllRows(env.db, commentStore)).toHaveLength(1);
  });

  /**
   * projects ← boards (cascade) ← cards (default action on the board), and
   * cards → projects (cascade). Postgres deletes the boards, then the cards
   * through their project, and only then checks the cards' boards, which no
   * card references any more. Visiting each board's children before the
   * project's other references would reject the delete.
   */
  it("passes a check that a cascade queued earlier has already satisfied", async () => {
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        Project: {
          store: "projects",
          key: "id",
          fields: { id: "String" },
          relations: {
            boards: { to: "Board", cardinality: "1:N", on: { local: ["id"], target: ["projectId"] } },
            cards: { to: "Card", cardinality: "1:N", on: { local: ["id"], target: ["projectId"] } },
          },
        },
        Board: {
          store: "boards",
          key: "id",
          fields: { id: "String", projectId: "String" },
          relations: {
            project: {
              to: "Project",
              cardinality: "N:1",
              on: { local: ["projectId"], target: ["id"] },
              onDelete: "cascade",
            },
            cards: { to: "Card", cardinality: "1:N", on: { local: ["id"], target: ["boardId"] } },
          },
        },
        Card: {
          store: "cards",
          key: "id",
          fields: { id: "String", boardId: "String", projectId: "String" },
          relations: {
            board: { to: "Board", cardinality: "N:1", on: { local: ["boardId"], target: ["id"] } },
            project: {
              to: "Project",
              cardinality: "N:1",
              on: { local: ["projectId"], target: ["id"] },
              onDelete: "cascade",
            },
          },
        },
      },
    });
    const env = await setup(contract);
    db = env.db;
    const { orm } = env;
    await orm["projects"]!.create({ id: "pr1" });
    await orm["boards"]!.create({ id: "b1", projectId: "pr1" });
    await orm["cards"]!.create({ id: "c1", boardId: "b1", projectId: "pr1" });

    await orm["projects"]!.delete("pr1");

    expect(await getAllRows(env.db, "projects")).toEqual([]);
    expect(await getAllRows(env.db, "boards")).toEqual([]);
    expect(await getAllRows(env.db, "cards")).toEqual([]);
  });
});

// ── Constraint order ──────────────────────────────────────────────────────────

/**
 * Comment has two foreign keys to User. A cascade through one removes the
 * comment before the other one checks it only when the cascade is declared
 * first, as Postgres creates the constraints in declaration order.
 */
function twoReferenceContract(cascadeFirst: boolean) {
  const writer = {
    to: "User",
    cardinality: "N:1",
    on: { local: ["writerId"], target: ["id"] },
    onDelete: "cascade",
  } as const;
  const reviewer = { to: "User", cardinality: "N:1", on: { local: ["reviewerId"], target: ["id"] } } as const;
  return defineContract({
    family: idbFamilyPack,
    target: idbTargetPack,
    models: {
      User: {
        store: "users",
        key: "id",
        fields: { id: "String" },
        relations: {
          written: { to: "Comment", cardinality: "1:N", on: { local: ["id"], target: ["writerId"] } },
          reviewed: { to: "Comment", cardinality: "1:N", on: { local: ["id"], target: ["reviewerId"] } },
        },
      },
      Comment: {
        store: "comments",
        key: "id",
        fields: { id: "String", writerId: "String", reviewerId: "String" },
        relations: cascadeFirst ? { writer, reviewer } : { reviewer, writer },
      },
    },
  });
}

describe("constraint order", () => {
  it("runs a cascade declared before a check first", async () => {
    const env = await setup(twoReferenceContract(true));
    db = env.db;
    await env.orm["users"]!.create({ id: "u1" });
    await env.orm["comments"]!.create({ id: "c1", writerId: "u1", reviewerId: "u1" });

    await env.orm["users"]!.delete("u1");

    expect(await getAllRows(env.db, "comments")).toEqual([]);
  });

  it("runs a check declared before a cascade first", async () => {
    const env = await setup(twoReferenceContract(false));
    db = env.db;
    await env.orm["users"]!.create({ id: "u1" });
    await env.orm["comments"]!.create({ id: "c1", writerId: "u1", reviewerId: "u1" });

    await expect(env.orm["users"]!.delete("u1")).rejects.toThrow(/relation 'reviewed'/);
    expect(await getAllRows(env.db, "comments")).toHaveLength(1);
  });

  /**
   * Two child tables block the delete. The error names the one whose
   * Postgres table sorts first. Model `Note` keeps its derived store name,
   * so its table is `Note`; `Comment` maps to the store `bcomments`, which is
   * also its table name. `Note` sorts before `bcomments`, though the store
   * `bcomments` sorts before `note`.
   */
  it("orders child tables by their Postgres table name", async () => {
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: {
          store: "users",
          key: "id",
          fields: { id: "String" },
          relations: {
            comments: { to: "Comment", cardinality: "1:N", on: { local: ["id"], target: ["userId"] } },
            notes: { to: "Note", cardinality: "1:N", on: { local: ["id"], target: ["userId"] } },
          },
        },
        Comment: {
          store: "bcomments",
          key: "id",
          fields: { id: "String", userId: "String" },
          relations: { user: { to: "User", cardinality: "N:1", on: { local: ["userId"], target: ["id"] } } },
        },
        Note: {
          store: "note",
          key: "id",
          fields: { id: "String", userId: "String" },
          relations: { user: { to: "User", cardinality: "N:1", on: { local: ["userId"], target: ["id"] } } },
        },
      },
    });
    const env = await setup(contract);
    db = env.db;
    await env.orm["users"]!.create({ id: "u1" });
    await env.orm["bcomments"]!.create({ id: "c1", userId: "u1" });
    await env.orm["note"]!.create({ id: "n1", userId: "u1" });

    await expect(env.orm["users"]!.delete("u1")).rejects.toThrow(/relation 'notes'/);
  });
});

// ── Rows deleted in one statement ─────────────────────────────────────────────

const treeContract = (onDelete?: "cascade") =>
  defineContract({
    family: idbFamilyPack,
    target: idbTargetPack,
    models: {
      Node: {
        store: "nodes",
        key: "id",
        fields: { id: "String", parentId: "String?" },
        relations: {
          parent: {
            to: "Node",
            cardinality: "N:1",
            on: { local: ["parentId"], target: ["id"] },
            ...(onDelete ? { onDelete } : {}),
          },
          children: { to: "Node", cardinality: "1:N", on: { local: ["id"], target: ["parentId"] } },
        },
      },
    },
  });

describe("rows deleted in one statement", () => {
  it("deletes a self-referencing tree through its cascades, children first", async () => {
    const env = await setup(treeContract("cascade"));
    db = env.db;
    await env.orm["nodes"]!.create({ id: "a", parentId: null });
    await env.orm["nodes"]!.create({ id: "b", parentId: "a" });
    await env.orm["nodes"]!.create({ id: "c", parentId: "b" });
    env.executor.writes.length = 0;

    await env.orm["nodes"]!.delete("a");

    expect(await getAllRows(env.db, "nodes")).toEqual([]);
    expect(env.executor.writes).toEqual(["nodes:delete:c", "nodes:delete:b", "nodes:delete:a"]);
  });

  it("deletes a whole tree with deleteAll when no relation cascades", async () => {
    // Postgres deletes every matched row before it checks any reference, so
    // a matched row never blocks another.
    const env = await setup(treeContract());
    db = env.db;
    await env.orm["nodes"]!.create({ id: "a", parentId: null });
    await env.orm["nodes"]!.create({ id: "b", parentId: "a" });
    await env.orm["nodes"]!.create({ id: "c", parentId: "b" });
    env.executor.writes.length = 0;

    await env.orm["nodes"]!.deleteAll().toArray();

    expect(await getAllRows(env.db, "nodes")).toEqual([]);
    expect(env.executor.writes).toEqual(["nodes:delete:a", "nodes:delete:b", "nodes:delete:c"].reverse());
  });

  it("still rejects deleteAll when a row it leaves references a matched row", async () => {
    const env = await setup(treeContract());
    db = env.db;
    await env.orm["nodes"]!.create({ id: "a", parentId: null });
    await env.orm["nodes"]!.create({ id: "b", parentId: "a" });

    await expect(env.orm["nodes"]!.where({ id: "a" }).deleteAll().toArray()).rejects.toThrow(/Cannot delete Node 'a'/);
    expect(await getAllRows(env.db, "nodes")).toHaveLength(2);
  });

  it("deletes children of matched rows before the matched rows they reference", async () => {
    // `b` is matched and also a child of matched `a`. The sync server applies
    // each delete on its own, so `b` must be deleted before `a`, or deleting
    // `a` there would cascade to `b` first.
    const env = await setup(treeContract("cascade"));
    db = env.db;
    await env.orm["nodes"]!.create({ id: "b", parentId: null });
    await env.orm["nodes"]!.create({ id: "a", parentId: null });
    await env.orm["nodes"]!.where({ id: "b" }).update({ parentId: "a" });
    env.executor.writes.length = 0;

    await env.orm["nodes"]!.deleteAll().toArray();

    expect(env.executor.writes).toEqual(["nodes:delete:b", "nodes:delete:a"]);
  });

  it("deletes a matched child before a matched parent that would set it to null", async () => {
    // Deleting `a` first on the sync server would null `b.parentId` there
    // before `b`'s own delete arrives.
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        Node: {
          store: "nodes",
          key: "id",
          fields: { id: "String", parentId: "String?" },
          relations: {
            parent: {
              to: "Node",
              cardinality: "N:1",
              on: { local: ["parentId"], target: ["id"] },
              onDelete: "setNull",
            },
            children: { to: "Node", cardinality: "1:N", on: { local: ["id"], target: ["parentId"] } },
          },
        },
      },
    });
    const env = await setup(contract);
    db = env.db;
    await env.orm["nodes"]!.create({ id: "a", parentId: null });
    await env.orm["nodes"]!.create({ id: "b", parentId: "a" });
    env.executor.writes.length = 0;

    await env.orm["nodes"]!.deleteAll().toArray();

    expect(env.executor.writes).toEqual(["nodes:delete:b", "nodes:delete:a"]);
  });

  it("deletes rows that reference each other in a cascade cycle", async () => {
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        A: {
          store: "as",
          key: "id",
          fields: { id: "String", bId: "String?" },
          relations: {
            b: { to: "B", cardinality: "N:1", on: { local: ["bId"], target: ["id"] }, onDelete: "cascade" },
            bs: { to: "B", cardinality: "1:N", on: { local: ["id"], target: ["aId"] } },
          },
        },
        B: {
          store: "bs",
          key: "id",
          fields: { id: "String", aId: "String?" },
          relations: {
            a: { to: "A", cardinality: "N:1", on: { local: ["aId"], target: ["id"] }, onDelete: "cascade" },
            as: { to: "A", cardinality: "1:N", on: { local: ["id"], target: ["bId"] } },
          },
        },
      },
    });
    const env = await setup(contract);
    db = env.db;
    await env.orm["as"]!.create({ id: "a1", bId: null });
    await env.orm["bs"]!.create({ id: "b1", aId: "a1" });
    await env.orm["as"]!.where({ id: "a1" }).update({ bId: "b1" });

    await env.orm["as"]!.delete("a1");

    expect(await getAllRows(env.db, "as")).toEqual([]);
    expect(await getAllRows(env.db, "bs")).toEqual([]);
  });

  it("lets deleteAll remove a row that another matched row references", async () => {
    // u1 features p2, which u2 wrote. Deleting both users cascades to p2,
    // and u1, the only row that references p2, is deleted too.
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: {
          store: "users",
          key: "id",
          fields: { id: "String", featuredPostId: "String?" },
          relations: {
            featuredPost: { to: "Post", cardinality: "N:1", on: { local: ["featuredPostId"], target: ["id"] } },
            posts: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["authorId"] } },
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
            featuredBy: { to: "User", cardinality: "1:N", on: { local: ["id"], target: ["featuredPostId"] } },
          },
        },
      },
    });
    const env = await setup(contract);
    db = env.db;
    await env.orm["users"]!.create({ id: "u1", featuredPostId: null });
    await env.orm["users"]!.create({ id: "u2", featuredPostId: null });
    await env.orm["posts"]!.create({ id: "p2", authorId: "u2" });
    await env.orm["users"]!.where({ id: "u1" }).update({ featuredPostId: "p2" });
    env.executor.writes.length = 0;

    await env.orm["users"]!.deleteAll().toArray();

    expect(await getAllRows(env.db, "users")).toEqual([]);
    expect(await getAllRows(env.db, "posts")).toEqual([]);
    // Each row is deleted before the row it references, as the sync server needs.
    expect(env.executor.writes).toEqual(["users:delete:u1", "posts:delete:p2", "users:delete:u2"]);
  });
});

// ── setDefault checks ─────────────────────────────────────────────────────────

/**
 * Post.author resets to "system" when its user is deleted. Post.editor is
 * declared after it.
 */
const setDefaultContract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    User: {
      store: "users",
      key: "id",
      fields: { id: "String" },
      relations: {
        authored: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["authorId"] } },
        edited: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["editorId"] } },
      },
    },
    Post: {
      store: "posts",
      key: "id",
      fields: { id: "String", authorId: "String", editorId: "String?" },
      fieldDefaults: { authorId: "system" },
      relations: {
        author: {
          to: "User",
          cardinality: "N:1",
          on: { local: ["authorId"], target: ["id"] },
          onDelete: "setDefault",
        },
        editor: { to: "User", cardinality: "N:1", on: { local: ["editorId"], target: ["id"] }, onDelete: "cascade" },
      },
    },
  },
});

describe("setDefault checks", () => {
  it("rejects a default whose row the same statement deletes", async () => {
    const env = await setup(setDefaultContract);
    db = env.db;
    await env.orm["users"]!.create({ id: "system" });
    await env.orm["users"]!.create({ id: "u1" });
    await env.orm["posts"]!.create({ id: "p1", authorId: "u1", editorId: null });

    await expect(env.orm["users"]!.deleteAll().toArray()).rejects.toThrow(/does not reference a real row/);
    expect(await getAllRows(env.db, "users")).toHaveLength(2);
    expect((await getAllRows(env.db, "posts"))[0]?.["authorId"]).toBe("u1");
  });

  it("skips the check for a child that a later action deletes", async () => {
    // The author reset runs first and queues its check. The editor cascade
    // then deletes the post, so Postgres skips the check, and the missing
    // "system" user doesn't matter.
    const env = await setup(setDefaultContract);
    db = env.db;
    await env.orm["users"]!.create({ id: "u1" });
    await env.orm["posts"]!.create({ id: "p1", authorId: "u1", editorId: "u1" });

    await env.orm["users"]!.delete("u1");

    expect(await getAllRows(env.db, "users")).toEqual([]);
    expect(await getAllRows(env.db, "posts")).toEqual([]);
  });
});

// ── Updates ───────────────────────────────────────────────────────────────────

describe("onUpdate order", () => {
  it("writes the updated row before the child rows its cascade changes", async () => {
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: {
          store: "users",
          key: "id",
          fields: { id: "String", slug: "String" },
          indexes: { bySlug: { keyPath: "slug", unique: true } },
          relations: { posts: { to: "Post", cardinality: "1:N", on: { local: ["slug"], target: ["authorSlug"] } } },
        },
        Post: {
          store: "posts",
          key: "id",
          fields: { id: "String", authorSlug: "String" },
          relations: {
            author: {
              to: "User",
              cardinality: "N:1",
              on: { local: ["authorSlug"], target: ["slug"] },
              onUpdate: "cascade",
            },
          },
        },
      },
    });
    const env = await setup(contract);
    db = env.db;
    const { orm, executor } = env;
    await orm["users"]!.create({ id: "u1", slug: "alice" });
    await orm["posts"]!.create({ id: "p1", authorSlug: "alice" });
    executor.writes.length = 0;

    await orm["users"]!.where({ id: "u1" }).update({ slug: "alice2" });

    expect(executor.writes).toEqual(["users:update:u1", "posts:update:p1"]);
    expect((await getAllRows(db, "posts"))[0]?.["authorSlug"]).toBe("alice2");
  });

  it("writes every row of updateAll before running any action", async () => {
    // Each update gives a post a new slug, which attachments reference.
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        Post: {
          store: "posts",
          key: "id",
          fields: { id: "String", slug: "String", title: "String" },
          defaults: { slug: { onCreate: gen.uuid(), onUpdate: gen.uuid() } },
          indexes: { bySlug: { keyPath: "slug", unique: true } },
          relations: {
            attachments: { to: "Attachment", cardinality: "1:N", on: { local: ["slug"], target: ["postSlug"] } },
          },
        },
        Attachment: {
          store: "attachments",
          key: "id",
          fields: { id: "String", postSlug: "String" },
          relations: {
            post: {
              to: "Post",
              cardinality: "N:1",
              on: { local: ["postSlug"], target: ["slug"] },
              onUpdate: "cascade",
            },
          },
        },
      },
    });
    const env = await setup(contract);
    db = env.db;
    const { orm, executor } = env;
    const p1 = (await orm["posts"]!.create({ id: "p1", title: "a" })) as Record<string, unknown>;
    const p2 = (await orm["posts"]!.create({ id: "p2", title: "b" })) as Record<string, unknown>;
    await orm["attachments"]!.create({ id: "f1", postSlug: p1["slug"] });
    await orm["attachments"]!.create({ id: "f2", postSlug: p2["slug"] });
    executor.writes.length = 0;

    await orm["posts"]!.updateAll({ title: "c" }).toArray();

    expect(executor.writes).toEqual([
      "posts:update:p1",
      "posts:update:p2",
      "attachments:update:f1",
      "attachments:update:f2",
    ]);
    const posts = await getAllRows(env.db, "posts");
    const attachments = await getAllRows(env.db, "attachments");
    expect(attachments.map((a) => a["postSlug"])).toEqual(posts.map((p) => p["slug"]));
  });
});

// ── Children written by setNull and setDefault ────────────────────────────────

/**
 * orgs ← teams ← members. A team's foreign key to its org is part of the key
 * members reference, so resetting it is an update of a referenced field.
 * Postgres resets the team with an `UPDATE`, which queues the team's own
 * actions on its members.
 */
function teamContract(options: {
  teamOnDelete?: "setNull" | "setDefault";
  teamOnUpdate?: "setNull" | "setDefault";
  memberOnUpdate: "cascade" | "restrict";
}) {
  return defineContract({
    family: idbFamilyPack,
    target: idbTargetPack,
    models: {
      Org: {
        store: "orgs",
        key: "id",
        fields: { id: "String", code: "String" },
        indexes: { byCode: { keyPath: "code", unique: true } },
        relations: { teams: { to: "Team", cardinality: "1:N", on: { local: ["code"], target: ["orgCode"] } } },
      },
      Team: {
        store: "teams",
        key: "id",
        fields: { id: "String", orgCode: "String?", slug: "String" },
        fieldDefaults: { orgCode: "fallback" },
        indexes: { byOrgSlug: { keyPath: ["orgCode", "slug"], unique: true } },
        relations: {
          org: {
            to: "Org",
            cardinality: "N:1",
            on: { local: ["orgCode"], target: ["code"] },
            ...(options.teamOnDelete ? { onDelete: options.teamOnDelete } : {}),
            ...(options.teamOnUpdate ? { onUpdate: options.teamOnUpdate } : {}),
          },
          members: {
            to: "Member",
            cardinality: "1:N",
            on: { local: ["orgCode", "slug"], target: ["teamOrg", "teamSlug"] },
          },
        },
      },
      Member: {
        store: "members",
        key: "id",
        fields: { id: "String", teamOrg: "String?", teamSlug: "String" },
        relations: {
          team: {
            to: "Team",
            cardinality: "N:1",
            on: { local: ["teamOrg", "teamSlug"], target: ["orgCode", "slug"] },
            onUpdate: options.memberOnUpdate,
          },
        },
      },
    },
  });
}

describe("children written by setNull and setDefault", () => {
  async function seed(contract: ReturnType<typeof teamContract>) {
    const env = await setup(contract);
    db = env.db;
    await env.orm["orgs"]!.create({ id: "o1", code: "acme" });
    await env.orm["teams"]!.create({ id: "t1", orgCode: "acme", slug: "core" });
    await env.orm["members"]!.create({ id: "m1", teamOrg: "acme", teamSlug: "core" });
    env.executor.writes.length = 0;
    return env;
  }

  it("runs the child's own onUpdate cascade after a setNull on delete", async () => {
    const env = await seed(teamContract({ teamOnDelete: "setNull", memberOnUpdate: "cascade" }));

    await env.orm["orgs"]!.delete("o1");

    expect(await getAllRows(env.db, "members")).toEqual([{ id: "m1", teamOrg: null, teamSlug: "core" }]);
    expect(env.executor.writes).toEqual(["teams:update:t1", "members:update:m1", "orgs:delete:o1"]);
  });

  it("rolls the delete back when the child's own onUpdate restricts the setNull", async () => {
    const env = await seed(teamContract({ teamOnDelete: "setNull", memberOnUpdate: "restrict" }));

    await expect(env.orm["orgs"]!.delete("o1")).rejects.toThrow(/Cannot update Team 't1'.*relation 'members'/);

    expect(await getAllRows(env.db, "orgs")).toHaveLength(1);
    expect(await getAllRows(env.db, "teams")).toEqual([{ id: "t1", orgCode: "acme", slug: "core" }]);
  });

  it("runs the child's own onUpdate cascade after a setDefault on update", async () => {
    const env = await seed(teamContract({ teamOnUpdate: "setDefault", memberOnUpdate: "cascade" }));
    await env.orm["orgs"]!.create({ id: "o2", code: "fallback" });
    env.executor.writes.length = 0;

    await env.orm["orgs"]!.where({ id: "o1" }).update({ code: "acme2" });

    expect(await getAllRows(env.db, "teams")).toEqual([{ id: "t1", orgCode: "fallback", slug: "core" }]);
    expect(await getAllRows(env.db, "members")).toEqual([{ id: "m1", teamOrg: "fallback", teamSlug: "core" }]);
    expect(env.executor.writes).toEqual(["orgs:update:o1", "teams:update:t1", "members:update:m1"]);
  });
});
