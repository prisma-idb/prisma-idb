import { expect, it } from "vitest";
import fc from "fast-check";
import { domainModelsAtDefaultNamespace } from "@prisma/orm-framework/contract/types";
import { AsyncIterableResult } from "@prisma/orm-framework/components/runtime";
import {
  andExpr,
  evaluateFilter,
  fieldFilter as f,
  notExpr,
  orExpr,
  type IdbFilterExpr,
  type IdbQueryPlan,
} from "@prisma-idb/adapter-idb/runtime";
import { createIDBRuntimeDriver, type IdbRuntimeDriverInstance } from "@prisma-idb/driver-idb/runtime";
import { defineContract } from "@prisma-idb/family-idb/contract-ts";
import idbFamilyPack from "@prisma-idb/family-idb/pack";
import idbTargetPack from "@prisma-idb/target-idb/pack";
import { compareDecimalValues, compareFieldValues } from "@prisma-idb/target-idb/runtime";
import { all, idbOrm, type IdbQueryExecutor, type IdbStoreAccessor, type IdbContract } from "../src/exports/orm";
import { buildCatalog, type QueryCatalog } from "../src/core/planner/catalog";
import { lowerExists } from "../src/core/planner/lower";
import { planQuery } from "../src/core/planner/plan";

const contract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    Item: {
      store: "items",
      key: "id",
      fields: {
        id: "String",
        serial: "Int",
        category: "String?",
        rank: "Int",
        label: "String",
        flag: "Boolean",
        big: "BigInt",
        json: "Json",
        optional: "String?",
        float: "Float",
        date: "DateTime",
        bytes: "Bytes",
        decimal: "Decimal",
        tags: "Json",
      },
      indexes: {
        bySerial: { keyPath: "serial", unique: true },
        byCategory: { keyPath: "category" },
        byRank: { keyPath: "rank" },
        byLabel: { keyPath: "label" },
        byCategoryRankLabel: { keyPath: ["category", "rank", "label"] },
        byOptionalRank: { keyPath: ["optional", "rank"] },
        byCategoryOptional: { keyPath: ["category", "optional"] },
        byFloat: { keyPath: "float" },
        byDate: { keyPath: "date" },
        byBytes: { keyPath: "bytes" },
        byDecimal: { keyPath: "decimal" },
        byTags: { keyPath: "tags", multiEntry: true },
      },
    },
  },
});

const compoundContract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    Item: {
      store: "items",
      key: "id",
      fields: { id: "String", category: "String", rank: "Int", label: "String" },
      indexes: { byCategoryRankLabel: { keyPath: ["category", "rank", "label"] } },
    },
  },
});

class TestExecutor implements IdbQueryExecutor {
  constructor(readonly driver: IdbRuntimeDriverInstance) {}
  transaction(storeNames: string[], mode?: IDBTransactionMode) {
    return this.driver.transaction(storeNames, mode);
  }
  query<Row>(plan: IdbQueryPlan<Row>): AsyncIterableResult<Row> {
    const iterable = this.driver.execute(plan.idbPlan);
    return new AsyncIterableResult(
      (async function* () {
        for await (const row of iterable) yield row as Row;
      })()
    );
  }
}

type Row = Record<string, unknown>;
type Order = Record<string, "asc" | "desc">;
type Query = { where?: IdbFilterExpr; orderBy?: Order; skip?: number; take?: number };
let dbCounter = 0;
/** Reads a stored row the way the ORM does: an absent nullable field is `null`. Follows the contract under test. */
let readStored = (row: Row): Row => row;
/** Codec metadata for the contract currently used by the full-scan oracle. */
let comparisonFields: QueryCatalog["fields"] = {};

