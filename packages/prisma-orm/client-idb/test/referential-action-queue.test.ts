/**
 * Referential actions follow Postgres's per-statement queue: a delete or
 * update queues each row's foreign-key actions, runs them in constraint order
 * (child tables by name, then foreign keys in declaration order), and queues
 * the actions of the rows a cascade reaches at the end. A parent whose
 * referenced fields contain null runs no actions, as with `MATCH SIMPLE`.
 *
 * Each case notes what Postgres does with the same schema.
 */
import { defineOlderContract } from "./_older-contract";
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
import { all, idbOrm } from "../src/exports/orm";
import type { IdbAllRowsFilter, IdbQueryExecutor, IdbQueryExecutorWithTransaction } from "../src/exports/orm";

/**
 * Records every write a transaction scope runs, in order, as `store:kind:key`,
 * counts the reads per store, and keeps the store list of each transaction.
 */
class RecordingExecutor implements IdbQueryExecutor, IdbQueryExecutorWithTransaction {
  readonly writes: string[] = [];
  readonly reads = new Map<string, number>();
  readonly opened: string[][] = [];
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
    this.opened.push([...storeNames].sort());
    const scope = await this.#driver.transaction(storeNames, mode);
    const { writes, reads } = this;
    return {
      execute(plan: IdbAtomicPlan) {
        if (plan.kind === "delete" || plan.kind === "update") {
          writes.push(`${plan.storeName}:${plan.kind}:${String(plan.key)}`);
        } else {
          reads.set(plan.storeName, (reads.get(plan.storeName) ?? 0) + 1);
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
  upsert(args: { where: object; create: object; update: object }): Promise<unknown>;
  create(d: Record<string, unknown>): Promise<unknown>;
  delete(key: unknown): Promise<unknown>;
  where(w: Record<string, unknown> | IdbAllRowsFilter): {
    updateFirst(p: Record<string, unknown>): Promise<unknown>;
    updateAll(p: Record<string, unknown>): { toArray(): Promise<unknown[]> };
    deleteAll(): { toArray(): Promise<unknown[]> };
  };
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

    await env.orm["orgs"]!.where({ id: "o1" }).updateFirst({ handle: "core" });
    expect(await getAllRows(env.db, "members")).toEqual([{ id: "m1", orgId: "acme", orgHandle: null }]);

    await env.orm["orgs"]!.where({ id: "o1" }).updateFirst({ handle: null });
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

    await env.orm["nodes"]!.where(all()).deleteAll().toArray();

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
    await env.orm["nodes"]!.where({ id: "b" }).updateFirst({ parentId: "a" });
    env.executor.writes.length = 0;

    await env.orm["nodes"]!.where(all()).deleteAll().toArray();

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

    await env.orm["nodes"]!.where(all()).deleteAll().toArray();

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
    await env.orm["as"]!.where({ id: "a1" }).updateFirst({ bId: "b1" });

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
    await env.orm["users"]!.where({ id: "u1" }).updateFirst({ featuredPostId: "p2" });
    env.executor.writes.length = 0;

    await env.orm["users"]!.where(all()).deleteAll().toArray();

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

/**
 * Child.(x, y) references Parent.(a, b) and resets to ("missing", "same").
 * Child.(z, y), declared after it, references Parent.(c, b) and is set to
 * null. The two foreign keys share y.
 */
function overlappingKeysContract() {
  return defineContract({
    family: idbFamilyPack,
    target: idbTargetPack,
    models: {
      Parent: {
        store: "parents",
        key: "id",
        fields: { id: "String", a: "String", b: "String", c: "String" },
        indexes: { byAB: { keyPath: ["a", "b"], unique: true }, byCB: { keyPath: ["c", "b"], unique: true } },
        relations: {
          viaAB: { to: "Child", cardinality: "1:N", on: { local: ["a", "b"], target: ["x", "y"] } },
          viaCB: { to: "Child", cardinality: "1:N", on: { local: ["c", "b"], target: ["z", "y"] } },
        },
      },
      Child: {
        store: "children",
        key: "id",
        fields: { id: "String", x: "String?", y: "String?", z: "String?" },
        fieldDefaults: { x: "missing", y: "same" },
        relations: {
          ab: {
            to: "Parent",
            cardinality: "N:1",
            on: { local: ["x", "y"], target: ["a", "b"] },
            onDelete: "setDefault",
          },
          cb: { to: "Parent", cardinality: "N:1", on: { local: ["z", "y"], target: ["c", "b"] }, onDelete: "setNull" },
        },
      },
    },
  });
}

describe("setDefault checks", () => {
  it("rejects a default whose row the same statement deletes", async () => {
    const env = await setup(setDefaultContract);
    db = env.db;
    await env.orm["users"]!.create({ id: "system" });
    await env.orm["users"]!.create({ id: "u1" });
    await env.orm["posts"]!.create({ id: "p1", authorId: "u1", editorId: null });

    await expect(env.orm["users"]!.where(all()).deleteAll().toArray()).rejects.toThrow(
      /a referential action set .*, but no User with .* exists/
    );
    expect(await getAllRows(env.db, "users")).toHaveLength(2);
    expect((await getAllRows(env.db, "posts"))[0]?.["authorId"]).toBe("u1");
  });

  it("looks up a default once for every child that takes it", async () => {
    // A Decimal reference has no usable key range, so each lookup would scan the parent store.
    const env = await setup(setDefaultContract);
    db = env.db;
    await env.orm["users"]!.create({ id: "system" });
    const readsToDeleteAuthorOf = async (postCount: number) => {
      const author = `author-of-${postCount}`;
      await env.orm["users"]!.create({ id: author });
      for (let n = 0; n < postCount; n++) {
        await env.orm["posts"]!.create({ id: `${author}-${n}`, authorId: author, editorId: null });
      }
      env.executor.reads.clear();
      await env.orm["users"]!.delete(author);
      return env.executor.reads.get("users");
    };

    expect(await readsToDeleteAuthorOf(5)).toBe(await readsToDeleteAuthorOf(1));
    const posts = await getAllRows(env.db, "posts");
    expect(posts.map((post) => post["authorId"])).toEqual(Array(6).fill("system"));
  });

  it("looks the default up again after a cascade deletes its row", async () => {
    // Deleting "a" and "b" resets both posts to "system" and queues a check for
    // each. Between the two checks, the cascade through "a-report" deletes "system".
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: {
          store: "users",
          key: "id",
          fields: { id: "String", bossId: "String?" },
          relations: {
            boss: { to: "User", cardinality: "N:1", on: { local: ["bossId"], target: ["id"] }, onDelete: "cascade" },
            reports: { to: "User", cardinality: "1:N", on: { local: ["id"], target: ["bossId"] } },
            posts: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["authorId"] } },
          },
        },
        Post: {
          store: "posts",
          key: "id",
          fields: { id: "String", authorId: "String" },
          fieldDefaults: { authorId: "system" },
          relations: {
            author: {
              to: "User",
              cardinality: "N:1",
              on: { local: ["authorId"], target: ["id"] },
              onDelete: "setDefault",
            },
          },
        },
      },
    });
    const env = await setup(contract);
    db = env.db;
    await env.orm["users"]!.create({ id: "a", bossId: null });
    await env.orm["users"]!.create({ id: "b", bossId: null });
    await env.orm["users"]!.create({ id: "a-report", bossId: "a" });
    await env.orm["users"]!.create({ id: "system", bossId: "a-report" });
    await env.orm["posts"]!.create({ id: "p1", authorId: "a" });
    await env.orm["posts"]!.create({ id: "p2", authorId: "b" });

    await expect(env.orm["users"]!.where({ bossId: null }).deleteAll().toArray()).rejects.toThrow(
      /a referential action set Post 'p2' .*, but no User with .* exists/
    );
    expect(await getAllRows(env.db, "users")).toHaveLength(4);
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

  it("rejects a default equal to the deleted row's key before a later cascade deletes the child", async () => {
    // The reset leaves the post referencing the deleted "system" user.
    // Postgres checks for that right after the action and rejects the
    // delete, before the editor cascade can remove the post.
    const env = await setup(setDefaultContract);
    db = env.db;
    await env.orm["users"]!.create({ id: "system" });
    await env.orm["posts"]!.create({ id: "p1", authorId: "system", editorId: "system" });

    await expect(env.orm["users"]!.delete("system")).rejects.toThrow(
      /Cannot delete User 'system': child records exist/
    );
    expect(await getAllRows(env.db, "users")).toEqual([{ id: "system" }]);
    expect(await getAllRows(env.db, "posts")).toEqual([{ id: "p1", authorId: "system", editorId: "system" }]);
  });

  it("checks the child's foreign keys as a later action leaves them", async () => {
    // The first action sets (x, y) to ("missing", "same"). The second nulls
    // (z, y), which nulls y too, so (x, y) references nothing under MATCH
    // SIMPLE. Postgres checks only the row's latest version and commits.
    const contract = overlappingKeysContract();
    const env = await setup(contract);
    db = env.db;
    await env.orm["parents"]!.create({ id: "p", a: "pa", b: "same", c: "pc" });
    await env.orm["children"]!.create({ id: "k", x: "pa", y: "same", z: "pc" });

    await env.orm["parents"]!.delete("p");

    expect(await getAllRows(env.db, "parents")).toEqual([]);
    expect(await getAllRows(env.db, "children")).toEqual([{ id: "k", x: "missing", y: null, z: null }]);
  });

  it("doesn't check a foreign key whose shared field is rewritten with the same value", async () => {
    // Task.(tenant, assigneeNo) resets to ("t", 0), which leaves tenant as it
    // was. Its other foreign key, (tenant, projectNo), references a project the
    // same delete removes, and the project's cascade to the task is still
    // queued. Postgres checks only foreign keys whose values changed, and commits.
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        Company: {
          store: "companies",
          key: "id",
          fields: { id: "String" },
          relations: {
            assignees: { to: "Assignee", cardinality: "1:N", on: { local: ["id"], target: ["companyId"] } },
            teams: { to: "Team", cardinality: "1:N", on: { local: ["id"], target: ["companyId"] } },
          },
        },
        Team: {
          store: "teams",
          key: "id",
          fields: { id: "String", companyId: "String" },
          relations: {
            company: {
              to: "Company",
              cardinality: "N:1",
              on: { local: ["companyId"], target: ["id"] },
              onDelete: "cascade",
            },
            projects: { to: "Project", cardinality: "1:N", on: { local: ["id"], target: ["teamId"] } },
          },
        },
        Assignee: {
          store: "assignees",
          key: ["tenant", "no"],
          fields: { tenant: "String", no: "Int", companyId: "String?" },
          relations: {
            company: {
              to: "Company",
              cardinality: "N:1",
              on: { local: ["companyId"], target: ["id"] },
              onDelete: "cascade",
            },
            tasks: {
              to: "Task",
              cardinality: "1:N",
              on: { local: ["tenant", "no"], target: ["tenant", "assigneeNo"] },
            },
          },
        },
        Project: {
          store: "projects",
          key: ["tenant", "no"],
          fields: { tenant: "String", no: "Int", teamId: "String" },
          relations: {
            team: { to: "Team", cardinality: "N:1", on: { local: ["teamId"], target: ["id"] }, onDelete: "cascade" },
            tasks: { to: "Task", cardinality: "1:N", on: { local: ["tenant", "no"], target: ["tenant", "projectNo"] } },
          },
        },
        Task: {
          store: "tasks",
          key: "id",
          fields: { id: "String", tenant: "String", assigneeNo: "Int", projectNo: "Int" },
          fieldDefaults: { tenant: "t", assigneeNo: 0 },
          relations: {
            assignee: {
              to: "Assignee",
              cardinality: "N:1",
              on: { local: ["tenant", "assigneeNo"], target: ["tenant", "no"] },
              onDelete: "setDefault",
            },
            project: {
              to: "Project",
              cardinality: "N:1",
              on: { local: ["tenant", "projectNo"], target: ["tenant", "no"] },
              onDelete: "cascade",
            },
          },
        },
      },
    });
    const env = await setup(contract);
    db = env.db;
    await env.orm["companies"]!.create({ id: "c" });
    await env.orm["teams"]!.create({ id: "team", companyId: "c" });
    await env.orm["assignees"]!.create({ tenant: "t", no: 0, companyId: null });
    await env.orm["assignees"]!.create({ tenant: "t", no: 1, companyId: "c" });
    await env.orm["projects"]!.create({ tenant: "t", no: 5, teamId: "team" });
    await env.orm["tasks"]!.create({ id: "k", tenant: "t", assigneeNo: 1, projectNo: 5 });
    env.executor.writes.length = 0;

    await env.orm["companies"]!.delete("c");

    expect(env.executor.writes[0]).toBe("tasks:update:k");
    expect(await getAllRows(env.db, "assignees")).toEqual([{ tenant: "t", no: 0, companyId: null }]);
    for (const store of ["companies", "teams", "projects", "tasks"]) {
      expect(await getAllRows(env.db, store)).toEqual([]);
    }
  });

  it("skips the check of an earlier write when a cascade deletes the row before the later write's check", async () => {
    // Deleting "a" resets the post to the missing "system" user and queues a
    // check. Deleting "b" cascades to the badge, then nulls the editor and
    // queues a second check. Postgres skips the first check because the post
    // changed again, and the badge's cascade deletes the post before the second.
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: {
          store: "users",
          key: "id",
          fields: { id: "String" },
          relations: {
            badges: { to: "Badge", cardinality: "1:N", on: { local: ["id"], target: ["userId"] } },
            authored: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["authorId"] } },
            edited: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["editorId"] } },
          },
        },
        Badge: {
          store: "badges",
          key: "id",
          fields: { id: "String", userId: "String" },
          relations: {
            user: { to: "User", cardinality: "N:1", on: { local: ["userId"], target: ["id"] }, onDelete: "cascade" },
            posts: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["badgeId"] } },
          },
        },
        Post: {
          store: "posts",
          key: "id",
          fields: { id: "String", authorId: "String", editorId: "String?", badgeId: "String" },
          fieldDefaults: { authorId: "system" },
          relations: {
            author: {
              to: "User",
              cardinality: "N:1",
              on: { local: ["authorId"], target: ["id"] },
              onDelete: "setDefault",
            },
            editor: {
              to: "User",
              cardinality: "N:1",
              on: { local: ["editorId"], target: ["id"] },
              onDelete: "setNull",
            },
            badge: { to: "Badge", cardinality: "N:1", on: { local: ["badgeId"], target: ["id"] }, onDelete: "cascade" },
          },
        },
      },
    });
    const env = await setup(contract);
    db = env.db;
    await env.orm["users"]!.create({ id: "a" });
    await env.orm["users"]!.create({ id: "b" });
    await env.orm["badges"]!.create({ id: "g", userId: "b" });
    await env.orm["posts"]!.create({ id: "p", authorId: "a", editorId: "b", badgeId: "g" });

    await env.orm["users"]!.where(all()).deleteAll().toArray();

    for (const store of ["users", "badges", "posts"]) expect(await getAllRows(env.db, store)).toEqual([]);
  });

  it("still checks a foreign key an earlier action set when a later action writes the row again", async () => {
    // The first action sets x to "missing" and the second nulls z. Postgres
    // checks every foreign key of a row version the transaction wrote, so the
    // dangling x is rejected even though the second write didn't touch it.
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: {
          store: "users",
          key: "id",
          fields: { id: "String" },
          relations: {
            xs: { to: "Child", cardinality: "1:N", on: { local: ["id"], target: ["x"] } },
            zs: { to: "Child", cardinality: "1:N", on: { local: ["id"], target: ["z"] } },
          },
        },
        Child: {
          store: "children",
          key: "id",
          fields: { id: "String", x: "String", z: "String?" },
          fieldDefaults: { x: "missing" },
          relations: {
            xUser: { to: "User", cardinality: "N:1", on: { local: ["x"], target: ["id"] }, onDelete: "setDefault" },
            zUser: { to: "User", cardinality: "N:1", on: { local: ["z"], target: ["id"] }, onDelete: "setNull" },
          },
        },
      },
    });
    const env = await setup(contract);
    db = env.db;
    await env.orm["users"]!.create({ id: "u" });
    await env.orm["children"]!.create({ id: "k", x: "u", z: "u" });

    await expect(env.orm["users"]!.delete("u")).rejects.toThrow(
      /FK violation on relation 'xUser': a referential action set Child 'k' to x='missing'/
    );
    expect(await getAllRows(env.db, "children")).toEqual([{ id: "k", x: "u", z: "u" }]);
  });

  it("checks another model's foreign key on the reset field inside the same transaction", async () => {
    // Child.x references both User.id and Team.id. Resetting x through the
    // user relation must check the team relation too, so the delete opens
    // the teams store as well.
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: {
          store: "users",
          key: "id",
          fields: { id: "String" },
          relations: { children: { to: "Child", cardinality: "1:N", on: { local: ["id"], target: ["x"] } } },
        },
        Team: {
          store: "teams",
          key: "id",
          fields: { id: "String" },
          relations: { children: { to: "Child", cardinality: "1:N", on: { local: ["id"], target: ["x"] } } },
        },
        Child: {
          store: "children",
          key: "id",
          fields: { id: "String", x: "String" },
          fieldDefaults: { x: "system" },
          relations: {
            user: { to: "User", cardinality: "N:1", on: { local: ["x"], target: ["id"] }, onDelete: "setDefault" },
            team: { to: "Team", cardinality: "N:1", on: { local: ["x"], target: ["id"] } },
          },
        },
      },
    });
    const env = await setup(contract);
    db = env.db;
    await env.orm["users"]!.create({ id: "system" });
    await env.orm["users"]!.create({ id: "u" });
    await env.orm["teams"]!.create({ id: "u" });
    await env.orm["children"]!.create({ id: "k", x: "u" });

    await expect(env.orm["users"]!.delete("u")).rejects.toThrow(
      /FK violation on relation 'team': a referential action set Child 'k' to x='system', but no Team/
    );
    await env.orm["teams"]!.create({ id: "system" });
    await env.orm["users"]!.delete("u");
    expect(await getAllRows(env.db, "children")).toEqual([{ id: "k", x: "system" }]);
  });

  it("resets a nullable foreign key without a default to null, as Postgres does", async () => {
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
          fields: { id: "String", authorCode: "String?" },
          relations: {
            author: {
              to: "User",
              cardinality: "N:1",
              on: { local: ["authorCode"], target: ["code"] },
              onDelete: "setDefault",
              onUpdate: "setDefault",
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

    // No child references either of these users.
    await env.orm["users"]!.delete("u-null");
    await env.orm["users"]!.delete("u-empty");
    expect(await getAllRows(env.db, "posts")).toEqual([{ id: "p1", authorCode: "used" }]);

    await env.orm["users"]!.where({ id: "u-used" }).updateFirst({ code: "changed" });
    expect(await getAllRows(env.db, "posts")).toEqual([{ id: "p1", authorCode: null }]);

    await env.orm["posts"]!.where({ id: "p1" }).updateFirst({ authorCode: "changed" });
    await env.orm["users"]!.delete("u-used");
    expect(await getAllRows(env.db, "users")).toEqual([]);
    expect(await getAllRows(env.db, "posts")).toEqual([{ id: "p1", authorCode: null }]);
  });

  it("finds no default for a foreign key named like an inherited object property", async () => {
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: { store: "users", key: "id", fields: { id: "String" } },
        Post: {
          store: "posts",
          key: "id",
          fields: { id: "String", title: "String", toString: "String?" },
          fieldDefaults: { title: "Untitled" },
          relations: {
            author: {
              to: "User",
              cardinality: "N:1",
              on: { local: ["toString"], target: ["id"] },
              onDelete: "setDefault",
            },
          },
        },
      },
    });
    const env = await setup(contract);
    db = env.db;
    await env.orm["users"]!.create({ id: "u1" });
    await env.orm["posts"]!.create({ id: "p1", title: "Untitled", toString: "u1" });

    await env.orm["users"]!.delete("u1");

    expect(await getAllRows(env.db, "posts")).toEqual([{ id: "p1", title: "Untitled", toString: null }]);
  });
});

