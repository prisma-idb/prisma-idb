import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { openAndUpgrade, readMarker } from "../src/core/apply-ddl-op";
import {
  createIndexOp,
  createMarkerStoreOp,
  coerce,
  createObjectStoreOp,
  rebuildObjectStoreOp,
  transformRecordsOp,
  type IdbDdlOp,
} from "../src/core/migration-factories";
import { renderMigrationTs } from "../src/core/migration-planner";

const day = (n: number) => new Date(Date.UTC(2026, 0, n));

/** Opens a version 1 database whose `todos` store is keyed by `id` and holds `rows`. */
async function seed(rows: readonly Record<string, unknown>[], extraOps: readonly IdbDdlOp[] = []) {
  const factory = new IDBFactory();
  await openAndUpgrade({
    factory,
    dbName: "app",
    targetVersion: 1,
    ops: [
      createMarkerStoreOp(),
      createObjectStoreOp("todos", { keyPath: "id" }),
      createIndexOp("todos", "bySlug", { keyPath: "slug", unique: true }),
      createIndexOp("todos", "byTag", { keyPath: "tags", multiEntry: true }),
      ...extraOps,
    ],
    markers: [{ space: "app", storageHash: "old" }],
  });
  const db = await open(factory);
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction("todos", "readwrite");
    for (const row of rows) tx.objectStore("todos").add(row);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
  return factory;
}

