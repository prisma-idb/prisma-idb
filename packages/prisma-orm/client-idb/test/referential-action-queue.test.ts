/**
 * Referential actions follow Postgres's per-statement queue: a delete or
 * update queues each row's foreign-key actions, runs them in constraint order
 * (child tables by name, then foreign keys in declaration order), and queues
 * the actions of the rows a cascade reaches at the end. A parent whose
 * referenced fields contain null runs no actions, as with `MATCH SIMPLE`.
 *
 * Each case notes what Postgres does with the same schema.
 */
import "fake-indexeddb/auto";
import { afterEach, describe, expect, it } from "vitest";
import { AsyncIterableResult } from "@prisma/orm-framework/components/runtime";
import { defineContract } from "@prisma-idb/family-idb/contract-ts";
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
import { applyReferentialActionsForRow } from "../src/exports/internal";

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

// ── Null referenced fields ────────────────────────────────────────────────────

describe("null referenced fields", () => {
  it("skips cascades when the parent's referenced fields contain null", async () => {
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        Org: {
          store: "orgs",
          key: "id",
          fields: { id: "String", orgId: "String", handle: "String?" },
          indexes: { byHandle: { keyPath: ["orgId", "handle"], unique: true } },
          relations: {
            members: {
              to: "Member",
              cardinality: "1:N",
              on: { local: ["orgId", "handle"], target: ["orgId", "orgHandle"] },
            },
          },
        },
        Member: {
          store: "members",
          key: "id",
          fields: { id: "String", orgId: "String", orgHandle: "String?" },
          relations: {
            org: {
              to: "Org",
              cardinality: "N:1",
              on: { local: ["orgId", "orgHandle"], target: ["orgId", "handle"] },
              onDelete: "cascade",
              onUpdate: "cascade",
            },
          },
        },
      },
    });
    const env = await setup(contract);
    db = env.db;
    await env.orm["orgs"]!.create({ id: "o1", orgId: "acme", handle: null });
    await env.orm["members"]!.create({ id: "m1", orgId: "acme", orgHandle: null });

    await env.orm["orgs"]!.where({ id: "o1" }).update({ handle: "core" });
    expect(await getAllRows(env.db, "members")).toEqual([{ id: "m1", orgId: "acme", orgHandle: null }]);

    await env.orm["orgs"]!.where({ id: "o1" }).update({ handle: null });
    await env.orm["orgs"]!.delete("o1");
    expect(await getAllRows(env.db, "members")).toEqual([{ id: "m1", orgId: "acme", orgHandle: null }]);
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

  it("skips building the default patch when no child matches, including for a null referenced tuple", async () => {
    const noDefaultContract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: {
          store: "users",
          key: "id",
          fields: { id: "String", code: "String?" },
          indexes: { byCode: { keyPath: "code", unique: true } },
          relations: {
            posts: { to: "Post", cardinality: "1:N", on: { local: ["code"], target: ["authorCode"] } },
          },
        },
        Post: {
          store: "posts",
          key: "id",
          fields: { id: "String", authorCode: "String" },
          relations: {
            author: {
              to: "User",
              cardinality: "N:1",
              on: { local: ["authorCode"], target: ["code"] },
              onDelete: "setDefault",
            },
          },
        },
      },
    });
    const env = await setup(noDefaultContract);
    db = env.db;
    await env.orm["users"]!.create({ id: "u-null", code: null });
    await env.orm["users"]!.create({ id: "u-empty", code: "empty" });
    await env.orm["users"]!.create({ id: "u-used", code: "used" });
    await env.orm["posts"]!.create({ id: "p1", authorCode: "used" });

    // Postgres accepts both deletes because no child references either user.
    await env.orm["users"]!.delete("u-null");
    await env.orm["users"]!.delete("u-empty");
    // A matching child still requires a declared literal default.
    await expect(env.orm["users"]!.delete("u-used")).rejects.toThrow(/no default is registered/i);

    expect(await getAllRows(env.db, "users")).toEqual([{ id: "u-used", code: "used" }]);
    expect(await getAllRows(env.db, "posts")).toEqual([{ id: "p1", authorCode: "used" }]);
  });
});

const uniqueSetDefaultSelfContract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    Node: {
      store: "nodes",
      key: "id",
      fields: { id: "String", parentId: "String?", group: "String" },
      indexes: { parentId: { keyPath: "parentId", unique: true } },
      fieldDefaults: { parentId: "system" },
      relations: {
        parent: {
          to: "Node",
          cardinality: "N:1",
          on: { local: ["parentId"], target: ["id"] },
          onDelete: "setDefault",
        },
        children: { to: "Node", cardinality: "1:N", on: { local: ["id"], target: ["parentId"] } },
      },
    },
  },
});