// ── setDefault onto a unique value a deleted row holds ────────────────────────

/** Node.prevId is unique, resets to "root", and references Node.id. */
const linkedListContract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    Node: {
      store: "nodes",
      key: "id",
      fields: { id: "String", prevId: "String?", tag: "String?" },
      fieldDefaults: { prevId: "root" },
      indexes: { byPrev: { keyPath: "prevId", unique: true } },
      relations: {
        prev: { to: "Node", cardinality: "N:1", on: { local: ["prevId"], target: ["id"] }, onDelete: "setDefault" },
        next: { to: "Node", cardinality: "1:N", on: { local: ["id"], target: ["prevId"] } },
      },
    },
  },
});

/**
 * Post.owner cascades, and the unique Post.assigneeId resets to "system".
 * Comment.post cascades.
 */
const assigneeContract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    User: {
      store: "users",
      key: "id",
      fields: { id: "String" },
      relations: {
        owned: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["ownerId"] } },
        assigned: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["assigneeId"] } },
      },
    },
    Post: {
      store: "posts",
      key: "id",
      fields: { id: "String", ownerId: "String", assigneeId: "String" },
      fieldDefaults: { assigneeId: "system" },
      indexes: { byAssignee: { keyPath: "assigneeId", unique: true } },
      relations: {
        owner: { to: "User", cardinality: "N:1", on: { local: ["ownerId"], target: ["id"] }, onDelete: "cascade" },
        assignee: {
          to: "User",
          cardinality: "N:1",
          on: { local: ["assigneeId"], target: ["id"] },
          onDelete: "setDefault",
        },
        comments: { to: "Comment", cardinality: "1:N", on: { local: ["id"], target: ["postId"] } },
      },
    },
    Comment: {
      store: "comments",
      key: "id",
      fields: { id: "String", postId: "String" },
      relations: {
        post: { to: "Post", cardinality: "N:1", on: { local: ["postId"], target: ["id"] }, onDelete: "cascade" },
      },
    },
  },
});