async function withDatabase(
  run: (db: IDBDatabase, driver: IdbRuntimeDriverInstance) => Promise<void>,
  testContract: IdbContract = contract
) {
  const name = `planner-reads-differential-${++dbCounter}`;
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => {
      const definition = testContract.storage.stores["items"]!;
      const store = request.result.createObjectStore("items", { keyPath: "id" });
      for (const [name, index] of Object.entries(definition.indexes ?? {}))
        store.createIndex(name, index.keyPath as string | string[], {
          unique: index.unique ?? false,
          multiEntry: index.multiEntry ?? false,
        });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const driver = createIDBRuntimeDriver(name).create();
  try {
    await run(db, driver);
  } finally {
    db.close();
    await driver.close();
    indexedDB.deleteDatabase(name);
  }
}

function seed(db: IDBDatabase, rows: Row[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction("items", "readwrite");
    const store = tx.objectStore("items");
    store.clear();
    for (const row of rows) store.put(row);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/** Full store read, independent of planner and lowering, followed by the original filter. */
async function oracle(db: IDBDatabase, query: Query): Promise<Row[]> {
  const rows = await new Promise<Row[]>((resolve, reject) => {
    const request = db.transaction("items").objectStore("items").getAll();
    request.onsuccess = () => resolve((request.result as Row[]).map(readStored));
    request.onerror = () => reject(request.error);
  });
  const filtered = rows.filter(
    (row) => query.where === undefined || evaluateFilter(query.where, row, comparisonFields)
  );
  if (query.orderBy)
    filtered.sort((a, b) => {
      for (const [field, direction] of Object.entries(query.orderBy!)) {
        const compare =
          comparisonFields[field]?.codecId === "idb/decimal@1" && a[field] != null && b[field] != null
            ? compareDecimalValues
            : compareFieldValues;
        const comparison = compare(a[field], b[field]);
        if (comparison !== 0) return direction === "desc" ? -comparison : comparison;
      }
      return 0;
    });
  const skip = query.skip ?? 0;
  return filtered.slice(skip, query.take === undefined ? undefined : skip + query.take);
}

/** Each test contract maps exactly one model to the `items` store. */
function itemsCatalog(testContract: IdbContract) {
  const [modelName] = Object.keys(domainModelsAtDefaultNamespace(testContract.domain));
  return buildCatalog(testContract, "items", modelName);
}

const accessors = new WeakMap<IdbRuntimeDriverInstance, Map<IdbContract, IdbStoreAccessor<never, never>>>();

/** Reuses the immutable base accessor for each driver/contract pair. Refinements return new accessors. */
function accessor(
  driver: IdbRuntimeDriverInstance,
  testContract: IdbContract = contract
): IdbStoreAccessor<never, never> {
  const catalog = itemsCatalog(testContract);
  readStored = catalog.absentAsNull;
  comparisonFields = catalog.fields;
  let byContract = accessors.get(driver);
  if (!byContract) {
    byContract = new Map();
    accessors.set(driver, byContract);
  }
  let base = byContract.get(testContract);
  if (!base) {
    const orm = idbOrm({ contract: testContract, executor: new TestExecutor(driver) });
    base = (orm as unknown as Record<string, IdbStoreAccessor<never, never>>)["items"]!;
    byContract.set(testContract, base);
  }
  return base;
}

function applyQuery(base: IdbStoreAccessor<never, never>, query: Query) {
  let result = base;
  if (query.where) result = result.where(() => query.where!);
  if (query.orderBy) result = result.orderBy(query.orderBy);
  if (query.skip !== undefined) result = result.offset(query.skip);
  if (query.take !== undefined) result = result.limit(query.take);
  return result;
}

async function compare(
  db: IDBDatabase,
  driver: IdbRuntimeDriverInstance,
  query: Query,
  testContract: IdbContract = contract,
  checkExistence = true
) {
  const actual = (await applyQuery(accessor(driver, testContract), query).all().toArray()) as Row[];
  const expected = await oracle(db, query);
  // Unordered queries below are unpaginated, so compare complete multisets.
  if (!query.orderBy) {
    const byId = (a: Row, b: Row) => compareFieldValues(a["id"], b["id"]);
    actual.sort(byId);
    expected.sort(byId);
  }
  expect(actual, "planned read matches full scan").toEqual(expected);
  expect(await applyQuery(accessor(driver, testContract), query).count(), "count matches full scan").toBe(
    expected.length
  );
  if (checkExistence) await compareExists(db, driver, query.where, testContract);
}

/** Existence lowering, with and without an in-memory filter, against a full scan. */
async function compareExists(
  db: IDBDatabase,
  driver: IdbRuntimeDriverInstance,
  where: IdbFilterExpr | undefined,
  testContract: IdbContract = contract
) {
  const catalog = itemsCatalog(testContract);
  const request = where === undefined ? {} : { where };
  const meta = { target: "idb", storageHash: "test", lane: "idb-orm" } as const;
  const matching = await oracle(db, request);
  const isOdd = (row: Row) => (row["rank"] as number) % 2 !== 0;
  for (const additionalFilter of [undefined, isOdd]) {
    const lowered = lowerExists(catalog, planQuery(catalog, request), meta, request, additionalFilter);
    const rows: Row[] = [];
    for await (const row of driver.execute(lowered.idbPlan)) rows.push(row);
    const expected = matching.some((row) => additionalFilter === undefined || additionalFilter(row));
    expect(lowered.finish(rows), "existence matches full scan").toBe(expected);
  }
}

/** Check pagination without assuming primary-key order for unordered rows or ties. */
async function compareWithTies(
  db: IDBDatabase,
  driver: IdbRuntimeDriverInstance,
  query: Query,
  testContract: IdbContract = contract
) {
  const actual = (await applyQuery(accessor(driver, testContract), query).all().toArray()) as Row[];
  const matching = await oracle(db, query.where === undefined ? {} : { where: query.where });
  const expected = await oracle(db, query);
  expect(actual).toHaveLength(expected.length);
  expect(new Set(actual.map((row) => row["id"])).size).toBe(actual.length);
  for (const row of actual) expect(matching).toContainEqual(row);
  if (query.orderBy) {
    // A different tie selection is valid, but the page's ordered values must
    // match the full scan. This catches reversed order and incorrect offsets.
    const fields = Object.keys(query.orderBy);
    const values = (rows: Row[]) => rows.map((row) => fields.map((field) => row[field]));
    expect(values(actual)).toEqual(values(expected));
  } else if (query.skip === undefined && query.take === undefined) {
    const byId = (a: Row, b: Row) => compareFieldValues(a["id"], b["id"]);
    expect(actual.sort(byId)).toEqual(matching.sort(byId));
  }
}

const number = fc.integer({ min: -10, max: 10 });
const text = fc.constantFrom("", "a", "ab", "b", "\uffff", "a\uffff");
const data = fc
  .array(
    fc.record({
      category: text,
      rank: number,
      label: text,
      flag: fc.boolean(),
      optional: fc.option(text, { nil: null }),
      float: fc.oneof(number, fc.constant(NaN)),
      date: fc.oneof(
        number.map((n) => new Date(n)),
        fc.constant(new Date(NaN))
      ),
    }),
    { minLength: 1, maxLength: 40 }
  )
  .map((rows) =>
    rows.map((row, i) => ({
      ...row,
      id: `i${String(i).padStart(3, "0")}`,
      serial: rows.length - i,
      big: BigInt(row.rank),
      json: { n: row.rank },
      bytes: new Uint8Array([row.rank + 10]),
      decimal: String(row.rank),
      tags: [row.category, row.label],
    }))
  );

it("matches full scan for each accelerated shape and conservative fallback", async () => {
  await withDatabase(async (db, driver) => {
    await fc.assert(
      fc.asyncProperty(data, text, number, text, async (rows, category, rank, label) => {
        await seed(db, rows);
        const filters = [
          f("id", "eq", rows[0]!.id),
          f("id", "in", [rows[0]!.id, rows.at(-1)!.id, rows[0]!.id]),
          f("serial", "eq", 1),
          f("category", "eq", category),
          f("category", "in", [category, label, category]),
          orExpr([f("category", "eq", category), f("category", "in", [label, category])]),
          andExpr([f("category", "eq", category), f("flag", "eq", true)]),
          f("rank", "gt", rank),
          f("rank", "gte", rank),
          f("rank", "lt", rank),
          f("rank", "lte", rank),
          andExpr([f("rank", "gte", rank), f("rank", "lt", rank + 3)]),
          f("label", "startsWith", label),
          andExpr([f("category", "eq", category), f("rank", "eq", rank), f("label", "eq", label)]),
          andExpr([f("category", "in", [category, label]), f("rank", "in", [rank, rank + 1])]),
          andExpr([f("category", "eq", category), f("rank", "gt", rank), f("rank", "lte", rank + 3)]),
          andExpr([f("category", "eq", category), f("rank", "eq", rank), f("label", "startsWith", label)]),
          f("optional", "eq", null),
          andExpr([f("optional", "eq", category), f("rank", "lt", rank)]),
          orExpr([f("category", "eq", category), f("rank", "eq", rank)]),
          notExpr(f("category", "eq", category)),
          f("label", "contains", label),
          f("flag", "eq", true),
          f("big", "gte", BigInt(rank)),
          f("json", "eq", { n: rank }),
          f("tags", "eq", [category, label]),
          f("float", "gte", rank),
          f("date", "lte", new Date(rank)),
          f("float", "gt", rank),
          f("date", "lt", new Date(rank)),
          f("float", "eq", rank),
          f("date", "eq", new Date(rank)),
          f("decimal", "eq", String(rank)),
          f("decimal", "gt", String(rank)),
          f("bytes", "gt", new Uint8Array([rank + 10])),
          f("bytes", "eq", new Uint8Array([rank + 10])),
          f("decimal", "startsWith", "1"),
          f("category", "in", []),
          andExpr([f("rank", "gt", rank), f("rank", "lt", rank)]),
        ];
        for (const where of filters) {
          await compare(db, driver, { where });
          // A total order also checks global sorting/pagination across multiple ranges.
          // Existence has no ordering or pagination; the preceding comparison checks both existence paths.
          await compare(db, driver, { where, orderBy: { serial: "desc" }, skip: 1, take: 4 }, contract, false);
        }
        for (const orderBy of [
          { serial: "asc" },
          { serial: "desc" },
          { id: "desc" },
          { category: "asc", id: "desc" },
        ] as Order[])
          await compare(db, driver, { orderBy, skip: 2, take: 5 });
        await compare(db, driver, {
          where: f("serial", "in", [1, 3, 2, 3]),
          orderBy: { serial: "desc" },
          skip: 1,
          take: 1,
        });
        await compare(db, driver, { orderBy: { serial: "asc" }, take: 0 });
        for (const where of [
          andExpr([f("serial", "gte", 1), f("flag", "eq", true)]),
          andExpr([f("serial", "in", [1, 2, 3, 4]), f("flag", "eq", true)]),
        ]) {
          await compare(db, driver, { where, orderBy: { serial: "asc" }, skip: 1, take: 2 });
          await compare(db, driver, { where, orderBy: { serial: "desc" }, take: 1 });
        }
        const first = await accessor(driver)
          .where(() => f("serial", "eq", 1))
          .first();
        expect(first).toEqual((await oracle(db, { where: f("serial", "eq", 1) }))[0] ?? null);
        const unique = await accessor(driver).findUnique(rows[0]!.id as never);
        expect(unique).toEqual((await oracle(db, { where: f("id", "eq", rows[0]!.id) }))[0]);
      }),
      { seed: 99004, numRuns: 40 }
    );
  });
}, 120_000); // each run checks rows, count and existence for ~40 filters, so it outgrows the 30s default under CI load

it("matches full scan for generated boolean combinations of filters", async () => {
  const atom = fc.oneof(
    fc
      .tuple(text, fc.constantFrom("eq", "startsWith", "contains" as const))
      .map(([value, op]) => f("category", op, value)),
    fc
      .tuple(number, fc.constantFrom("eq", "gt", "gte", "lt", "lte" as const))
      .map(([value, op]) => f("rank", op, value)),
    fc.array(text, { maxLength: 5 }).map((values) => f("category", "in", values))
  );
  const filter = fc.oneof(
    atom,
    fc.array(atom, { maxLength: 4 }).map(andExpr),
    fc.array(atom, { maxLength: 4 }).map(orExpr),
    atom.map(notExpr)
  );
  await withDatabase(async (db, driver) => {
    await fc.assert(
      fc.asyncProperty(data, filter, fc.boolean(), async (rows, where, descending) => {
        await seed(db, rows);
        await compare(db, driver, { where });
        await compare(
          db,
          driver,
          { where, orderBy: { serial: descending ? "desc" : "asc" }, skip: 1, take: 3 },
          contract,
          false
        );
      }),
      { seed: 99005, numRuns: 150 }
    );
  });
});

it("keeps matching rows and ordered values when pagination crosses ties", async () => {
  const tiedData = fc
    .array(
      fc.record({
        category: fc.constantFrom("a", "b"),
        rank: fc.integer({ min: 1, max: 2 }),
        label: fc.constantFrom("x", "y"),
        flag: fc.boolean(),
      }),
      { minLength: 6, maxLength: 30 }
    )
    .map((rows) => rows.map((row, i) => ({ ...row, id: `i${String(i).padStart(3, "0")}`, serial: i })));
  await withDatabase(async (db, driver) => {
    const check = async (rows: Row[], skip: number, take: number) => {
      await seed(db, rows);
      const queries: Query[] = [
        {},
        { where: f("rank", "gte", 1) },
        { where: f("rank", "in", [2, 1, 2]) },
        { where: f("category", "in", ["b", "a", "b"]) },
        { where: andExpr([f("category", "in", ["b", "a"]), f("flag", "eq", true)]) },
      ];
      for (const query of queries) {
        const matching = await oracle(db, query);
        await compareWithTies(db, driver, query);
        await compareWithTies(db, driver, { ...query, skip, take });
        for (const direction of ["asc", "desc"] as const) {
          await compareWithTies(db, driver, { ...query, orderBy: { rank: direction }, skip, take });
          await compareWithTies(db, driver, { ...query, orderBy: { rank: direction } });
          // Adding the unique id makes tie selection and pagination exact.
          await compare(db, driver, { ...query, orderBy: { rank: direction, id: "asc" }, skip, take });
          const first = await applyQuery(accessor(driver), { ...query, orderBy: { rank: direction } }).first();
          const expected = await oracle(db, { ...query, orderBy: { rank: direction }, take: 1 });
          if (expected.length === 0) expect(first).toBeNull();
          else {
            expect(matching).toContainEqual(first);
            expect((first as Row)["rank"]).toBe(expected[0]!["rank"]);
          }
        }
        const first = await applyQuery(accessor(driver), query).first();
        if (matching.length === 0) expect(first).toBeNull();
        else expect(matching).toContainEqual(first);
      }
    };
    // Pin the reviewer's boundary cases before exploring generated tied data.
    await check(
      [
        { id: "i1", serial: 1, category: "a", rank: 1, flag: true },
        { id: "i2", serial: 2, category: "b", rank: 1, flag: false },
        { id: "i3", serial: 3, category: "a", rank: 2, flag: true },
        { id: "i4", serial: 4, category: "b", rank: 2, flag: false },
        { id: "i5", serial: 5, category: "a", rank: 1, flag: false },
        { id: "i6", serial: 6, category: "b", rank: 1, flag: true },
      ],
      0,
      3
    );
    await fc.assert(
      fc.asyncProperty(tiedData, fc.integer({ min: 0, max: 35 }), fc.integer({ min: 0, max: 8 }), check),
      { seed: 99007, numRuns: 50 }
    );
  });
});

it("returns null from findUnique when the key is not a valid IndexedDB key", async () => {
  await withDatabase(async (db, driver) => {
    await seed(db, [{ id: "a", serial: 1, category: "a", rank: 1 }]);
    expect(await accessor(driver).findUnique(NaN as never)).toBeNull();
  });
});

it("matches full scan for compound prefixes, Cartesian points, and trailing bounds", async () => {
  await withDatabase(async (db, driver) => {
    await fc.assert(
      fc.asyncProperty(data, text, text, number, async (rows, category, label, rank) => {
        await seed(db, rows);
        const prefix = f("category", "in", [category, label, category]);
        const filters = [
          prefix,
          f("category", "startsWith", category),
          f("category", "gt", category),
          andExpr([prefix, f("rank", "in", [rank, rank + 1, rank])]),
          andExpr([prefix, f("rank", "eq", rank), f("label", "eq", label)]),
          ...["gt", "gte", "lt", "lte"].map((op) =>
            andExpr([prefix, f("rank", op as "gt" | "gte" | "lt" | "lte", rank)])
          ),
          andExpr([prefix, f("rank", "gte", rank), f("rank", "lte", rank + 2)]),
          andExpr([prefix, f("rank", "eq", rank), f("label", "startsWith", label)]),
        ];
        for (const where of filters) {
          await compare(db, driver, { where }, compoundContract);
          await compare(
            db,
            driver,
            { where, orderBy: { rank: "desc", id: "asc" }, skip: 1, take: 3 },
            compoundContract
          );
        }
      }),
      { seed: 99006, numRuns: 60 }
    );
  }, compoundContract);
});

it("aggregate and groupBy reapply residual filters and ignore collection pagination", async () => {
  await withDatabase(async (db, driver) => {
    const rows = [
      { id: "a", serial: 3, category: "a", rank: 2, flag: true },
      { id: "b", serial: 2, category: "a", rank: 8, flag: false },
      { id: "c", serial: 1, category: "b", rank: 5, flag: true },
    ];
    await seed(db, rows);
    const where = andExpr([f("category", "in", ["a", "b", "a"]), f("flag", "eq", true)]);
    const expected = await oracle(db, { where });
    const query = accessor(driver)
      .where(() => where)
      .offset(100)
      .limit(0);
    const aggregate = await query.aggregate((a) => ({ count: a.count(), sum: a.sum("rank" as never) }));
    expect(aggregate).toEqual({ count: expected.length, sum: 7 });
    const groups = await query
      .groupBy("category" as never)
      .aggregate((a) => ({ count: a.count(), sum: a.sum("rank" as never) }));
    expect(groups).toEqual([
      { category: "a", count: 1, sum: 2 },
      { category: "b", count: 1, sum: 5 },
    ]);
  });
});

/** Independent write oracle: a full cursor scan, full filter, then keyed writes. */
function oracleWrite(db: IDBDatabase, where: IdbFilterExpr | undefined, patch?: Row, take?: number): Promise<Row[]> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction("items", "readwrite");
    const store = tx.objectStore("items");
    const request = store.openCursor();
    const matched: Row[] = [];
    const results: Row[] = [];
    request.onsuccess = () => {
      const cursor = request.result;
      if (cursor) {
        const row = cursor.value as Row;
        if (
          (where === undefined || evaluateFilter(where, row, comparisonFields)) &&
          (take === undefined || matched.length < take)
        )
          matched.push(row);
        cursor.continue();
        return;
      }
      for (const row of matched) {
        const result = patch === undefined ? row : { ...row, ...patch };
        if (patch === undefined) store.delete(row["id"] as string);
        else store.put(result);
        results.push(readStored(result));
      }
    };
    tx.oncomplete = () => resolve(results);
    tx.onerror = () => reject(tx.error);
  });
}

