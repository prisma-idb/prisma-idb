/**
 * Referential actions run in Postgres's constraint order: child tables by
 * name, then each child's foreign keys in declaration order. A parent whose
 * referenced fields contain null runs no actions, as with `MATCH SIMPLE`.
 */
import "fake-indexeddb/auto";
import { afterEach, describe, expect, it } from "vitest";
import { AsyncIterableResult } from "@prisma/orm-framework/components/runtime";
import { defineContract } from "@prisma-idb/family-idb/contract-ts";
import idbFamilyPack from "@prisma-idb/family-idb/pack";
import idbTargetPack from "@prisma-idb/target-idb/pack";
import { createIDBRuntimeDriver, type IdbRuntimeDriverInstance } from "@prisma-idb/driver-idb/runtime";
import type { IdbQueryPlan } from "@prisma-idb/adapter-idb/runtime";
import { idbOrm } from "../src/exports/orm";
import type { IdbQueryExecutor, IdbQueryExecutorWithTransaction } from "../src/exports/orm";

class TestExecutor implements IdbQueryExecutor, IdbQueryExecutorWithTransaction {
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
  where(w: Record<string, unknown>): { updateFirst(p: Record<string, unknown>): Promise<unknown> };
};

/** Opens a fresh database and an ORM over `contract`. */
async function setup(contract: { storage: { stores: object } }) {
  const name = `referential-action-queue-${++dbCounter}`;
  const db = await openDb(name, contract);
  const executor = new TestExecutor(createIDBRuntimeDriver(name).create());
  const orm = idbOrm({ contract: contract as never, executor }) as unknown as Record<string, Loose>;
  return { db, orm };
}

let db: IDBDatabase | undefined;
afterEach(() => db?.close());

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