describe("setDefault onto a unique value a deleted row holds", () => {
  it("removes a matched row early to free the value for another matched row's child", async () => {
    // Postgres removes a and b at once, so c can take a's "root".
    const env = await setup(linkedListContract);
    db = env.db;
    await env.orm["nodes"]!.create({ id: "root", prevId: null, tag: null });
    await env.orm["nodes"]!.create({ id: "a", prevId: "root", tag: "drop" });
    await env.orm["nodes"]!.create({ id: "b", prevId: null, tag: "drop" });
    await env.orm["nodes"]!.create({ id: "c", prevId: "b", tag: null });
    env.executor.writes.length = 0;

    await env.orm["nodes"]!.where({ tag: "drop" }).deleteAll().toArray();

    expect(await getAllRows(env.db, "nodes")).toEqual([
      { id: "c", prevId: "root", tag: null },
      { id: "root", prevId: null, tag: null },
    ]);
    expect(env.executor.writes).toEqual(["nodes:delete:a", "nodes:update:c", "nodes:delete:b"]);
  });

  it("still rejects two children that take the same freed value, and rolls back", async () => {
    // c takes "root" once a is removed, then y conflicts with c. Postgres
    // rejects the second update with a unique violation.
    const env = await setup(linkedListContract);
    db = env.db;
    await env.orm["nodes"]!.create({ id: "root", prevId: null, tag: null });
    await env.orm["nodes"]!.create({ id: "a", prevId: "root", tag: "drop" });
    await env.orm["nodes"]!.create({ id: "b", prevId: null, tag: "drop" });
    await env.orm["nodes"]!.create({ id: "c", prevId: "b", tag: null });
    await env.orm["nodes"]!.create({ id: "x", prevId: null, tag: "drop" });
    await env.orm["nodes"]!.create({ id: "y", prevId: "x", tag: null });
    const before = await getAllRows(env.db, "nodes");
    env.executor.writes.length = 0;

    await expect(env.orm["nodes"]!.where({ tag: "drop" }).deleteAll().toArray()).rejects.toThrow(/ConstraintError/);
    expect(await getAllRows(env.db, "nodes")).toEqual(before);
    // c took the freed value; y's update is the one that failed.
    expect(env.executor.writes).toEqual(["nodes:delete:a", "nodes:update:c", "nodes:update:y"]);
  });

  it("removes the deleted row itself first when its child takes its value", async () => {
    // Removing a from root → a → b links b to root, the value a held.
    const env = await setup(linkedListContract);
    db = env.db;
    await env.orm["nodes"]!.create({ id: "root", prevId: null, tag: null });
    await env.orm["nodes"]!.create({ id: "a", prevId: "root", tag: null });
    await env.orm["nodes"]!.create({ id: "b", prevId: "a", tag: null });
    env.executor.writes.length = 0;

    await env.orm["nodes"]!.delete("a");

    expect(await getAllRows(env.db, "nodes")).toEqual([
      { id: "b", prevId: "root", tag: null },
      { id: "root", prevId: null, tag: null },
    ]);
    expect(env.executor.writes).toEqual(["nodes:delete:a", "nodes:update:b"]);
  });

  it("matches a Decimal value the deleted row spells differently", async () => {
    // a holds prevRef "1.00", which equals the default 1 as a number, so b
    // can take it only once a is gone.
    const contract = defineOlderContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        Node: {
          store: "nodes",
          key: "id",
          fields: { id: "String", ref: "Decimal", prevRef: "Decimal?" },
          fieldDefaults: { prevRef: "1" },
          indexes: { byRef: { keyPath: "ref", unique: true }, byPrev: { keyPath: "prevRef", unique: true } },
          relations: {
            prev: {
              to: "Node",
              cardinality: "N:1",
              on: { local: ["prevRef"], target: ["ref"] },
              onDelete: "setDefault",
            },
            next: { to: "Node", cardinality: "1:N", on: { local: ["ref"], target: ["prevRef"] } },
          },
        },
      },
    });
    const env = await setup(contract);
    db = env.db;
    await env.orm["nodes"]!.create({ id: "root", ref: "1", prevRef: null });
    await env.orm["nodes"]!.create({ id: "a", ref: "2", prevRef: "1.00" });
    await env.orm["nodes"]!.create({ id: "b", ref: "3", prevRef: "2" });

    await env.orm["nodes"]!.delete("a");

    expect(await getAllRows(env.db, "nodes")).toEqual([
      { id: "b", ref: "3", prevRef: "1" },
      { id: "root", ref: "1", prevRef: null },
    ]);
  });

  it("refuses to remove a row early while a setNull action still has to change a row that references it", async () => {
    // Postgres accepts this delete. The client can't tell yet whether a later
    // action deletes the note, whose delete must reach the outbox before a's.
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        Node: {
          store: "nodes",
          key: "id",
          fields: { id: "String", prevId: "String?" },
          fieldDefaults: { prevId: "root" },
          indexes: { byPrev: { keyPath: "prevId", unique: true } },
          relations: {
            prev: { to: "Node", cardinality: "N:1", on: { local: ["prevId"], target: ["id"] }, onDelete: "setDefault" },
            next: { to: "Node", cardinality: "1:N", on: { local: ["id"], target: ["prevId"] } },
            notes: { to: "Note", cardinality: "1:N", on: { local: ["id"], target: ["nodeId"] } },
          },
        },
        Note: {
          store: "notes",
          key: "id",
          fields: { id: "String", nodeId: "String?" },
          relations: {
            node: { to: "Node", cardinality: "N:1", on: { local: ["nodeId"], target: ["id"] }, onDelete: "setNull" },
          },
        },
      },
    });
    const env = await setup(contract);
    db = env.db;
    await env.orm["nodes"]!.create({ id: "root", prevId: null });
    await env.orm["nodes"]!.create({ id: "a", prevId: "root" });
    await env.orm["nodes"]!.create({ id: "b", prevId: "a" });
    await env.orm["notes"]!.create({ id: "n", nodeId: "a" });
    const before = await getAllRows(env.db, "nodes");

    await expect(env.orm["nodes"]!.delete("a")).rejects.toThrow(
      "Cannot set Node 'b' to its default on relation 'next': Node 'a', which this delete also removes, " +
        "still holds that value in unique index 'byPrev', and rows still reference it through actions that haven't run. " +
        "Change or delete the rows that reference Node 'a' first, then retry."
    );
    expect(await getAllRows(env.db, "nodes")).toEqual(before);
    expect(await getAllRows(env.db, "notes")).toEqual([{ id: "n", nodeId: "a" }]);
  });

  it("names the deleted row below the holder that still has references to resolve", async () => {
    // Deleting u cascades to p1 and then to v. p1's cascade reaches c1 before
    // v resets p2 to "system", which p1 holds. c1's own cascade to r1 hasn't
    // run, so p1 can't leave its store yet.
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: {
          store: "users",
          key: "id",
          fields: { id: "String", managerId: "String?" },
          relations: {
            owned: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["ownerId"] } },
            assigned: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["assigneeId"] } },
            reports: { to: "User", cardinality: "1:N", on: { local: ["id"], target: ["managerId"] } },
            manager: {
              to: "User",
              cardinality: "N:1",
              on: { local: ["managerId"], target: ["id"] },
              onDelete: "cascade",
            },
          },
        },
        Post: {
          store: "posts",
          key: "id",
          fields: { id: "String", ownerId: "String", assigneeId: "String" },
          fieldDefaults: { assigneeId: "system" },
          indexes: { byAssignee: { keyPath: "assigneeId", unique: true } },
          relations: {
            owner: { to: "User", cardinality: "N:1", on: { local: ["ownerId"], target: ["id"] }, onDelete: "cascade" },
            assignee: {
              to: "User",
              cardinality: "N:1",
              on: { local: ["assigneeId"], target: ["id"] },
              onDelete: "setDefault",
            },
            comments: { to: "Comment", cardinality: "1:N", on: { local: ["id"], target: ["postId"] } },
          },
        },
        Comment: {
          store: "comments",
          key: "id",
          fields: { id: "String", postId: "String" },
          relations: {
            post: { to: "Post", cardinality: "N:1", on: { local: ["postId"], target: ["id"] }, onDelete: "cascade" },
            replies: { to: "Reply", cardinality: "1:N", on: { local: ["id"], target: ["commentId"] } },
          },
        },
        Reply: {
          store: "replies",
          key: "id",
          fields: { id: "String", commentId: "String" },
          relations: {
            comment: {
              to: "Comment",
              cardinality: "N:1",
              on: { local: ["commentId"], target: ["id"] },
              onDelete: "cascade",
            },
          },
        },
      },
    });
    const env = await setup(contract);
    db = env.db;
    await env.orm["users"]!.create({ id: "system", managerId: null });
    await env.orm["users"]!.create({ id: "u", managerId: null });
    await env.orm["users"]!.create({ id: "v", managerId: "u" });
    await env.orm["users"]!.create({ id: "other", managerId: null });
    await env.orm["posts"]!.create({ id: "p1", ownerId: "u", assigneeId: "system" });
    await env.orm["posts"]!.create({ id: "p2", ownerId: "other", assigneeId: "v" });
    await env.orm["comments"]!.create({ id: "c1", postId: "p1" });
    await env.orm["replies"]!.create({ id: "r1", commentId: "c1" });

    await expect(env.orm["users"]!.delete("u")).rejects.toThrow(
      "Cannot set Post 'p2' to its default on relation 'assigned': Post 'p1', which this delete also removes, " +
        "still holds that value in unique index 'byAssignee', and Comment 'c1', which it removes with it, " +
        "is still referenced through actions that haven't run. Change or delete the rows that reference Comment 'c1' first, then retry."
    );
    expect(await getAllRows(env.db, "users")).toHaveLength(4);
    expect(await getAllRows(env.db, "replies")).toHaveLength(1);
  });

  it("removes a cascaded row early when no row references it", async () => {
    // The owner cascade reaches p1, which holds "system". The assignee reset
    // then gives p2 that value. Postgres has already removed p1.
    const env = await setup(assigneeContract);
    db = env.db;
    await env.orm["users"]!.create({ id: "system" });
    await env.orm["users"]!.create({ id: "u" });
    await env.orm["users"]!.create({ id: "other" });
    await env.orm["posts"]!.create({ id: "p1", ownerId: "u", assigneeId: "system" });
    await env.orm["posts"]!.create({ id: "p2", ownerId: "other", assigneeId: "u" });
    env.executor.writes.length = 0;

    await env.orm["users"]!.delete("u");

    expect(await getAllRows(env.db, "posts")).toEqual([{ id: "p2", ownerId: "other", assigneeId: "system" }]);
    expect(env.executor.writes).toEqual(["posts:delete:p1", "posts:update:p2", "users:delete:u"]);
  });

  it("removes the deleted rows below a holder with it, once each and children first", async () => {
    // Deleting u cascades to v, then to x. p1 and p3 hold (system, slot), and
    // u holds mentorId "system". Each must leave its store before p2, p4 and
    // w take those values, after the deleted rows that reference it. p3 is
    // found only after p1 has left. Postgres accepts this delete.
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: {
          store: "users",
          key: "id",
          fields: { id: "String", managerId: "String?", mentorId: "String?" },
          fieldDefaults: { mentorId: "system" },
          indexes: { byMentor: { keyPath: "mentorId", unique: true } },
          relations: {
            owned: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["ownerId"] } },
            assigned: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["assigneeId"] } },
            reports: { to: "User", cardinality: "1:N", on: { local: ["id"], target: ["managerId"] } },
            mentees: { to: "User", cardinality: "1:N", on: { local: ["id"], target: ["mentorId"] } },
            manager: {
              to: "User",
              cardinality: "N:1",
              on: { local: ["managerId"], target: ["id"] },
              onDelete: "cascade",
            },
            mentor: {
              to: "User",
              cardinality: "N:1",
              on: { local: ["mentorId"], target: ["id"] },
              onDelete: "setDefault",
            },
          },
        },
        Post: {
          store: "posts",
          key: "id",
          fields: { id: "String", ownerId: "String", assigneeId: "String", slot: "Int" },
          fieldDefaults: { assigneeId: "system" },
          indexes: { byAssigneeSlot: { keyPath: ["assigneeId", "slot"], unique: true } },
          relations: {
            owner: { to: "User", cardinality: "N:1", on: { local: ["ownerId"], target: ["id"] }, onDelete: "cascade" },
            assignee: {
              to: "User",
              cardinality: "N:1",
              on: { local: ["assigneeId"], target: ["id"] },
              onDelete: "setDefault",
            },
            comments: { to: "Comment", cardinality: "1:N", on: { local: ["id"], target: ["postId"] } },
          },
        },
        Comment: {
          store: "comments",
          key: "id",
          fields: { id: "String", postId: "String" },
          relations: {
            post: { to: "Post", cardinality: "N:1", on: { local: ["postId"], target: ["id"] }, onDelete: "cascade" },
          },
        },
      },
    });
    const env = await setup(contract);
    db = env.db;
    await env.orm["users"]!.create({ id: "system", managerId: null, mentorId: null });
    await env.orm["users"]!.create({ id: "other", managerId: null, mentorId: null });
    await env.orm["users"]!.create({ id: "u", managerId: null, mentorId: "system" });
    await env.orm["users"]!.create({ id: "v", managerId: "u", mentorId: null });
    await env.orm["users"]!.create({ id: "x", managerId: "v", mentorId: null });
    await env.orm["users"]!.create({ id: "w", managerId: null, mentorId: "x" });
    await env.orm["posts"]!.create({ id: "p1", ownerId: "u", assigneeId: "system", slot: 1 });
    await env.orm["posts"]!.create({ id: "p2", ownerId: "other", assigneeId: "v", slot: 1 });
    await env.orm["posts"]!.create({ id: "p3", ownerId: "x", assigneeId: "system", slot: 2 });
    await env.orm["posts"]!.create({ id: "p4", ownerId: "other", assigneeId: "x", slot: 2 });
    await env.orm["comments"]!.create({ id: "c1", postId: "p1" });
    env.executor.writes.length = 0;

    await env.orm["users"]!.delete("u");

    expect(await getAllRows(env.db, "users")).toEqual([
      { id: "other", managerId: null, mentorId: null },
      { id: "system", managerId: null, mentorId: null },
      { id: "w", managerId: null, mentorId: "system" },
    ]);
    expect(await getAllRows(env.db, "posts")).toEqual([
      { id: "p2", ownerId: "other", assigneeId: "system", slot: 1 },
      { id: "p4", ownerId: "other", assigneeId: "system", slot: 2 },
    ]);
    expect(await getAllRows(env.db, "comments")).toEqual([]);
    expect(env.executor.writes).toEqual([
      "comments:delete:c1",
      "posts:delete:p1",
      "posts:update:p2",
      "posts:delete:p3",
      "posts:update:p4",
      "users:delete:x",
      "users:delete:v",
      "users:delete:u",
      "users:update:w",
    ]);
  });

  it("refuses when the holder's own cascades haven't run yet", async () => {
    // p1's comment must leave the outbox before p1, but p1's cascade to it
    // runs later in the queue. Postgres accepts this delete; the client
    // refuses it rather than write the deletes out of order.
    const env = await setup(assigneeContract);
    db = env.db;
    await env.orm["users"]!.create({ id: "system" });
    await env.orm["users"]!.create({ id: "u" });
    await env.orm["users"]!.create({ id: "other" });
    await env.orm["posts"]!.create({ id: "p1", ownerId: "u", assigneeId: "system" });
    await env.orm["posts"]!.create({ id: "p2", ownerId: "other", assigneeId: "u" });
    await env.orm["comments"]!.create({ id: "c1", postId: "p1" });

    await expect(env.orm["users"]!.delete("u")).rejects.toThrow(
      "Cannot set Post 'p2' to its default on relation 'assigned': Post 'p1', which this delete also removes, " +
        "still holds that value in unique index 'byAssignee', and rows still reference it through actions that haven't run. " +
        "Change or delete the rows that reference Post 'p1' first, then retry."
    );
    expect(await getAllRows(env.db, "posts")).toHaveLength(2);
    expect(await getAllRows(env.db, "comments")).toHaveLength(1);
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

    await orm["users"]!.where({ id: "u1" }).updateFirst({ slug: "alice2" });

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

    await orm["posts"]!.where(all()).updateAll({ title: "c" }).toArray();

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

  it("reads the parent row after a self-referencing onUpdate cascade before running nested writes", async () => {
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        Employee: {
          store: "employees",
          key: "id",
          fields: { id: "String", slug: "String", managerSlug: "String?" },
          indexes: {
            bySlug: { keyPath: "slug", unique: true },
            byManagerSlug: { keyPath: "managerSlug", unique: true },
          },
          relations: {
            reports: { to: "Employee", cardinality: "1:N", on: { local: ["slug"], target: ["managerSlug"] } },
            manager: {
              to: "Employee",
              cardinality: "N:1",
              on: { local: ["managerSlug"], target: ["slug"] },
              onUpdate: "cascade",
            },
            badges: {
              to: "Badge",
              cardinality: "1:N",
              on: { local: ["managerSlug"], target: ["employeeManagerSlug"] },
            },
          },
        },
        Badge: {
          store: "badges",
          key: "id",
          fields: { id: "String", employeeManagerSlug: "String" },
          relations: {
            employee: {
              to: "Employee",
              cardinality: "N:1",
              on: { local: ["employeeManagerSlug"], target: ["managerSlug"] },
            },
          },
        },
      },
    });
    const env = await setup(contract);
    db = env.db;
    await env.orm["employees"]!.create({ id: "e1", slug: "old", managerSlug: null });
    await env.orm["employees"]!.where({ id: "e1" }).updateFirst({ managerSlug: "old" });

    const returned = await env.orm["employees"]!.where({ id: "e1" }).updateFirst({
      slug: "new",
      badges: (b: { create(rows: readonly Record<string, unknown>[]): unknown }) => b.create([{ id: "b1" }]),
    });

    // The return value stays the row the initial write produced (like Postgres RETURNING),
    // while the nested badge sees the cascaded managerSlug in the store.
    expect(returned).toEqual({ id: "e1", slug: "new", managerSlug: "old" });
    expect(await getAllRows(env.db, "employees")).toEqual([{ id: "e1", slug: "new", managerSlug: "new" }]);
    expect(await getAllRows(env.db, "badges")).toEqual([{ id: "b1", employeeManagerSlug: "new" }]);
  });

  it("opens the stores a self-referencing cascade reaches through another field", async () => {
    // e1's new slug cascades to e2.managerSlug, which badges reference and
    // cascade from in turn. Postgres updates both rows.
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        Employee: {
          store: "employees",
          key: "id",
          fields: { id: "String", slug: "String", managerSlug: "String?" },
          indexes: {
            bySlug: { keyPath: "slug", unique: true },
            byManagerSlug: { keyPath: "managerSlug", unique: true },
          },
          relations: {
            reports: { to: "Employee", cardinality: "1:N", on: { local: ["slug"], target: ["managerSlug"] } },
            manager: {
              to: "Employee",
              cardinality: "N:1",
              on: { local: ["managerSlug"], target: ["slug"] },
              onUpdate: "cascade",
            },
            badges: { to: "Badge", cardinality: "1:N", on: { local: ["managerSlug"], target: ["managerSlug"] } },
          },
        },
        Badge: {
          store: "badges",
          key: "id",
          fields: { id: "String", managerSlug: "String" },
          relations: {
            employee: {
              to: "Employee",
              cardinality: "N:1",
              on: { local: ["managerSlug"], target: ["managerSlug"] },
              onUpdate: "cascade",
            },
          },
        },
      },
    });
    const env = await setup(contract);
    db = env.db;
    await env.orm["employees"]!.create({ id: "e1", slug: "old", managerSlug: null });
    await env.orm["employees"]!.create({ id: "e2", slug: "e2", managerSlug: "old" });
    await env.orm["badges"]!.create({ id: "b1", managerSlug: "old" });

    await env.orm["employees"]!.where({ id: "e1" }).updateFirst({ slug: "new" });

    expect(await getAllRows(env.db, "employees")).toEqual([
      { id: "e1", slug: "new", managerSlug: null },
      { id: "e2", slug: "e2", managerSlug: "new" },
    ]);
    expect(await getAllRows(env.db, "badges")).toEqual([{ id: "b1", managerSlug: "new" }]);
  });

  it("checks a reset child against the values a later cascade gave it", async () => {
    // Child.x resets to "def" through Parent.a, then the cascade through
    // Parent.b, whose old value is "def", moves it to "new". Postgres checks
    // only the child's latest values and commits.
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        Parent: {
          store: "parents",
          key: "id",
          fields: { id: "String", a: "String", b: "String" },
          indexes: { byA: { keyPath: "a", unique: true }, byB: { keyPath: "b", unique: true } },
          relations: {
            viaA: { to: "Child", cardinality: "1:N", on: { local: ["a"], target: ["x"] } },
            viaB: { to: "Child", cardinality: "1:N", on: { local: ["b"], target: ["x"] } },
          },
        },
        Child: {
          store: "children",
          key: "id",
          fields: { id: "String", x: "String" },
          fieldDefaults: { x: "def" },
          relations: {
            pa: { to: "Parent", cardinality: "N:1", on: { local: ["x"], target: ["a"] }, onUpdate: "setDefault" },
            pb: { to: "Parent", cardinality: "N:1", on: { local: ["x"], target: ["b"] }, onUpdate: "cascade" },
          },
        },
      },
    });
    const env = await setup(contract);
    db = env.db;
    await env.orm["parents"]!.create({ id: "p1", a: "old", b: "def" });
    await env.orm["parents"]!.create({ id: "p2", a: "spare", b: "old" });
    await env.orm["children"]!.create({ id: "k", x: "old" });

    await env.orm["parents"]!.where({ id: "p1" }).updateFirst({ a: "new", b: "new" });

    expect(await getAllRows(env.db, "children")).toEqual([{ id: "k", x: "new" }]);
  });

  describe("a key another row takes back", () => {
    // Updating p1 to code "B" and alt "W" first resets p2, whose code
    // referenced p1's old alt, to the default code "A". That is the code p1
    // gave up, so when the Zchild action runs, c1 still references a Parent.
    // Postgres's NO ACTION check, and its recheck after SET DEFAULT, look for
    // such a row before they report children. RESTRICT doesn't.
    function keyReturnContract(zchildOnUpdate: "noAction" | "restrict" | "setDefault") {
      return defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          Parent: {
            store: "parent",
            key: "id",
            fields: { id: "String", code: "String?", alt: "String?" },
            fieldDefaults: { code: "A" },
            indexes: { byCode: { keyPath: "code", unique: true }, byAlt: { keyPath: "alt", unique: true } },
            relations: {
              ref: {
                to: "Parent",
                cardinality: "N:1",
                on: { local: ["code"], target: ["alt"] },
                onUpdate: "setDefault",
              },
              referrers: { to: "Parent", cardinality: "1:N", on: { local: ["alt"], target: ["code"] } },
              zchildren: { to: "Zchild", cardinality: "1:N", on: { local: ["code"], target: ["code"] } },
            },
          },
          Zchild: {
            store: "zchild",
            key: "id",
            fields: { id: "String", code: "String" },
            fieldDefaults: { code: "A" },
            relations: {
              parent: {
                to: "Parent",
                cardinality: "N:1",
                on: { local: ["code"], target: ["code"] },
                onUpdate: zchildOnUpdate,
              },
            },
          },
        },
      });
    }

    async function seed(zchildOnUpdate: "noAction" | "restrict" | "setDefault") {
      const env = await setup(keyReturnContract(zchildOnUpdate));
      db = env.db;
      await env.orm["parent"]!.create({ id: "p3", code: null, alt: "A" });
      await env.orm["parent"]!.create({ id: "p4", code: null, alt: "B" });
      await env.orm["parent"]!.create({ id: "p1", code: "A", alt: "V" });
      await env.orm["parent"]!.create({ id: "p2", code: "V", alt: null });
      await env.orm["zchild"]!.create({ id: "c1", code: "A" });
      return env;
    }

    const updated = [
      { id: "p1", code: "B", alt: "W" },
      { id: "p2", code: "A", alt: null },
      { id: "p3", code: null, alt: "A" },
      { id: "p4", code: null, alt: "B" },
    ];

    it("lets NoAction pass", async () => {
      const env = await seed("noAction");

      await env.orm["parent"]!.where({ id: "p1" }).updateFirst({ code: "B", alt: "W" });

      expect(await getAllRows(env.db, "parent")).toEqual(updated);
      expect(await getAllRows(env.db, "zchild")).toEqual([{ id: "c1", code: "A" }]);
    });

    it("lets the recheck after SetDefault pass", async () => {
      const env = await seed("setDefault");

      await env.orm["parent"]!.where({ id: "p1" }).updateFirst({ code: "B", alt: "W" });

      expect(await getAllRows(env.db, "parent")).toEqual(updated);
      expect(await getAllRows(env.db, "zchild")).toEqual([{ id: "c1", code: "A" }]);
    });

    it("still rejects Restrict", async () => {
      const env = await seed("restrict");
      const before = await getAllRows(env.db, "parent");

      await expect(env.orm["parent"]!.where({ id: "p1" }).updateFirst({ code: "B", alt: "W" })).rejects.toThrow(
        "Cannot update Parent 'p1': changing field(s) code is blocked, because child records on relation 'zchildren' still reference the old values."
      );
      expect(await getAllRows(env.db, "parent")).toEqual(before);
    });
  });

  it("checks a cascaded child's other foreign key on the same field", async () => {
    // The cascade through Parent.a moves Child.x to "new". The foreign key to
    // Parent.b uses the same field and no Parent has b = "new", so Postgres
    // rejects the update.
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        Parent: {
          store: "parents",
          key: "id",
          fields: { id: "String", a: "String", b: "String" },
          indexes: { byA: { keyPath: "a", unique: true }, byB: { keyPath: "b", unique: true } },
          relations: {
            viaA: { to: "Child", cardinality: "1:N", on: { local: ["a"], target: ["x"] } },
            viaB: { to: "Child", cardinality: "1:N", on: { local: ["b"], target: ["x"] } },
          },
        },
        Child: {
          store: "children",
          key: "id",
          fields: { id: "String", x: "String" },
          relations: {
            pa: { to: "Parent", cardinality: "N:1", on: { local: ["x"], target: ["a"] }, onUpdate: "cascade" },
            pb: { to: "Parent", cardinality: "N:1", on: { local: ["x"], target: ["b"] } },
          },
        },
      },
    });
    const env = await setup(contract);
    db = env.db;
    await env.orm["parents"]!.create({ id: "p1", a: "old", b: "old" });
    await env.orm["children"]!.create({ id: "k", x: "old" });

    await expect(env.orm["parents"]!.where({ id: "p1" }).updateFirst({ a: "new" })).rejects.toThrow(
      "FK violation on relation 'pb': a referential action set Child 'k' to x='new', but no Parent with b='new' exists."
    );
    expect(await getAllRows(env.db, "parents")).toEqual([{ id: "p1", a: "old", b: "old" }]);
    expect(await getAllRows(env.db, "children")).toEqual([{ id: "k", x: "old" }]);
  });

  it("doesn't build a setDefault default when no child references the old value", async () => {
    // Postgres runs the action over zero rows, so the missing default never matters.
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: {
          store: "users",
          key: "id",
          fields: { id: "String", slug: "String?" },
          indexes: { bySlug: { keyPath: "slug", unique: true } },
          relations: { posts: { to: "Post", cardinality: "1:N", on: { local: ["slug"], target: ["authorSlug"] } } },
        },
        Post: {
          store: "posts",
          key: "id",
          fields: { id: "String", authorSlug: "String?" },
          relations: {
            author: {
              to: "User",
              cardinality: "N:1",
              on: { local: ["authorSlug"], target: ["slug"] },
              onUpdate: "setDefault",
            },
          },
        },
      },
    });
    const env = await setup(contract);
    db = env.db;
    await env.orm["users"]!.create({ id: "u-null", slug: null });
    await env.orm["users"]!.create({ id: "u-empty", slug: "empty" });

    await env.orm["users"]!.where({ id: "u-null" }).updateFirst({ slug: "from-null" });
    await env.orm["users"]!.where({ id: "u-empty" }).updateFirst({ slug: "empty2" });

    expect(await getAllRows(env.db, "users")).toEqual([
      { id: "u-empty", slug: "empty2" },
      { id: "u-null", slug: "from-null" },
    ]);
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

    await env.orm["orgs"]!.where({ id: "o1" }).updateFirst({ code: "acme2" });

    expect(await getAllRows(env.db, "teams")).toEqual([{ id: "t1", orgCode: "fallback", slug: "core" }]);
    expect(await getAllRows(env.db, "members")).toEqual([{ id: "m1", teamOrg: "fallback", teamSlug: "core" }]);
    expect(env.executor.writes).toEqual(["orgs:update:o1", "teams:update:t1", "members:update:m1"]);
  });

  it("runs the child's own onUpdate cascade after a setDefault on delete", async () => {
    const env = await seed(teamContract({ teamOnDelete: "setDefault", memberOnUpdate: "cascade" }));
    await env.orm["orgs"]!.create({ id: "o2", code: "fallback" });
    env.executor.writes.length = 0;

    await env.orm["orgs"]!.delete("o1");

    expect(await getAllRows(env.db, "members")).toEqual([{ id: "m1", teamOrg: "fallback", teamSlug: "core" }]);
    expect(env.executor.writes).toEqual(["teams:update:t1", "members:update:m1", "orgs:delete:o1"]);
  });

  it("runs the child's own onUpdate cascade after a setNull on update", async () => {
    const env = await seed(teamContract({ teamOnUpdate: "setNull", memberOnUpdate: "cascade" }));

    await env.orm["orgs"]!.where({ id: "o1" }).updateFirst({ code: "acme2" });

    expect(await getAllRows(env.db, "members")).toEqual([{ id: "m1", teamOrg: null, teamSlug: "core" }]);
    expect(env.executor.writes).toEqual(["orgs:update:o1", "teams:update:t1", "members:update:m1"]);
  });

  // Postgres queues each reset team's onUpdate behind the rows already queued,
  // so both teams are written before either member.
  it("queues the child's own onUpdate behind the other rows the setNull resets", async () => {
    const env = await seed(teamContract({ teamOnDelete: "setNull", memberOnUpdate: "cascade" }));
    await env.orm["teams"]!.create({ id: "t2", orgCode: "acme", slug: "web" });
    await env.orm["members"]!.create({ id: "m2", teamOrg: "acme", teamSlug: "web" });
    env.executor.writes.length = 0;

    await env.orm["orgs"]!.delete("o1");

    expect(env.executor.writes).toEqual([
      "teams:update:t1",
      "teams:update:t2",
      "members:update:m1",
      "members:update:m2",
      "orgs:delete:o1",
    ]);
  });
});