type WriteOperation = "updateAll" | "updateAndCount" | "deleteAll" | "deleteAndCount" | "update";

async function compareWrite(
  db: IDBDatabase,
  driver: IdbRuntimeDriverInstance,
  rows: Row[],
  where: IdbFilterExpr | undefined,
  operation: WriteOperation,
  patch: Row,
  testContract: IdbContract = contract
) {
  await seed(db, rows);
  const base = applyQuery(accessor(driver, testContract), where === undefined ? {} : { where });
  const actual =
    operation === "updateAll"
      ? await base
          .where(all())
          .updateAll(patch as never)
          .toArray()
      : operation === "updateAndCount"
        ? await base.where(all()).updateAndCount(patch as never)
        : operation === "deleteAll"
          ? await base.where(all()).deleteAll().toArray()
          : operation === "deleteAndCount"
            ? await base.where(all()).deleteAndCount()
            : await base.where(all()).updateFirst(patch as never);
  const actualStore = await oracle(db, {});
  await seed(db, rows);
  const expected = await oracleWrite(
    db,
    where,
    operation.startsWith("delete") ? undefined : patch,
    operation === "update" ? 1 : undefined
  );
  const byId = (a: Row, b: Row) => compareFieldValues(a["id"], b["id"]);
  if (operation.endsWith("Count")) expect(actual).toBe(expected.length);
  else if (operation === "update") expect(actual).toEqual(expected[0] ?? null);
  else expect((actual as Row[]).sort(byId)).toEqual(expected.sort(byId));
  expect(actualStore, `${operation}: store contents match full scan`).toEqual(await oracle(db, {}));
}