function open(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open("app");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Applies `ops` as they come back from `ops.json`. */
const upgrade = (factory: IDBFactory, ops: readonly IdbDdlOp[]) =>
  openAndUpgrade({
    factory,
    dbName: "app",
    targetVersion: 2,
    ops: JSON.parse(JSON.stringify(ops)) as IdbDdlOp[],
    markers: [{ space: "app", storageHash: "new" }],
  });

/** Everything a later connection sees: version, marker, store names, and the `todos` store. */
async function inspect(factory: IDBFactory) {
  const db = await open(factory);
  const marker = await readMarker(db, "app");
  const store = db.transaction("todos").objectStore("todos");
  const rows = await new Promise<unknown[]>((resolve, reject) => {
    const request = store.getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const indexes = Object.fromEntries(
    Array.from(store.indexNames).map((name) => {
      const { keyPath, unique, multiEntry } = store.index(name);
      return [name, { keyPath, unique, multiEntry }];
    })
  );
  const state = {
    version: db.version,
    marker: marker?.storageHash,
    stores: Array.from(db.objectStoreNames),
    keyPath: store.keyPath,
    autoIncrement: store.autoIncrement,
    indexes,
    rows,
  };
  db.close();
  return state;
}

const INDEXES = {
  bySlug: { keyPath: "slug", unique: true, multiEntry: false },
  byTag: { keyPath: "tags", unique: false, multiEntry: true },
};

describe("rebuildObjectStore upgrades", () => {
  it("numbers rows in the chosen order, breaks ties by the old key, and keeps the indexes", async () => {
    const factory = await seed([
      { id: "a", slug: "a", createdAt: day(3) },
      { id: "b", slug: "b", createdAt: day(1) },
      { id: "d", slug: "d", createdAt: day(2) },
      { id: "c", slug: "c", createdAt: day(2) },
    ]);
    await upgrade(factory, [
      rebuildObjectStoreOp("todos", { keyPath: "seq", autoIncrement: true, orderBy: "createdAt" }),
    ]);
    expect(await inspect(factory)).toEqual({
      version: 2,
      marker: "new",
      stores: ["_prisma_next_marker", "todos"],
      keyPath: "seq",
      autoIncrement: true,
      indexes: INDEXES,
      rows: [
        { seq: 1, id: "b", slug: "b", createdAt: day(1) },
        { seq: 2, id: "c", slug: "c", createdAt: day(2) },
        { seq: 3, id: "d", slug: "d", createdAt: day(2) },
        { seq: 4, id: "a", slug: "a", createdAt: day(3) },
      ],
    });
  });

  it("copies in the old key's order without orderBy and continues numbering after the last row", async () => {
    const factory = await seed([{ id: "b" }, { id: "a" }]);
    await upgrade(factory, [rebuildObjectStoreOp("todos", { keyPath: "seq", autoIncrement: true })]);
    const db = await open(factory);
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("todos", "readwrite");
      tx.objectStore("todos").add({ id: "new" });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    expect((await inspect(factory)).rows).toEqual([
      { seq: 1, id: "a" },
      { seq: 2, id: "b" },
      { seq: 3, id: "new" },
    ]);
  });

  it("orders by every field of a list in turn", async () => {
    const factory = await seed([
      { id: "a", priority: 2, createdAt: day(1) },
      { id: "b", priority: 1, createdAt: day(3) },
      { id: "c", priority: 1, createdAt: day(2) },
    ]);
    await upgrade(factory, [
      rebuildObjectStoreOp("todos", { keyPath: "seq", autoIncrement: true, orderBy: ["priority", "createdAt"] }),
    ]);
    expect((await inspect(factory)).rows).toEqual([
      { seq: 1, id: "c", priority: 1, createdAt: day(2) },
      { seq: 2, id: "b", priority: 1, createdAt: day(3) },
      { seq: 3, id: "a", priority: 2, createdAt: day(1) },
    ]);
  });

  it("converts a key field's type while another field is the key", async () => {
    const factory = await seed([{ id: "10" }, { id: "9" }]);
    await upgrade(factory, [
      rebuildObjectStoreOp("todos", { keyPath: "temporaryKey", autoIncrement: true }),
      transformRecordsOp("todos", { fields: { id: coerce("int") } }),
      rebuildObjectStoreOp("todos", { keyPath: "id" }),
      transformRecordsOp("todos", { removeFields: ["temporaryKey"] }),
    ]);
    expect(await inspect(factory)).toMatchObject({ keyPath: "id", indexes: INDEXES });
    expect((await inspect(factory)).rows).toEqual([{ id: 9 }, { id: 10 }]);
  });

  it("rebuilds into a compound key and lets later operations use the new store", async () => {
    const factory = await seed([
      { id: "1", tenant: "b", slug: "x" },
      { id: "2", tenant: "a", slug: "y" },
    ]);
    await upgrade(factory, [
      rebuildObjectStoreOp("todos", { keyPath: ["tenant", "slug"] }),
      transformRecordsOp("todos", { removeFields: ["id"] }),
      createIndexOp("todos", "byTenant", { keyPath: "tenant" }),
    ]);
    expect(await inspect(factory)).toMatchObject({
      keyPath: ["tenant", "slug"],
      autoIncrement: false,
      indexes: { ...INDEXES, byTenant: { keyPath: "tenant", unique: false, multiEntry: false } },
      rows: [
        { tenant: "a", slug: "y" },
        { tenant: "b", slug: "x" },
      ],
    });
  });

  it("applies in one upgrade with the migrations a device skipped", async () => {
    const factory = new IDBFactory();
    await upgrade(factory, [
      createMarkerStoreOp(),
      createObjectStoreOp("todos", { keyPath: "id" }),
      createIndexOp("todos", "byCreatedAt", { keyPath: "createdAt" }),
      rebuildObjectStoreOp("todos", { keyPath: "seq", autoIncrement: true, orderBy: "createdAt" }),
    ]);
    expect(await inspect(factory)).toMatchObject({ marker: "new", keyPath: "seq", autoIncrement: true, rows: [] });
  });

  it("works when stores already use the temporary names", async () => {
    const factory = await seed(
      [{ id: "a" }],
      [
        createObjectStoreOp("todos__rebuild", { keyPath: "id" }),
        createIndexOp("todos", "__rebuild_order", { keyPath: "id" }),
      ]
    );
    await upgrade(factory, [rebuildObjectStoreOp("todos", { keyPath: "seq", autoIncrement: true, orderBy: "id" })]);
    expect(await inspect(factory)).toMatchObject({
      stores: ["_prisma_next_marker", "todos", "todos__rebuild"],
      indexes: { __rebuild_order: { keyPath: "id" } },
      rows: [{ seq: 1, id: "a" }],
    });
  });

  it.each([
    {
      name: "a row has no value for the new key",
      rows: [{ id: "a", code: "x" }, { id: "b" }],
      options: { keyPath: "code" },
      message: 'cannot rebuild store "todos": the row with key "b" has no valid value for "code"',
    },
    {
      name: "two rows share the new key",
      rows: [
        { id: "a", code: "x" },
        { id: "b", code: "x" },
        { id: "c", code: "y" },
      ],
      options: { keyPath: "code" },
      message: 'the row with key "b" has the same value for "code" as an earlier row',
    },
    {
      name: "a row has no value to order by",
      rows: [{ id: "a", createdAt: day(1) }, { id: "b" }, { id: "c", createdAt: null }],
      options: { keyPath: "seq", autoIncrement: true, orderBy: "createdAt" },
      message: '2 of its 3 rows have no value for "createdAt"',
    },
    {
      name: "an auto-increment key already holds text",
      rows: [{ id: "a" }],
      options: { keyPath: "id", autoIncrement: true },
      message:
        'the row with key "a" would have a value for "id" that is not a whole number from -2147483648 to 2147483647',
    },
    {
      name: "an auto-increment key already holds a number too large for an Int",
      rows: [{ id: 2147483648 }],
      options: { keyPath: "id", autoIncrement: true },
      message:
        'the row with key 2147483648 would have a value for "id" that is not a whole number from -2147483648 to 2147483647',
    },
    {
      name: "numbering continues past the largest Int",
      rows: [{ id: "a", seq: 2147483647 }, { id: "b" }],
      options: { keyPath: "seq", autoIncrement: true },
      message:
        'the row with key "b" would have a value for "seq" that is not a whole number from -2147483648 to 2147483647',
    },
  ])("rolls the whole upgrade back when $name", async ({ rows, options, message }) => {
    const factory = await seed(rows);
    const before = await inspect(factory);
    await expect(upgrade(factory, [rebuildObjectStoreOp("todos", options)])).rejects.toThrow(message);
    expect(await inspect(factory)).toEqual(before);
    expect(before).toMatchObject({ version: 1, marker: "old", keyPath: "id", rows });
  });

  it("renders as a call that builds the same operation", () => {
    const op = rebuildObjectStoreOp("todos", { keyPath: ["tenant", "slug"], orderBy: "createdAt" });
    const source = renderMigrationTs({ fromHash: "old", toHash: "new", ops: [op] });
    expect(source).toContain("import { Migration, MigrationCLI, rebuildObjectStoreOp }");
    const call = /rebuildObjectStoreOp\((.*)\),/.exec(source)![1]!;
    const [storeName, options] = JSON.parse(`[${call}]`) as Parameters<typeof rebuildObjectStoreOp>;
    expect(rebuildObjectStoreOp(storeName, options)).toEqual(op);
  });
});