/**
 * users ← slots ← widgets. A slot is deleted through `doomedBy` and reset
 * through `owner`, and widgets cascade both ways from the slot. Postgres
 * deletes `gone`'s widget before `kept`'s update cascades onto the unique
 * value that widget held.
 */
const slotModels = {
  User: { store: "users", key: "id", fields: { id: "String" } },
  Slot: {
    store: "slots",
    key: "id",
    fields: { id: "String", a: "String", b: "String", doomedBy: "String?" },
    fieldDefaults: { a: "d" },
    indexes: { byAB: { keyPath: ["a", "b"], unique: true } },
    relations: {
      doomer: { to: "User", cardinality: "N:1", on: { local: ["doomedBy"], target: ["id"] }, onDelete: "cascade" },
      owner: { to: "User", cardinality: "N:1", on: { local: ["a"], target: ["id"] }, onDelete: "setDefault" },
    },
  },
  Widget: {
    store: "widgets",
    key: "id",
    fields: { id: "String", a: "String", b: "String" },
    indexes: { byA: { keyPath: "a", unique: true } },
    relations: {
      slot: {
        to: "Slot",
        cardinality: "N:1",
        on: { local: ["a", "b"], target: ["a", "b"] },
        onDelete: "cascade",
        onUpdate: "cascade",
      },
    },
  },
} as const;