it("matches full-scan write results, counts and contents for planned ranges and fallbacks", async () => {
  await withDatabase(async (db, driver) => {
    await fc.assert(
      fc.asyncProperty(data, text, number, async (rows, category, rank) => {
        const filters = [
          undefined,
          f("id", "eq", rows[0]!.id),
          f("id", "in", [rows[0]!.id, rows.at(-1)!.id, rows[0]!.id]),
          f("serial", "eq", 1),
          f("category", "eq", category),
          f("category", "in", [category, "b", category]),
          orExpr([f("category", "eq", category), f("category", "eq", "b")]),
          andExpr([f("category", "eq", category), f("flag", "eq", true)]),
          andExpr([f("rank", "gte", rank), f("rank", "lte", rank + 3)]),
          f("rank", "gt", rank),
          f("label", "startsWith", category),
          andExpr([f("category", "eq", category), f("rank", "in", [rank, rank + 1])]),
          orExpr([f("category", "eq", category), f("rank", "eq", rank)]),
          notExpr(f("category", "eq", category)),
          f("optional", "eq", null),
          f("flag", "eq", true),
          f("big", "gte", BigInt(rank)),
          f("date", "gte", new Date(rank)),
          f("bytes", "eq", new Uint8Array([rank + 10])),
          f("category", "in", []),
          andExpr([f("rank", "gt", rank), f("rank", "lt", rank)]),
        ];
        for (const where of filters) {
          for (const operation of ["updateAll", "updateAndCount", "deleteAll", "deleteAndCount"] as const)
            await compareWrite(db, driver, rows, where, operation, { rank: rank + 1, category: "b", label: "moved" });
        }
        // Single-row lookup is unique so its selected row is deterministic.
        await compareWrite(db, driver, rows, f("serial", "eq", 1), "update", { rank });
      }),
      { numRuns: 12, seed: 101 }
    );
  });
});