const uniqueSetDefaultCascadeContract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    Parent: {
      store: "parents",
      key: "id",
      fields: { id: "String", group: "String" },
      relations: {
        children: { to: "Child", cardinality: "1:N", on: { local: ["id"], target: ["parentId"] } },
        delChildren: { to: "Child", cardinality: "1:N", on: { local: ["id"], target: ["delParentId"] } },
      },
    },
    Child: {
      store: "children",
      key: "id",
      fields: { id: "String", parentId: "String", delParentId: "String?", tag: "String" },
      indexes: { byParentTag: { keyPath: ["parentId", "tag"], unique: true } },
      fieldDefaults: { parentId: "sys" },
      relations: {
        parent: {
          to: "Parent",
          cardinality: "N:1",
          on: { local: ["parentId"], target: ["id"] },
          onDelete: "setDefault",
        },
        delParent: {
          to: "Parent",
          cardinality: "N:1",
          on: { local: ["delParentId"], target: ["id"] },
          onDelete: "cascade",
        },
        grandchildren: { to: "Grandchild", cardinality: "1:N", on: { local: ["id"], target: ["childId"] } },
      },
    },
    Grandchild: {
      store: "grandchildren",
      key: "id",
      fields: { id: "String", childId: "String" },
      relations: {
        child: {
          to: "Child",
          cardinality: "N:1",
          on: { local: ["childId"], target: ["id"] },
          onDelete: "cascade",
        },
      },
    },
  },
});