const slotContract = defineContract({ family: idbFamilyPack, target: idbTargetPack, models: slotModels });

describe("a cascade inside a delete", () => {
  it("takes a unique value a row the delete removes still holds", async () => {
    const env = await setup(slotContract);
    db = env.db;
    await env.orm["users"]!.create({ id: "p" });
    await env.orm["users"]!.create({ id: "d" });
    await env.orm["slots"]!.create({ id: "kept", a: "p", b: "1", doomedBy: null });
    await env.orm["slots"]!.create({ id: "gone", a: "d", b: "2", doomedBy: "p" });
    await env.orm["widgets"]!.create({ id: "wk", a: "p", b: "1" });
    await env.orm["widgets"]!.create({ id: "wg", a: "d", b: "2" });

    await env.orm["users"]!.delete("p");

    expect(await getAllRows(env.db, "slots")).toEqual([{ id: "kept", a: "d", b: "1", doomedBy: null }]);
    expect(await getAllRows(env.db, "widgets")).toEqual([{ id: "wk", a: "d", b: "1" }]);
  });

  it("refuses when a row still references the widget that holds the value", async () => {
    const env = await setup(
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          ...slotModels,
          Part: {
            store: "parts",
            key: "id",
            fields: { id: "String", widgetId: "String" },
            relations: {
              widget: { to: "Widget", cardinality: "N:1", on: { local: ["widgetId"], target: ["id"] } },
            },
          },
        },
      })
    );
    db = env.db;
    await env.orm["users"]!.create({ id: "p" });
    await env.orm["users"]!.create({ id: "d" });
    await env.orm["slots"]!.create({ id: "kept", a: "p", b: "1", doomedBy: null });
    await env.orm["slots"]!.create({ id: "gone", a: "d", b: "2", doomedBy: "p" });
    await env.orm["widgets"]!.create({ id: "wk", a: "p", b: "1" });
    await env.orm["widgets"]!.create({ id: "wg", a: "d", b: "2" });
    await env.orm["parts"]!.create({ id: "x", widgetId: "wg" });

    await expect(env.orm["users"]!.delete("p")).rejects.toThrow(
      "Cannot set Widget 'wk' to its parent's new values on relation 'Widget.slot': Widget 'wg', which this delete also removes, " +
        "still holds that value in unique index 'byA', and rows still reference it through actions that haven't run. " +
        "Change or delete the rows that reference Widget 'wg' first, then retry."
    );
    expect(await getAllRows(env.db, "widgets")).toHaveLength(2);
  });
});