it.each(["updateAll", "updateAndCount"] as const)(
  "%s rejects primary-key changes without persisting a partial write",
  async (operation) => {
    await withDatabase(async (db, driver) => {
      const rows = [{ id: "i1", category: "a", rank: 1, label: "original" }];
      for (const where of [undefined, f("id", "eq", "i1")]) {
        await seed(db, rows);
        const query = applyQuery(accessor(driver, compoundContract), where === undefined ? {} : { where });
        // Exercise untyped callers too: primary keys are excluded from the typed patch API.
        const patch = { id: "new", label: "changed" } as never;
        const bulk = query.where(all());
        const result = operation === "updateAll" ? bulk.updateAll(patch).toArray() : bulk.updateAndCount(patch);
        await expect(result).rejects.toMatchObject({ code: "PRIMARY_KEY_CHANGE_UNSUPPORTED" });
        expect(await oracle(db, {})).toEqual(rows);
      }
    }, compoundContract);
  }
);

it("updates each row once when keys move into a later range or out of the walked index", async () => {
  await withDatabase(async (db, driver) => {
    const rows = [
      { id: "i1", serial: 1, category: "a", rank: 1, label: "x" },
      { id: "i2", serial: 2, category: "b", rank: 2, label: "y" },
      { id: "i3", serial: 3, category: "b", rank: 3, label: "z" },
      { id: "i4", serial: 4, category: "c", rank: 4, label: "w" },
    ];
    for (const patch of [{ category: "b" }, { category: "0" }, { category: null }])
      await compareWrite(db, driver, rows, f("category", "in", ["a", "b"]), "updateAll", patch);
    // Patching a trailing field moves the first row into a later point range.
    // An idempotent patch still must not return or count that row twice.
    const compoundRows = [
      { id: "i1", category: "b", rank: 1, label: "x" },
      { id: "i2", category: "b", rank: 2, label: "y" },
      { id: "i3", category: "c", rank: 1, label: "z" },
    ];
    const where = andExpr([f("category", "eq", "b"), f("rank", "in", [1, 2])]);
    for (const operation of ["updateAll", "updateAndCount"] as const)
      await compareWrite(db, driver, compoundRows, where, operation, { rank: 2 }, compoundContract);
    // A single-row write limits matches globally, rather than once per range.
    await seed(db, rows);
    const updated = await accessor(driver)
      .where(() => f("category", "in", ["a", "b"]))
      .updateFirst({ label: "one" } as never);
    expect(updated).not.toBeNull();
    expect((await oracle(db, {})).filter((row) => row["label"] === "one")).toHaveLength(1);
  });
});