describe("setDefault unique-index release", () => {
  it("releases a unique value held by another row removed in the same deleteAll()", async () => {
    // Postgres deletes `0` and `a` first, so `c` can take `parentId = "system"`.
    const env = await setup(uniqueSetDefaultSelfContract);
    db = env.db;
    const nodes = env.orm["nodes"]!;
    await nodes.create({ id: "system", parentId: null, group: "keep" });
    await nodes.create({ id: "0", parentId: "system", group: "drop" });
    await nodes.create({ id: "a", parentId: null, group: "drop" });
    await nodes.create({ id: "c", parentId: "a", group: "keep" });
    env.executor.writes.length = 0;

    await nodes.where({ group: "drop" }).deleteAll().toArray();

    expect(await getAllRows(env.db, "nodes")).toEqual([
      { id: "c", parentId: "system", group: "keep" },
      { id: "system", parentId: null, group: "keep" },
    ]);
    // `0` releases the unique slot before `c` updates, and `c` updates before `a` deletes.
    expect(env.executor.writes).toEqual(["nodes:delete:0", "nodes:update:c", "nodes:delete:a"]);
  });

  it("releases a unique value held by the row being deleted in delete() and applyReferentialActionsForRow()", async () => {
    const env = await setup(uniqueSetDefaultSelfContract);
    db = env.db;
    const nodes = env.orm["nodes"]!;
    await nodes.create({ id: "system", parentId: null, group: "keep" });
    await nodes.create({ id: "a", parentId: "system", group: "drop" });
    await nodes.create({ id: "c", parentId: "a", group: "keep" });

    await nodes.delete("a");

    expect(await getAllRows(env.db, "nodes")).toEqual([
      { id: "c", parentId: "system", group: "keep" },
      { id: "system", parentId: null, group: "keep" },
    ]);

    // Exercise the `skip = 1` path used by sync pull (`apply-pull.ts`).
    await nodes.where({ id: "c" }).update({ parentId: null });
    await nodes.create({ id: "a", parentId: "system", group: "drop" });
    await nodes.where({ id: "c" }).update({ parentId: "a" });
    const rowA = { id: "a", parentId: "system", group: "drop" };
    env.executor.writes.length = 0;
    const scope = await env.executor.transaction(["nodes"], "readwrite");
    await applyReferentialActionsForRow(scope, uniqueSetDefaultSelfContract, "Node", rowA);
    await scope.execute({
      meta: { contractHash: "" } as never,
      kind: "delete",
      storeName: "nodes",
      key: "a",
    });
    await scope.commit();

    expect(await getAllRows(env.db, "nodes")).toEqual([
      { id: "c", parentId: "system", group: "keep" },
      { id: "system", parentId: null, group: "keep" },
    ]);
    expect(env.executor.writes).toEqual(["nodes:delete:a", "nodes:update:c", "nodes:delete:a"]);
  });

  it("releases a compound unique value held by a cascade-deleted row, keeping children-first order", async () => {
    // Postgres runs `p1` (cascades `g1`, then `c1`) before `p2` (resets `c2` to `["sys", "x"]`).
    const env = await setup(uniqueSetDefaultCascadeContract);
    db = env.db;
    await env.orm["parents"]!.create({ id: "sys", group: "keep" });
    await env.orm["parents"]!.create({ id: "p1", group: "drop" });
    await env.orm["parents"]!.create({ id: "p2", group: "drop" });
    await env.orm["children"]!.create({ id: "c1", parentId: "sys", delParentId: "p1", tag: "x" });
    await env.orm["children"]!.create({ id: "c2", parentId: "p2", delParentId: null, tag: "x" });
    await env.orm["grandchildren"]!.create({ id: "g1", childId: "c1" });
    env.executor.writes.length = 0;

    await env.orm["parents"]!.where({ group: "drop" }).deleteAll().toArray();

    expect(await getAllRows(env.db, "parents")).toEqual([{ id: "sys", group: "keep" }]);
    expect(await getAllRows(env.db, "children")).toEqual([{ id: "c2", parentId: "sys", delParentId: null, tag: "x" }]);
    expect(await getAllRows(env.db, "grandchildren")).toEqual([]);
    const idx = (entry: string) => env.executor.writes.indexOf(entry);
    expect(idx("grandchildren:delete:g1")).toBeGreaterThanOrEqual(0);
    expect(idx("grandchildren:delete:g1")).toBeLessThan(idx("children:delete:c1"));
    expect(idx("children:delete:c1")).toBeLessThan(idx("children:update:c2"));
    expect(idx("children:delete:c1")).toBeLessThan(idx("parents:delete:p1"));
    expect(idx("children:update:c2")).toBeLessThan(idx("parents:delete:p2"));
  });

  it("still rejects when two surviving children collide on the freed unique value", async () => {
    const env = await setup(uniqueSetDefaultSelfContract);
    db = env.db;
    const nodes = env.orm["nodes"]!;
    await nodes.create({ id: "system", parentId: null, group: "keep" });
    await nodes.create({ id: "0", parentId: "system", group: "drop" });
    await nodes.create({ id: "a", parentId: null, group: "drop" });
    await nodes.create({ id: "b", parentId: null, group: "drop" });
    await nodes.create({ id: "c", parentId: "a", group: "keep" });
    await nodes.create({ id: "d", parentId: "b", group: "keep" });

    await expect(nodes.where({ group: "drop" }).deleteAll().toArray()).rejects.toThrow(/ConstraintError/);
    expect(await getAllRows(env.db, "nodes")).toHaveLength(6);
  });

  it("still rejects when setDefault runs before the cascade that removes the colliding row", async () => {
    // Postgres processes `p1` before `p2`, so `c2` collides with `c1` before `p2`'s cascade removes `c1`.
    const env = await setup(uniqueSetDefaultCascadeContract);
    db = env.db;
    await env.orm["parents"]!.create({ id: "sys", group: "keep" });
    await env.orm["parents"]!.create({ id: "p1", group: "drop" });
    await env.orm["parents"]!.create({ id: "p2", group: "drop" });
    await env.orm["children"]!.create({ id: "c1", parentId: "sys", delParentId: "p2", tag: "x" });
    await env.orm["children"]!.create({ id: "c2", parentId: "p1", delParentId: null, tag: "x" });

    await expect(env.orm["parents"]!.where({ group: "drop" }).deleteAll().toArray()).rejects.toThrow(/ConstraintError/);
    expect(await getAllRows(env.db, "parents")).toHaveLength(3);
    expect(await getAllRows(env.db, "children")).toHaveLength(2);
  });

  /** Builds a self-referencing model with `parentId -> id (setDefault)` and `parentId -> code (byCodeAction)`. */
  const deferredVisibilityContract = (byCodeAction: "cascade" | "restrict") =>
    defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        Node: {
          store: "nodes",
          key: "id",
          fields: { id: "String", parentId: "String?", code: "String?", group: "String" },
          indexes: {
            parentId: { keyPath: "parentId", unique: true },
            code: { keyPath: "code", unique: true },
          },
          fieldDefaults: { parentId: "system" },
          relations: {
            parent: {
              to: "Node",
              cardinality: "N:1",
              on: { local: ["parentId"], target: ["id"] },
              onDelete: "setDefault",
            },
            byCode: {
              to: "Node",
              cardinality: "N:1",
              on: { local: ["parentId"], target: ["code"] },
              onDelete: byCodeAction,
            },
            children: { to: "Node", cardinality: "1:N", on: { local: ["id"], target: ["parentId"] } },
            codeChildren: { to: "Node", cardinality: "1:N", on: { local: ["code"], target: ["parentId"] } },
          },
        },
      },
    });

  it("hides a deferred patch's old foreign key from a later cascade on another relation", async () => {
    // Postgres updates `c.parentId` to `"system"` while processing `a`, so `b` (`code = "a"`) no longer matches `c`.
    const env = await setup(deferredVisibilityContract("cascade"));
    db = env.db;
    const nodes = env.orm["nodes"]!;
    await nodes.create({ id: "system", parentId: null, code: "system", group: "keep" });
    await nodes.create({ id: "0", parentId: "system", code: null, group: "drop" });
    await nodes.create({ id: "a", parentId: null, code: null, group: "drop" });
    await nodes.create({ id: "b", parentId: null, code: "a", group: "drop" });
    await nodes.create({ id: "c", parentId: "a", code: null, group: "keep" });

    await nodes.where({ group: "drop" }).deleteAll().toArray();

    expect(await getAllRows(env.db, "nodes")).toEqual([
      { id: "c", parentId: "system", code: null, group: "keep" },
      { id: "system", parentId: null, code: "system", group: "keep" },
    ]);
  });

  it("hides a deferred patch's old foreign key from a later restrict check on another relation", async () => {
    const env = await setup(deferredVisibilityContract("restrict"));
    db = env.db;
    const nodes = env.orm["nodes"]!;
    await nodes.create({ id: "system", parentId: null, code: "system", group: "keep" });
    await nodes.create({ id: "0", parentId: "system", code: null, group: "drop" });
    await nodes.create({ id: "a", parentId: null, code: null, group: "drop" });
    await nodes.create({ id: "b", parentId: null, code: "a", group: "drop" });
    await nodes.create({ id: "c", parentId: "a", code: null, group: "keep" });

    await nodes.where({ group: "drop" }).deleteAll().toArray();

    expect(await getAllRows(env.db, "nodes")).toEqual([
      { id: "c", parentId: "system", code: null, group: "keep" },
      { id: "system", parentId: null, code: "system", group: "keep" },
    ]);
  });

  it("exposes a deferred patch's new foreign key to a later cascade or restrict check", async () => {
    // Processing `a` defers `c.parentId = "system"` behind deleted row `0`; processing `b` (`code = "system"`) must see `c`.
    const cascadeEnv = await setup(deferredVisibilityContract("cascade"));
    db = cascadeEnv.db;
    const cascadeNodes = cascadeEnv.orm["nodes"]!;
    await cascadeNodes.create({ id: "system", parentId: null, code: null, group: "keep" });
    await cascadeNodes.create({ id: "d", parentId: null, code: "a", group: "keep" });
    await cascadeNodes.create({ id: "a", parentId: null, code: null, group: "drop" });
    await cascadeNodes.create({ id: "b", parentId: null, code: "system", group: "drop" });
    await cascadeNodes.create({ id: "0", parentId: "system", code: null, group: "drop" });
    await cascadeNodes.create({ id: "c", parentId: "a", code: null, group: "keep" });
    cascadeEnv.executor.writes.length = 0;

    await cascadeNodes.where({ group: "drop" }).deleteAll().toArray();

    expect(await getAllRows(cascadeEnv.db, "nodes")).toEqual([
      { id: "d", parentId: null, code: "a", group: "keep" },
      { id: "system", parentId: null, code: null, group: "keep" },
    ]);
    const idx = (entry: string) => cascadeEnv.executor.writes.indexOf(entry);
    expect(idx("nodes:delete:c")).toBeGreaterThanOrEqual(0);
    expect(idx("nodes:delete:c")).toBeLessThan(idx("nodes:delete:a"));
    expect(idx("nodes:delete:c")).toBeLessThan(idx("nodes:delete:b"));
    expect(cascadeEnv.executor.writes).not.toContain("nodes:update:c");

    const restrictEnv = await setup(deferredVisibilityContract("restrict"));
    db.close();
    db = restrictEnv.db;
    const restrictNodes = restrictEnv.orm["nodes"]!;
    await restrictNodes.create({ id: "system", parentId: null, code: null, group: "keep" });
    await restrictNodes.create({ id: "d", parentId: null, code: "a", group: "keep" });
    await restrictNodes.create({ id: "a", parentId: null, code: null, group: "drop" });
    await restrictNodes.create({ id: "b", parentId: null, code: "system", group: "drop" });
    await restrictNodes.create({ id: "0", parentId: "system", code: null, group: "drop" });
    await restrictNodes.create({ id: "c", parentId: "a", code: null, group: "keep" });

    await expect(restrictNodes.where({ group: "drop" }).deleteAll().toArray()).rejects.toThrow(
      /Cannot delete Node 'b': child records exist on relation 'codeChildren'/
    );
    expect(await getAllRows(restrictEnv.db, "nodes")).toHaveLength(6);
  });
  /**
   * A self-referencing `Node` with unique `(parentId, tag)` and
   * `(parentId, tagOwner)` entries. `tag` is reset by `byTagOwner` (with
   * `tagOwner`) and cascades through `byTagCode`. `removeWith` cascades.
   */
  const tagOwnerContract = defineContract({
    family: idbFamilyPack,
    target: idbTargetPack,
    models: {
      Node: {
        store: "nodes",
        key: "id",
        fields: {
          id: "String",
          parentId: "String?",
          tag: "String?",
          tagOwner: "String?",
          tagCode: "String?",
          cascadeCode: "String?",
          removeWith: "String?",
          group: "String",
        },
        indexes: {
          byParentTag: { keyPath: ["parentId", "tag"], unique: true },
          byParentOwner: { keyPath: ["parentId", "tagOwner"], unique: true },
          byTagCodeId: { keyPath: ["tagCode", "id"], unique: true },
          cascadeCode: { keyPath: "cascadeCode", unique: true },
        },
        fieldDefaults: { parentId: "x", tag: "t_sys", tagOwner: "sys_owner" },
        relations: {
          byTagOwner: {
            to: "Node",
            cardinality: "N:1",
            on: { local: ["tag", "tagOwner"], target: ["tagCode", "id"] },
            onDelete: "setDefault",
          },
          byTagCode: {
            to: "Node",
            cardinality: "N:1",
            on: { local: ["tag"], target: ["cascadeCode"] },
            onDelete: "cascade",
          },
          parent: {
            to: "Node",
            cardinality: "N:1",
            on: { local: ["parentId"], target: ["id"] },
            onDelete: "setDefault",
          },
          tagOwned: {
            to: "Node",
            cardinality: "1:N",
            on: { local: ["tagCode", "id"], target: ["tag", "tagOwner"] },
          },
          removedWith: {
            to: "Node",
            cardinality: "N:1",
            on: { local: ["removeWith"], target: ["id"] },
            onDelete: "cascade",
          },
          tagged: { to: "Node", cardinality: "1:N", on: { local: ["cascadeCode"], target: ["tag"] } },
          children: { to: "Node", cardinality: "1:N", on: { local: ["id"], target: ["parentId"] } },
          removes: { to: "Node", cardinality: "1:N", on: { local: ["id"], target: ["removeWith"] } },
        },
      },
    },
  });

  it("keeps the stored unique entries of a cascade-deleted row that had a deferred patch", async () => {
    // `a` defers `c`'s reset to `(t_sys, sys_owner)` behind `0`, then `b` cascades to `c` through that new tag.
    // `c` still holds `(x, t_old)` in the store until it is deleted, so `d`'s reset to `(x, t_old)` must wait.
    const env = await setup(tagOwnerContract);
    db = env.db;
    const nodes = env.orm["nodes"]!;
    const node = (row: Record<string, unknown>) =>
      nodes.create({ parentId: null, tag: null, tagOwner: null, tagCode: null, cascadeCode: null, ...row });
    await node({ id: "x", group: "keep" });
    await node({ id: "sys_owner", tagCode: "t_sys", group: "keep" });
    await node({ id: "keep_owner", tagCode: "t_old", group: "keep" });
    await node({ id: "k_old", cascadeCode: "t_old", group: "keep" });
    await node({ id: "a", tagCode: "t_old", group: "drop" });
    await node({ id: "b", cascadeCode: "t_sys", group: "drop" });
    await node({ id: "e", group: "drop" });
    await node({ id: "0", parentId: "x", tag: "t_sys", group: "drop" });
    await node({ id: "c", parentId: "x", tag: "t_old", tagOwner: "a", group: "keep" });
    await node({ id: "d", parentId: "e", tag: "t_old", tagOwner: "keep_owner", group: "keep" });

    await nodes.where({ group: "drop" }).deleteAll().toArray();

    const rows = await getAllRows(env.db, "nodes");
    expect(rows.map((row) => row["id"])).toEqual(["d", "k_old", "keep_owner", "sys_owner", "x"]);
    expect(rows[0]).toMatchObject({ parentId: "x", tag: "t_old", tagOwner: "keep_owner" });
  });

  it("matches deferred Decimal foreign keys by numeric value", async () => {
    // `a` defers `c.parentCode = "1.00"` behind `0`. `b` has `altCode = "1"`, the same Decimal, so its cascade reaches `c`.
    const env = await setup(
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          Node: {
            store: "nodes",
            key: "id",
            fields: { id: "String", parentCode: "Decimal?", code: "Decimal?", altCode: "Decimal?", group: "String" },
            indexes: {
              parentCode: { keyPath: "parentCode", unique: true },
              code: { keyPath: "code", unique: true },
              altCode: { keyPath: "altCode", unique: true },
            },
            fieldDefaults: { parentCode: "1.00" },
            relations: {
              byCode: {
                to: "Node",
                cardinality: "N:1",
                on: { local: ["parentCode"], target: ["code"] },
                onDelete: "setDefault",
              },
              byAlt: {
                to: "Node",
                cardinality: "N:1",
                on: { local: ["parentCode"], target: ["altCode"] },
                onDelete: "cascade",
              },
              codeChildren: { to: "Node", cardinality: "1:N", on: { local: ["code"], target: ["parentCode"] } },
              altChildren: { to: "Node", cardinality: "1:N", on: { local: ["altCode"], target: ["parentCode"] } },
            },
          },
        },
      })
    );
    db = env.db;
    const nodes = env.orm["nodes"]!;
    const node = (row: Record<string, unknown>) =>
      nodes.create({ parentCode: null, code: null, altCode: null, ...row });
    await node({ id: "sys", code: "1.00", group: "keep" });
    await node({ id: "a", code: "2", group: "drop" });
    await node({ id: "b", altCode: "1", group: "drop" });
    await node({ id: "k", altCode: "2", group: "keep" });
    await node({ id: "0", parentCode: "1.00", group: "drop" });
    await node({ id: "c", parentCode: "2", group: "keep" });

    await nodes.where({ group: "drop" }).deleteAll().toArray();

    expect((await getAllRows(env.db, "nodes")).map((row) => row["id"])).toEqual(["k", "sys"]);
  });

  it("releases a Decimal unique value held under another spelling", async () => {
    // `0` holds `parentCode = "1"`, the same Decimal as the default `"1.00"`, so `c`'s reset waits for `0`'s delete.
    const env = await setup(
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          Node: {
            store: "nodes",
            key: "id",
            fields: { id: "String", parentCode: "Decimal?", code: "Decimal?", group: "String" },
            indexes: {
              parentCode: { keyPath: "parentCode", unique: true },
              code: { keyPath: "code", unique: true },
            },
            fieldDefaults: { parentCode: "1.00" },
            relations: {
              byCode: {
                to: "Node",
                cardinality: "N:1",
                on: { local: ["parentCode"], target: ["code"] },
                onDelete: "setDefault",
              },
              codeChildren: { to: "Node", cardinality: "1:N", on: { local: ["code"], target: ["parentCode"] } },
            },
          },
        },
      })
    );
    db = env.db;
    const nodes = env.orm["nodes"]!;
    await nodes.create({ id: "sys", parentCode: null, code: "1.00", group: "keep" });
    await nodes.create({ id: "a", parentCode: null, code: "2", group: "drop" });
    await nodes.create({ id: "0", parentCode: "1", code: null, group: "drop" });
    await nodes.create({ id: "c", parentCode: "2", code: null, group: "keep" });
    env.executor.writes.length = 0;

    await nodes.where({ group: "drop" }).deleteAll().toArray();

    expect(await getAllRows(env.db, "nodes")).toEqual([
      { id: "c", parentCode: "1.00", code: null, group: "keep" },
      { id: "sys", parentCode: null, code: "1.00", group: "keep" },
    ]);
    const idx = (entry: string) => env.executor.writes.indexOf(entry);
    expect(idx("nodes:delete:0")).toBeGreaterThanOrEqual(0);
    expect(idx("nodes:delete:0")).toBeLessThan(idx("nodes:update:c"));
  });

  it("deletes a row a cycle references after the cycle, when a patch waits on it", async () => {
    // `d1` and `d2` reference each other, and `d2` references `d0`. `c`'s reset waits on `d0`, which holds
    // `parentId = "system"`. With nothing ready, the cycle must be broken at `d1` or `d2`, never at `d0`.
    const env = await setup(
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          Node: {
            store: "nodes",
            key: "id",
            fields: { id: "String", parentId: "String?", refId: "String?", group: "String" },
            indexes: { parentId: { keyPath: "parentId", unique: true } },
            fieldDefaults: { parentId: "system" },
            relations: {
              parent: {
                to: "Node",
                cardinality: "N:1",
                on: { local: ["parentId"], target: ["id"] },
                onDelete: "setDefault",
              },
              ref: { to: "Node", cardinality: "N:1", on: { local: ["refId"], target: ["id"] }, onDelete: "cascade" },
              children: { to: "Node", cardinality: "1:N", on: { local: ["id"], target: ["parentId"] } },
              referrers: { to: "Node", cardinality: "1:N", on: { local: ["id"], target: ["refId"] } },
            },
          },
        },
      })
    );
    db = env.db;
    const nodes = env.orm["nodes"]!;
    await nodes.create({ id: "system", parentId: null, refId: null, group: "keep" });
    await nodes.create({ id: "d0", parentId: "system", refId: null, group: "drop" });
    await nodes.create({ id: "d1", parentId: null, refId: null, group: "drop" });
    await nodes.create({ id: "d2", parentId: "d0", refId: "d1", group: "drop" });
    await nodes.where({ id: "d1" }).update({ refId: "d2" });
    await nodes.create({ id: "p", parentId: null, refId: null, group: "drop" });
    await nodes.create({ id: "c", parentId: "p", refId: null, group: "keep" });
    env.executor.writes.length = 0;

    await nodes.where({ group: "drop" }).deleteAll().toArray();

    expect(await getAllRows(env.db, "nodes")).toEqual([
      { id: "c", parentId: "system", refId: null, group: "keep" },
      { id: "system", parentId: null, refId: null, group: "keep" },
    ]);
    const idx = (entry: string) => env.executor.writes.indexOf(entry);
    expect(idx("nodes:delete:d2")).toBeGreaterThanOrEqual(0);
    expect(idx("nodes:delete:d2")).toBeLessThan(idx("nodes:delete:d0"));
    expect(idx("nodes:delete:d0")).toBeLessThan(idx("nodes:update:c"));
  });
  it("waits for a deferred patch that releases a surviving row's unique entry", async () => {
    // `a` defers `c`'s reset to `(t_sys, sys_owner)` behind `0`. `c` still holds `(x, t_old)` in the store, and its
    // patch releases it, so `e`'s reset of `d` to `(x, t_old)` runs after that patch, as in Postgres.
    const env = await setup(tagOwnerContract);
    db = env.db;
    const nodes = env.orm["nodes"]!;
    const node = (row: Record<string, unknown>) =>
      nodes.create({ parentId: null, tag: null, tagOwner: null, tagCode: null, cascadeCode: null, ...row });
    await node({ id: "x", group: "keep" });
    await node({ id: "sys_owner", tagCode: "t_sys", group: "keep" });
    await node({ id: "keep_owner", tagCode: "t_old", group: "keep" });
    await node({ id: "k_old", cascadeCode: "t_old", group: "keep" });
    await node({ id: "k_sys", cascadeCode: "t_sys", group: "keep" });
    await node({ id: "a", tagCode: "t_old", group: "drop" });
    await node({ id: "e", group: "drop" });
    await node({ id: "0", parentId: "x", tag: "t_sys", group: "drop" });
    await node({ id: "c", parentId: "x", tag: "t_old", tagOwner: "a", group: "keep" });
    await node({ id: "d", parentId: "e", tag: "t_old", tagOwner: "keep_owner", group: "keep" });
    env.executor.writes.length = 0;

    await nodes.where({ group: "drop" }).deleteAll().toArray();

    const rows = new Map((await getAllRows(env.db, "nodes")).map((row) => [row["id"], row]));
    expect([...rows.keys()]).toEqual(["c", "d", "k_old", "k_sys", "keep_owner", "sys_owner", "x"]);
    expect(rows.get("c")).toMatchObject({ parentId: "x", tag: "t_sys", tagOwner: "sys_owner" });
    expect(rows.get("d")).toMatchObject({ parentId: "x", tag: "t_old", tagOwner: "keep_owner" });
    const idx = (entry: string) => env.executor.writes.indexOf(entry);
    expect(idx("nodes:update:c")).toBeGreaterThanOrEqual(0);
    expect(idx("nodes:update:c")).toBeLessThan(idx("nodes:update:d"));
  });

  it("breaks the cycles of deleted rows in the order their references require", async () => {
    // `X` and `a2` reference each other, as do `Y` and `b`, and `Y` also references `X`. With a patch waiting
    // on `0`, both cycles must be broken, and `Y`'s cycle must go first so `Y` is deleted before `X`.
    const env = await setup(
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          Node: {
            store: "nodes",
            key: "id",
            fields: { id: "String", parentId: "String?", refId: "String?", group: "String" },
            indexes: { parentId: { keyPath: "parentId", unique: true } },
            fieldDefaults: { parentId: "system" },
            relations: {
              // Declared first, so a row's `ref` children are linked before its `parent` children.
              ref: { to: "Node", cardinality: "N:1", on: { local: ["refId"], target: ["id"] }, onDelete: "cascade" },
              parent: {
                to: "Node",
                cardinality: "N:1",
                on: { local: ["parentId"], target: ["id"] },
                onDelete: "setDefault",
              },
              referrers: { to: "Node", cardinality: "1:N", on: { local: ["id"], target: ["refId"] } },
              children: { to: "Node", cardinality: "1:N", on: { local: ["id"], target: ["parentId"] } },
            },
          },
        },
      })
    );
    db = env.db;
    const nodes = env.orm["nodes"]!;
    await nodes.create({ id: "system", parentId: null, refId: null, group: "keep" });
    await nodes.create({ id: "0", parentId: "system", refId: null, group: "drop" });
    await nodes.create({ id: "X", parentId: null, refId: null, group: "drop" });
    await nodes.create({ id: "a2", parentId: null, refId: "X", group: "drop" });
    await nodes.where({ id: "X" }).update({ refId: "a2" });
    await nodes.create({ id: "Y", parentId: "X", refId: null, group: "drop" });
    await nodes.create({ id: "b", parentId: null, refId: "Y", group: "drop" });
    await nodes.where({ id: "Y" }).update({ refId: "b" });
    await nodes.create({ id: "p", parentId: null, refId: null, group: "drop" });
    await nodes.create({ id: "c", parentId: "p", refId: null, group: "keep" });
    env.executor.writes.length = 0;

    await nodes.where({ group: "drop" }).deleteAll().toArray();

    expect(await getAllRows(env.db, "nodes")).toEqual([
      { id: "c", parentId: "system", refId: null, group: "keep" },
      { id: "system", parentId: null, refId: null, group: "keep" },
    ]);
    const idx = (entry: string) => env.executor.writes.indexOf(entry);
    expect(idx("nodes:delete:Y")).toBeGreaterThanOrEqual(0);
    expect(idx("nodes:delete:Y")).toBeLessThan(idx("nodes:delete:X"));
  });

  it("rejects a deferred patch that another row still holds an entry for, even if a later cascade removes it", async () => {
    // `d`'s reset waits for `c`'s patch on `(parentId, tag)`, but `v` holds `(x, keep_owner)` on `(parentId, tagOwner)`.
    // Postgres rejects the update of `d` at once. The later cascade from `z` that deletes `v` must not hide it.
    const env = await setup(tagOwnerContract);
    db = env.db;
    const nodes = env.orm["nodes"]!;
    const node = (row: Record<string, unknown>) =>
      nodes.create({
        parentId: null,
        tag: null,
        tagOwner: null,
        tagCode: null,
        cascadeCode: null,
        removeWith: null,
        ...row,
      });
    await node({ id: "x", group: "keep" });
    await node({ id: "sys_owner", tagCode: "t_sys", group: "keep" });
    await node({ id: "keep_owner", tagCode: "t_old", group: "keep" });
    await node({ id: "k_old", cascadeCode: "t_old", group: "keep" });
    await node({ id: "k_sys", cascadeCode: "t_sys", group: "keep" });
    await node({ id: "a", tagCode: "t_old", group: "drop" });
    await node({ id: "e", group: "drop" });
    await node({ id: "z", group: "drop" });
    await node({ id: "0", parentId: "x", tag: "t_sys", group: "drop" });
    await node({ id: "c", parentId: "x", tag: "t_old", tagOwner: "a", group: "keep" });
    await node({ id: "d", parentId: "e", tag: "t_old", tagOwner: "keep_owner", group: "keep" });
    await node({ id: "v", parentId: "x", tagOwner: "keep_owner", removeWith: "z", group: "keep" });

    await expect(nodes.where({ group: "drop" }).deleteAll().toArray()).rejects.toThrow(
      /ConstraintError: another row holds this entry in unique index "byParentOwner"/
    );
    expect(await getAllRows(env.db, "nodes")).toHaveLength(12);
  });

  it("rejects a deferred patch that a live row holds a Decimal entry for", async () => {
    // `c`'s reset to `parentCode = "1.00"` waits for `0` on `(parentCode, tag)`. `v` holds `("1", "u")` on
    // `(parentCode, tag2)`, the same Decimal, so Postgres rejects the update. The cascade from `z` must not hide it.
    const env = await setup(
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          Node: {
            store: "nodes",
            key: "id",
            fields: {
              id: "String",
              parentCode: "Decimal?",
              code: "Decimal?",
              tag: "String?",
              tag2: "String?",
              removeWith: "String?",
              group: "String",
            },
            indexes: {
              byCodeTag: { keyPath: ["parentCode", "tag"], unique: true },
              byCodeTag2: { keyPath: ["parentCode", "tag2"], unique: true },
              code: { keyPath: "code", unique: true },
            },
            fieldDefaults: { parentCode: "1.00" },
            relations: {
              byCode: {
                to: "Node",
                cardinality: "N:1",
                on: { local: ["parentCode"], target: ["code"] },
                onDelete: "setDefault",
              },
              removedWith: {
                to: "Node",
                cardinality: "N:1",
                on: { local: ["removeWith"], target: ["id"] },
                onDelete: "cascade",
              },
              codeChildren: { to: "Node", cardinality: "1:N", on: { local: ["code"], target: ["parentCode"] } },
              removes: { to: "Node", cardinality: "1:N", on: { local: ["id"], target: ["removeWith"] } },
            },
          },
        },
      })
    );
    db = env.db;
    const nodes = env.orm["nodes"]!;
    const node = (row: Record<string, unknown>) =>
      nodes.create({ parentCode: null, code: null, tag: null, tag2: null, removeWith: null, ...row });
    await node({ id: "sys", code: "1.00", group: "keep" });
    await node({ id: "a", code: "2", group: "drop" });
    await node({ id: "z", group: "drop" });
    await node({ id: "0", parentCode: "1.00", tag: "t", group: "drop" });
    await node({ id: "v", parentCode: "1", tag2: "u", removeWith: "z", group: "keep" });
    await node({ id: "c", parentCode: "2", tag: "t", tag2: "u", group: "keep" });

    await expect(nodes.where({ group: "drop" }).deleteAll().toArray()).rejects.toThrow(
      /ConstraintError: another row holds this entry in unique index "byCodeTag2"/
    );
    expect(await getAllRows(env.db, "nodes")).toHaveLength(6);
  });
});