describe("rows an action writes, one at a time", () => {
  // Postgres runs a reset row's own actions and then its foreign-key check
  // before it moves on to the next row. t1's default org doesn't exist, so
  // its check fails before t2's member can restrict t2's reset.
  it("checks each reset row's foreign key before the next row's actions", async () => {
    const env = await setup(teamContract({ teamOnDelete: "setDefault", memberOnUpdate: "restrict" }));
    db = env.db;
    await env.orm["orgs"]!.create({ id: "o1", code: "acme" });
    await env.orm["teams"]!.create({ id: "t1", orgCode: "acme", slug: "a" });
    await env.orm["teams"]!.create({ id: "t2", orgCode: "acme", slug: "b" });
    await env.orm["members"]!.create({ id: "m2", teamOrg: "acme", teamSlug: "b" });

    await expect(env.orm["orgs"]!.delete("o1")).rejects.toThrow(/Team 't1'/);
    expect(await getAllRows(env.db, "orgs")).toHaveLength(1);
  });

  // t1's reset both strands its member and points at a missing org. Postgres
  // reports the member, because a row's actions run before its own check.
  it("runs a reset row's own actions before its foreign-key check", async () => {
    const env = await setup(teamContract({ teamOnDelete: "setDefault", memberOnUpdate: "restrict" }));
    db = env.db;
    await env.orm["orgs"]!.create({ id: "o1", code: "acme" });
    await env.orm["teams"]!.create({ id: "t1", orgCode: "acme", slug: "a" });
    await env.orm["members"]!.create({ id: "m1", teamOrg: "acme", teamSlug: "a" });

    await expect(env.orm["orgs"]!.delete("o1")).rejects.toThrow(/Cannot update Team 't1'.*relation 'members'/);
    expect(await getAllRows(env.db, "teams")).toEqual([{ id: "t1", orgCode: "acme", slug: "a" }]);
  });
});