it("upsert's unique-index lookup matches full scan on both branches", async () => {
  await withDatabase(async (db, driver) => {
    const rows = [{ id: "i1", serial: 1, category: "a", rank: 1, label: "old" }];
    for (const serial of [1, 99]) {
      await seed(db, rows);
      const create = {
        id: "new",
        serial: 99,
        category: "b",
        rank: 9,
        label: "new",
        flag: true,
        big: 1n,
        json: null,
        optional: null,
        float: 1.5,
        date: new Date("2026-01-01"),
        bytes: new Uint8Array([1]),
        decimal: "1.25",
        tags: [],
      };
      const patch = { category: "b", label: "updated" };
      const actual = await accessor(driver).upsert({
        where: { serial } as never,
        create: create as never,
        update: patch as never,
      });
      const actualStore = await oracle(db, {});
      await seed(db, rows);
      const matched = await oracleWrite(db, f("serial", "eq", serial), patch, 1);
      const expected = matched[0] ?? create;
      if (matched.length === 0) await seed(db, [...rows, create]);
      expect(actual).toEqual(expected);
      expect(actualStore).toEqual(await oracle(db, {}));
    }
  });
});

const historyContract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    Preference: {
      store: "items",
      key: "id",
      fields: { id: "String", userId: "String", effectiveFrom: "DateTime", status: "String", rank: "Int" },
      indexes: { byUserEffective: { keyPath: ["userId", "effectiveFrom"], unique: true } },
    },
  },
});

it("matches full scans for Date history boundaries, pages, residuals and invalid dates", async () => {
  const date = (n: number) => new Date(Date.UTC(2026, 0, n + 1));
  await withDatabase(async (db, driver) => {
    await seed(db, [
      ...Array.from({ length: 12 }, (_, i) => ({
        id: `p-${i}`,
        userId: "u1",
        effectiveFrom: date(i),
        status: i % 2 ? "closed" : "open",
        rank: i,
      })),
      { id: "other", userId: "u2", effectiveFrom: date(5), status: "open", rank: 5 },
      { id: "invalid", userId: "u1", effectiveFrom: new Date(NaN), status: "open", rank: 0 },
    ]);
    const user = f("userId", "eq", "u1");
    for (const bound of [
      f("effectiveFrom", "lt", date(6)),
      andExpr([f("effectiveFrom", "gte", date(2)), f("effectiveFrom", "lt", date(6))]),
      andExpr([f("effectiveFrom", "gt", date(2)), f("effectiveFrom", "lte", date(6))]),
      f("effectiveFrom", "lte", date(6)),
      f("effectiveFrom", "eq", date(6)),
      f("effectiveFrom", "in", [date(2), date(6)]),
      f("effectiveFrom", "lt", date(0)),
    ]) {
      for (const order of ["asc", "desc"] as const) {
        for (const [skip, take] of [
          [0, 1],
          [1, 3],
          [20, 2],
        ] as const) {
          await compare(
            db,
            driver,
            { where: andExpr([user, bound]), orderBy: { effectiveFrom: order }, skip, take },
            historyContract
          );
        }
      }
    }
    await compare(
      db,
      driver,
      {
        where: andExpr([user, f("effectiveFrom", "lt", date(6)), f("status", "eq", "open")]),
        orderBy: { effectiveFrom: "desc" },
        skip: 1,
        take: 2,
      },
      historyContract
    );
    await compareWithTies(
      db,
      driver,
      {
        where: andExpr([f("userId", "in", ["u1", "u2"]), f("effectiveFrom", "lt", date(6))]),
        orderBy: { effectiveFrom: "desc" },
        take: 3,
      },
      historyContract
    );
    const history = accessor(driver, historyContract);
    expect(
      await history
        .where(() => andExpr([user, f("effectiveFrom", "lt", date(6))]))
        .orderBy({ effectiveFrom: "desc" })
        .first()
    ).toMatchObject({ id: "p-5" });
    expect(
      await history
        .where(() => andExpr([user, f("effectiveFrom", "lt", date(0))]))
        .orderBy({ effectiveFrom: "desc" })
        .first()
    ).toBeNull();
  }, historyContract);
});

it("preserves ordered values and page membership when trailing compound fields break ties", async () => {
  await withDatabase(async (db, driver) => {
    await seed(
      db,
      Array.from({ length: 12 }, (_, i) => ({
        id: `i-${i}`,
        category: "a",
        rank: Math.floor(i / 3),
        label: `label-${i}`,
      }))
    );
    for (const order of ["asc", "desc"] as const) {
      for (const skip of [0, 1, 3])
        await compareWithTies(
          db,
          driver,
          { where: f("category", "eq", "a"), orderBy: { rank: order }, skip, take: 4 },
          compoundContract
        );
    }
  }, compoundContract);
});