/**
 * orgs ← teams ← members ← badges. A team's reset org nulls the key members
 * reference, a member's reset team nulls the key badges reference, and badges
 * cascade. The update must open every store along the chain.
 */
const chainContract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    Org: {
      store: "orgs",
      key: "id",
      fields: { id: "String", code: "String" },
      indexes: { byCode: { keyPath: "code", unique: true } },
    },
    Team: {
      store: "teams",
      key: "id",
      fields: { id: "String", orgCode: "String?", slug: "String" },
      indexes: { byOrgSlug: { keyPath: ["orgCode", "slug"], unique: true } },
      relations: {
        org: { to: "Org", cardinality: "N:1", on: { local: ["orgCode"], target: ["code"] }, onUpdate: "setNull" },
      },
    },
    Member: {
      store: "members",
      key: "id",
      fields: { id: "String", teamOrg: "String?", teamSlug: "String?", name: "String" },
      indexes: { byTeamName: { keyPath: ["teamOrg", "teamSlug", "name"], unique: true } },
      relations: {
        team: {
          to: "Team",
          cardinality: "N:1",
          on: { local: ["teamOrg", "teamSlug"], target: ["orgCode", "slug"] },
          onUpdate: "setNull",
        },
      },
    },
    Badge: {
      store: "badges",
      key: "id",
      fields: { id: "String", memberOrg: "String?", memberSlug: "String?", memberName: "String" },
      relations: {
        member: {
          to: "Member",
          cardinality: "N:1",
          on: { local: ["memberOrg", "memberSlug", "memberName"], target: ["teamOrg", "teamSlug", "name"] },
          onUpdate: "cascade",
        },
      },
    },
  },
});

describe("a chain of setNull actions", () => {
  it("reaches a row three relations away", async () => {
    const env = await setup(chainContract);
    db = env.db;
    await env.orm["orgs"]!.create({ id: "o1", code: "acme" });
    await env.orm["teams"]!.create({ id: "t1", orgCode: "acme", slug: "core" });
    await env.orm["members"]!.create({ id: "m1", teamOrg: "acme", teamSlug: "core", name: "ann" });
    await env.orm["badges"]!.create({ id: "b1", memberOrg: "acme", memberSlug: "core", memberName: "ann" });

    await env.orm["orgs"]!.where({ id: "o1" }).updateFirst({ code: "acme2" });

    expect(await getAllRows(env.db, "badges")).toEqual([
      { id: "b1", memberOrg: null, memberSlug: null, memberName: "ann" },
    ]);
  });
});

/**
 * The same chain, where members also reference their org directly with
 * `onDelete: Cascade`. Postgres runs the members' cascade first, since
 * `members` sorts before `teams`, so by the time the teams are reset the
 * cascaded members are already gone.
 */
function memberOrgContract(memberOnUpdate: "cascade" | "restrict" | "setDefault") {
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
        indexes: { byOrgSlug: { keyPath: ["orgCode", "slug"], unique: true } },
        relations: {
          org: { to: "Org", cardinality: "N:1", on: { local: ["orgCode"], target: ["code"] }, onDelete: "setNull" },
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
        fields: { id: "String", orgId: "String", teamOrg: "String?", teamSlug: "String" },
        fieldDefaults: { teamOrg: "fallback", teamSlug: "core" },
        indexes: { byTeam: { keyPath: ["teamOrg", "teamSlug"], unique: true } },
        relations: {
          org: { to: "Org", cardinality: "N:1", on: { local: ["orgId"], target: ["id"] }, onDelete: "cascade" },
          team: {
            to: "Team",
            cardinality: "N:1",
            on: { local: ["teamOrg", "teamSlug"], target: ["orgCode", "slug"] },
            onUpdate: memberOnUpdate,
          },
        },
      },
    },
  });
}

describe("children the same delete already removed", () => {
  it("doesn't let a deleted child restrict the setNull", async () => {
    const env = await setup(memberOrgContract("restrict"));
    db = env.db;
    await env.orm["orgs"]!.create({ id: "o1", code: "acme" });
    await env.orm["teams"]!.create({ id: "t1", orgCode: "acme", slug: "core" });
    await env.orm["members"]!.create({ id: "m1", orgId: "o1", teamOrg: "acme", teamSlug: "core" });

    await env.orm["orgs"]!.delete("o1");

    expect(await getAllRows(env.db, "members")).toEqual([]);
    expect(await getAllRows(env.db, "teams")).toEqual([{ id: "t1", orgCode: null, slug: "core" }]);
  });

  it("doesn't write a deleted child the setNull would cascade to", async () => {
    const env = await setup(memberOrgContract("cascade"));
    db = env.db;
    await env.orm["orgs"]!.create({ id: "o1", code: "acme" });
    await env.orm["teams"]!.create({ id: "t1", orgCode: "acme", slug: "core" });
    await env.orm["members"]!.create({ id: "m1", orgId: "o1", teamOrg: "acme", teamSlug: "core" });
    env.executor.writes.length = 0;

    await env.orm["orgs"]!.delete("o1");

    expect(await getAllRows(env.db, "members")).toEqual([]);
    expect(env.executor.writes).toEqual(["teams:update:t1", "members:delete:m1", "orgs:delete:o1"]);
  });

  it("lets a setDefault take a unique value that a deleted child holds", async () => {
    const env = await setup(memberOrgContract("setDefault"));
    db = env.db;
    await env.orm["orgs"]!.create({ id: "o1", code: "acme" });
    await env.orm["orgs"]!.create({ id: "o2", code: "fallback" });
    await env.orm["teams"]!.create({ id: "t1", orgCode: "acme", slug: "core" });
    await env.orm["teams"]!.create({ id: "t2", orgCode: "fallback", slug: "core" });
    await env.orm["members"]!.create({ id: "m1", orgId: "o2", teamOrg: "acme", teamSlug: "core" });
    await env.orm["members"]!.create({ id: "m2", orgId: "o1", teamOrg: "fallback", teamSlug: "core" });

    await env.orm["orgs"]!.delete("o1");

    expect(await getAllRows(env.db, "members")).toEqual([
      { id: "m1", orgId: "o2", teamOrg: "fallback", teamSlug: "core" },
    ]);
  });

  // The member's default is the key its team gives up, so it still points at
  // nothing. Postgres's NO ACTION check after SET DEFAULT rejects the delete.
  it("rejects a setDefault that leaves a member on the key its team gave up", async () => {
    const env = await setup(memberOrgContract("setDefault"));
    db = env.db;
    await env.orm["orgs"]!.create({ id: "o1", code: "fallback" });
    await env.orm["orgs"]!.create({ id: "o2", code: "other" });
    await env.orm["teams"]!.create({ id: "t1", orgCode: "fallback", slug: "core" });
    await env.orm["members"]!.create({ id: "m1", orgId: "o2", teamOrg: "fallback", teamSlug: "core" });

    await expect(env.orm["orgs"]!.delete("o1")).rejects.toThrow(/Cannot update Team 't1'.*relation 'members'/);
    expect(await getAllRows(env.db, "orgs")).toHaveLength(2);
  });
});

/**
 * Two ways into `teams` from `orgs`, each resetting a different field, and one
 * child relation on each field. `badges` also shares its team code with a
 * region, and `notes` references the team's primary key.
 */
const reachContract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    Org: { store: "orgs", key: "id", fields: { id: "String" } },
    Region: { store: "regions", key: "code", fields: { code: "String" } },
    Team: {
      store: "teams",
      key: "id",
      fields: { id: "String", owner: "String?", sponsor: "String?" },
      fieldDefaults: { sponsor: "o2" },
      indexes: { byOwner: { keyPath: "owner", unique: true }, bySponsor: { keyPath: "sponsor", unique: true } },
      relations: {
        ownerOrg: { to: "Org", cardinality: "N:1", on: { local: ["owner"], target: ["id"] }, onDelete: "setNull" },
        sponsorOrg: {
          to: "Org",
          cardinality: "N:1",
          on: { local: ["sponsor"], target: ["id"] },
          onDelete: "setDefault",
        },
      },
    },
    Member: {
      store: "members",
      key: "id",
      fields: { id: "String", teamOwner: "String?" },
      relations: {
        team: {
          to: "Team",
          cardinality: "N:1",
          on: { local: ["teamOwner"], target: ["owner"] },
          onUpdate: "cascade",
        },
      },
    },
    Badge: {
      store: "badges",
      key: "id",
      fields: { id: "String", teamSponsor: "String?" },
      relations: {
        team: {
          to: "Team",
          cardinality: "N:1",
          on: { local: ["teamSponsor"], target: ["sponsor"] },
          onUpdate: "cascade",
        },
        region: { to: "Region", cardinality: "N:1", on: { local: ["teamSponsor"], target: ["code"] } },
      },
    },
    Note: {
      store: "notes",
      key: "id",
      fields: { id: "String", teamId: "String" },
      relations: {
        team: { to: "Team", cardinality: "N:1", on: { local: ["teamId"], target: ["id"] }, onUpdate: "cascade" },
      },
    },
  },
});

describe("the stores a delete opens", () => {
  it("opens the stores each reset field reaches and leaves out children of the primary key", async () => {
    const env = await setup(reachContract);
    db = env.db;
    await env.orm["orgs"]!.create({ id: "o1" });
    await env.orm["orgs"]!.create({ id: "o2" });
    await env.orm["regions"]!.create({ code: "o1" });
    await env.orm["regions"]!.create({ code: "o2" });
    await env.orm["teams"]!.create({ id: "t1", owner: "o1", sponsor: "o1" });
    await env.orm["members"]!.create({ id: "m1", teamOwner: "o1" });
    await env.orm["badges"]!.create({ id: "b1", teamSponsor: "o1" });
    await env.orm["notes"]!.create({ id: "n1", teamId: "t1" });
    env.executor.opened.length = 0;

    await env.orm["orgs"]!.delete("o1");

    expect(await getAllRows(env.db, "teams")).toEqual([{ id: "t1", owner: null, sponsor: "o2" }]);
    expect(await getAllRows(env.db, "members")).toEqual([{ id: "m1", teamOwner: null }]);
    expect(await getAllRows(env.db, "badges")).toEqual([{ id: "b1", teamSponsor: "o2" }]);
    expect(env.executor.opened).toEqual([["badges", "members", "orgs", "regions", "teams"]]);
  });
});

describe("the updated row's own foreign keys", () => {
  const TEAM = { cardinality: "N:1", on: { local: ["teamCode"], target: ["code"] } } as const;
  /** Each team's code references its lead, and each lead's code references its team. */
  const cycleContract = (onUpdate: "cascade" | "restrict") =>
    defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        Team: {
          store: "teams",
          key: "id",
          fields: { id: "String", code: "String?" },
          indexes: { byCode: { keyPath: "code", unique: true } },
          relations: {
            lead: { to: "Lead", cardinality: "N:1", on: { local: ["code"], target: ["teamCode"] } },
            notes: { to: "Note", cardinality: "1:N", on: { local: ["id"], target: ["teamId"] } },
          },
        },
        Lead: {
          store: "leads",
          key: "id",
          fields: { id: "String", teamCode: "String?" },
          indexes: { byTeam: { keyPath: "teamCode", unique: true } },
          relations: { team: { to: "Team", ...TEAM, onUpdate } },
        },
        Note: {
          store: "notes",
          key: "id",
          fields: { id: "String", teamId: "String" },
          relations: { team: { to: "Team", cardinality: "N:1", on: { local: ["teamId"], target: ["id"] } } },
        },
      },
    });

  async function cycle(onUpdate: "cascade" | "restrict") {
    const env = await setup(cycleContract(onUpdate));
    db = env.db;
    await env.orm["teams"]!.create({ id: "t1", code: null });
    await env.orm["leads"]!.create({ id: "l1", teamCode: null });
    // Neither code can be set through the ORM while the other row doesn't hold it.
    const tx = env.db.transaction(["teams", "leads"], "readwrite");
    tx.objectStore("teams").put({ id: "t1", code: "a" });
    tx.objectStore("leads").put({ id: "l1", teamCode: "a" });
    await new Promise((resolve) => (tx.oncomplete = resolve));
    return env;
  }
  type Teams = Awaited<ReturnType<typeof setup>>["orm"][string];

  it.each<[string, (teams: Teams) => PromiseLike<unknown>]>([
    ["updateFirst()", (teams) => teams.where({ id: "t1" }).updateFirst({ code: "c" })],
    ["updateAll()", (teams) => teams.where({ id: "t1" }).updateAll({ code: "c" }).toArray()],
    ["upsert()", (teams) => teams.upsert({ where: { id: "t1" }, create: { id: "t1" }, update: { code: "c" } })],
    [
      "an update with a relation callback",
      (teams) =>
        teams.where({ id: "t1" }).updateFirst({
          code: "c",
          notes: (notes: { create: (rows: object[]) => unknown }) => notes.create([{ id: "n1" }]),
        } as never),
    ],
  ])("are checked after the cascade that satisfies them, in %s", async (_name, update) => {
    const env = await cycle("cascade");

    await update(env.orm["teams"]!);

    expect(await getAllRows(env.db, "teams")).toEqual([{ id: "t1", code: "c" }]);
    expect(await getAllRows(env.db, "leads")).toEqual([{ id: "l1", teamCode: "c" }]);
  });

  it("let a Restrict fail first when both would reject the update, and nothing is written", async () => {
    const env = await cycle("restrict");

    await expect(env.orm["teams"]!.where({ id: "t1" }).updateFirst({ code: "c" })).rejects.toThrow(
      /Cannot update Team 't1'/
    );

    expect(await getAllRows(env.db, "teams")).toEqual([{ id: "t1", code: "a" }]);
  });

  it("names the field the update set when a self-cascade writes the same row again", async () => {
    const env = await setup(
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          Department: { store: "departments", key: "id", fields: { id: "String" } },
          Employee: {
            store: "employees",
            key: "id",
            fields: { id: "String", slug: "String", managerSlug: "String?", departmentId: "String?" },
            indexes: { bySlug: { keyPath: "slug", unique: true } },
            relations: {
              manager: {
                to: "Employee",
                cardinality: "N:1",
                on: { local: ["managerSlug"], target: ["slug"] },
                onUpdate: "cascade",
              },
              department: { to: "Department", cardinality: "N:1", on: { local: ["departmentId"], target: ["id"] } },
            },
          },
        },
      })
    );
    db = env.db;
    await env.orm["employees"]!.create({ id: "e1", slug: "a" });
    await env.orm["employees"]!.where({ id: "e1" }).updateFirst({ managerSlug: "a" });

    await expect(
      env.orm["employees"]!.where({ id: "e1" }).updateFirst({ slug: "b", departmentId: "missing" })
    ).rejects.toThrow("FK violation on relation 'department': no Department with id='missing'");
  });
});
