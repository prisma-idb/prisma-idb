/// <reference types="node" />

import "fake-indexeddb/auto";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { buildSymbolTable } from "@prisma/orm-framework/psl-parser";
import { parse } from "@prisma/orm-framework/psl-parser/syntax";
import { interpretPslDocumentToIdbContract } from "@prisma-idb/family-idb/contract-psl";
import { defineContract, type FieldSpec } from "@prisma-idb/family-idb/contract-ts";
import idbFamily from "@prisma-idb/family-idb/pack";
import idbTarget from "@prisma-idb/target-idb/pack";
import { createAutoMigratingIdbClient } from "../src/exports/client-auto";
import { buildContractSpaceFixture } from "./_contract-space-fixture";
import { all } from "../src/exports/orm";

const cases = [
  { scalar: "String", first: "a", equal: "a", second: "b" },
  { scalar: "Int", first: 1, equal: 1, second: 2 },
  { scalar: "Float", first: 1.25, equal: 1.25, second: 2.5 },
  { scalar: "BigInt", first: 1n, equal: 1n, second: 2n },
  { scalar: "Boolean", first: false, equal: false, second: true },
  { scalar: "Decimal", first: "1.0", equal: "1.00", second: "2" },
  { scalar: "DateTime", first: new Date("2026-01-01"), equal: new Date("2026-01-01"), second: new Date("2026-02-01") },
  { scalar: "Bytes", first: new Uint8Array([1]), equal: new Uint8Array([1]), second: new Uint8Array([2]) },
  { scalar: "Json", first: { a: 1, b: [true] }, equal: { b: [true], a: 1 }, second: { a: 2 } },
  { scalar: "Role", first: "ADMIN", equal: "ADMIN", second: "USER" },
] as const;
const opened: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const client of opened.splice(0)) await client.close();
});

/** Open an isolated, migrated store with one required list and one defaulted list. */
async function fixture(scalar: string) {
  const spec = `${scalar}[]` as FieldSpec<"Role">;
  const contract = defineContract({
    family: idbFamily,
    target: idbTarget,
    enums: { Role: ["ADMIN", "USER"] },
    models: {
      Sample: {
        store: "samples",
        key: "id",
        fields: { id: "String", values: spec, defaulted: spec },
        defaults: { defaulted: [] },
      },
    },
  });
  const client = await createAutoMigratingIdbClient({
    contractSpace: buildContractSpaceFixture([contract]),
    dbName: `scalar-lists-${crypto.randomUUID()}`,
  });
  opened.push(client);
  return { client, samples: client.orm["samples"]! };
}

describe.each(cases)("$scalar lists", ({ scalar, first, equal, second }) => {
  it("stores plain arrays, applies only declared defaults and projects fields", async () => {
    const { samples } = await fixture(scalar);
    await expect(samples.create({ id: "missing" })).rejects.toThrow();
    await expect(samples.create({ id: "null-element", values: [null] })).rejects.toThrow();
    expect(await samples.create({ id: "a", values: [first] })).toEqual({ id: "a", values: [first], defaulted: [] });
    expect(await samples.createAll([{ id: "b", values: [] }]).toArray()).toEqual([
      { id: "b", values: [], defaulted: [] },
    ]);
    expect(await samples.createAndCount([{ id: "c", values: [] }])).toBe(1);
    expect(await samples.where({ id: "a" }).select("id").first()).toEqual({ id: "a" });
  });

  it("runs set, single push, addToSet, pull and both pop directions", async () => {
    const { samples } = await fixture(scalar);
    await samples.create({ id: "a", values: [first] });
    expect((await samples.where(all()).updateFirst((u) => [u["values"]!.addToSet(second)]))?.["values"]).toEqual([
      first,
      second,
    ]);
    expect((await samples.where(all()).updateFirst((u) => [u["values"]!.set([first, first])]))?.["values"]).toEqual([
      first,
      first,
    ]);
    expect((await samples.where(all()).updateFirst((u) => [u["values"]!.push(second)]))?.["values"]).toEqual([
      first,
      first,
      second,
    ]);
    expect((await samples.where(all()).updateFirst((u) => [u["values"]!.addToSet(equal)]))?.["values"]).toEqual([
      first,
      first,
      second,
    ]);
    if (scalar === "Json") {
      // pull compares complete elements: a partial object must preserve the larger objects.
      expect((await samples.where(all()).updateFirst((u) => [u["values"]!.pull({ a: 1 })]))?.["values"]).toEqual([
        first,
        first,
        second,
      ]);
    }
    expect((await samples.where(all()).updateFirst((u) => [u["values"]!.pull(equal)]))?.["values"]).toEqual([second]);
    expect((await samples.where(all()).updateFirst((u) => [u["values"]!.pop(1)]))?.["values"]).toEqual([]);
    await samples.where(all()).updateFirst({ values: [first, second] });
    expect((await samples.where(all()).updateFirst((u) => [u["values"]!.pop(-1)]))?.["values"]).toEqual([second]);
    await samples.where(all()).updateFirst({ values: [] });
    expect((await samples.where(all()).updateFirst((u) => [u["values"]!.pop(-1)]))?.["values"]).toEqual([]);
  });

  it("resolves each bulk and upsert operation against its own row", async () => {
    const { samples } = await fixture(scalar);
    await samples
      .createAll([
        { id: "a", values: [] },
        { id: "b", values: [second] },
      ])
      .toArray();
    const rows = await samples
      .where(all())
      .updateAll((u) => [u["values"]!.push(first)])
      .toArray();
    expect(rows.map((row) => row["values"])).toEqual([[first], [second, first]]);
    expect(await samples.where(all()).updateAndCount((u) => [u["values"]!.addToSet(equal)])).toBe(2);
    expect(
      (
        await samples.upsert({
          where: { id: "a" },
          create: { id: "a", values: [] },
          update: (u) => [u["values"]!.push(second)],
        })
      )["values"]
    ).toEqual([first, second]);
    expect(
      (
        await samples.upsert({
          where: { id: "c" },
          create: { id: "c", values: [first] },
          update: (u) => [u["values"]!.push(second)],
        })
      )["values"]
    ).toEqual([first]);
  });

  it("compares complete lists by element codec and orders them lexicographically", async () => {
    const { samples } = await fixture(scalar);
    await samples
      .createAll([
        { id: "a", values: [] },
        { id: "b", values: [first] },
        { id: "c", values: [first, second] },
        { id: "d", values: [second] },
      ])
      .toArray();
    expect((await samples.where((m) => m["values"]!.eq([equal])).all()).map((row) => row["id"])).toEqual(["b"]);
    expect((await samples.where((m) => m["values"]!.neq([equal])).all()).map((row) => row["id"])).toEqual([
      "a",
      "c",
      "d",
    ]);
    expect((await samples.where((m) => m["values"]!.in([[equal], []])).all()).map((row) => row["id"])).toEqual([
      "a",
      "b",
    ]);
    expect((await samples.where((m) => m["values"]!.notIn([[equal], []])).all()).map((row) => row["id"])).toEqual([
      "c",
      "d",
    ]);
    expect((await samples.where((m) => m["values"]!.gt([equal])).all()).map((row) => row["id"])).toEqual(["c", "d"]);
    expect((await samples.where((m) => m["values"]!.gte([equal])).all()).map((row) => row["id"])).toEqual([
      "b",
      "c",
      "d",
    ]);
    expect((await samples.where((m) => m["values"]!.lt([equal])).all()).map((row) => row["id"])).toEqual(["a"]);
    expect((await samples.where((m) => m["values"]!.lte([equal])).all()).map((row) => row["id"])).toEqual(["a", "b"]);
    expect((await samples.orderBy({ values: "asc" }).all()).map((row) => row["id"])).toEqual(["a", "b", "c", "d"]);
    expect((await samples.orderBy({ values: "desc" }).all()).map((row) => row["id"])).toEqual(["d", "c", "b", "a"]);
  });
});

it("rejects unsupported list filters and operations even without matches", async () => {
  const { samples } = await fixture("String");
  await expect(
    samples
      .where((m) => m["values"]!.contains("x"))
      .all()
      .toArray()
  ).rejects.toThrow(/Unsupported operator/);
  await expect(samples.where(all()).updateFirst((u) => [u["values"]!.push(["x"])])).rejects.toThrow();
  await expect(samples.where(all()).updateFirst((u) => [u["values"]!.pop(0 as 1)])).rejects.toThrow(/pop/);
  await expect(samples.where(all()).updateFirst(() => [{ operator: "$unset", field: "values" }])).rejects.toThrow(
    /cannot be unset/
  );
  await expect(samples.where(all()).updateFirst((u) => [u["values"]!.push("x"), u["values"]!.pop(1)])).rejects.toThrow(
    /Conflicting/
  );
});

it("rejects invalid Json list pushes and prior elements that are no longer valid", async () => {
  const { samples, client } = await fixture("Json");
  await samples.create({ id: "current", values: [] });
  await expect(
    samples.where({ id: "current" }).updateFirst((u) => [u["values"]!.push({ nested: [undefined] })])
  ).rejects.toThrow(/JSON-compatible value/);
  expect((await samples.findUnique("current"))?.["values"]).toEqual([]);

  const legacy = { id: "legacy", values: [{ a: 1, b: undefined }], defaulted: [] };
  await client.withTransaction(["samples"], (scope) =>
    scope.execute({ kind: "put", storeName: "samples", record: legacy } as never)
  );
  await expect(samples.where({ id: "legacy" }).updateFirst((u) => [u["values"]!.push(2)])).rejects.toThrow(
    /JSON-compatible value/
  );
  await expect(samples.where({ id: "legacy" }).updateFirst((u) => [u["values"]!.addToSet(2)])).rejects.toThrow(
    /JSON-compatible value/
  );
  expect(await samples.findUnique("legacy")).toStrictEqual(legacy);
});

it("captures a Json list operand before a pending update reads the row", async () => {
  const { samples } = await fixture("Json");
  await samples.create({ id: "a", values: [] });
  const value: { nested: (number | undefined)[] } = { nested: [1] };
  const pending = samples.where(all()).updateFirst((u) => [u["values"]!.push(value)]);
  value.nested[0] = undefined;
  expect((await pending)?.["values"]).toEqual([{ nested: [1] }]);
});

it("matches JSON list elements supplied from another realm", async () => {
  const { samples } = await fixture("Json");
  await samples.create({ id: "a", values: [{ nested: [-0] }] });
  const value: unknown = runInNewContext("({ nested: [-0] })");
  expect((await samples.where(all()).updateFirst((u) => [u["values"]!.addToSet(value)]))?.["values"]).toEqual([
    { nested: [-0] },
  ]);
  expect((await samples.where(all()).updateFirst((u) => [u["values"]!.pull(value)]))?.["values"]).toEqual([]);
});

it("refuses to compare an invalid legacy JSON list and allows replacing it", async () => {
  const { samples, client } = await fixture("Json");
  const cyclic: Record<string, unknown> = {};
  cyclic["self"] = cyclic;
  await client.withTransaction(["samples"], (scope) =>
    scope.execute({
      kind: "put",
      storeName: "samples",
      record: { id: "legacy", values: [cyclic], defaulted: [] },
    } as never)
  );
  await expect(samples.where(all()).updateFirst((u) => [u["values"]!.addToSet(2)])).rejects.toThrow(
    /JSON-compatible value/
  );
  await expect(samples.where(all()).updateFirst((u) => [u["values"]!.pull(2)])).rejects.toThrow(
    /JSON-compatible value/
  );
  expect((await samples.where(all()).updateFirst({ values: [2] }))?.["values"]).toEqual([2]);
});

it("does not reinterpret unmigrated missing lists as empty", async () => {
  const { samples, client } = await fixture("String");
  await client.withTransaction(["samples"], (scope) =>
    scope.execute({ kind: "put", storeName: "samples", record: { id: "old" } } as never)
  );
  expect(await samples.findUnique("old")).toEqual({ id: "old" });
  expect(await samples.where((m) => m["values"]!.eq([])).all()).toEqual([]);
  await expect(samples.where(all()).updateFirst((u) => [u["values"]!.push("x")])).rejects.toThrow(
    /migrate the store first/
  );
  expect(await samples.select("id").all()).toEqual([{ id: "old" }]);
});

it("clones declared defaults and rolls back a bulk operation if a later stored list is invalid", async () => {
  const { samples, client } = await fixture("String");
  const first = await samples.create({ id: "a", values: [] });
  (first["defaulted"] as string[]).push("local-only");
  expect((await samples.create({ id: "b", values: [] }))["defaulted"]).toEqual([]);
  await client.withTransaction(["samples"], (scope) =>
    scope.execute({ kind: "put", storeName: "samples", record: { id: "b" } } as never)
  );
  await expect(
    samples
      .where(all())
      .updateAll((u) => [u["values"]!.push("x")])
      .toArray()
  ).rejects.toThrow(/migrate the store first/);
  expect((await samples.findUnique("a"))?.["values"]).toEqual([]);
});

it("fills a nonempty list default on create and createAll, with its own array per row", async () => {
  const contract = defineContract({
    family: idbFamily,
    target: idbTarget,
    enums: { Role: ["ADMIN", "USER"] },
    models: {
      Sample: {
        store: "samples",
        key: "id",
        fields: { id: "String", tags: "String[]", roles: "Role[]", prices: "Decimal[]" },
        defaults: { tags: ["new", "unverified"], roles: ["USER"], prices: [1.5] },
      },
    },
  });
  const client = await createAutoMigratingIdbClient({
    contractSpace: buildContractSpaceFixture([contract]),
    dbName: `scalar-lists-${crypto.randomUUID()}`,
  });
  opened.push(client);
  const samples = client.orm["samples"]!;
  const first = await samples.create({ id: "a" });
  expect(first).toEqual({ id: "a", tags: ["new", "unverified"], roles: ["USER"], prices: ["1.5"] });
  (first["tags"] as string[]).push("local-only");
  expect(await samples.createAll([{ id: "b" }, { id: "c", tags: [] }]).toArray()).toEqual([
    { id: "b", tags: ["new", "unverified"], roles: ["USER"], prices: ["1.5"] },
    { id: "c", tags: [], roles: ["USER"], prices: ["1.5"] },
  ]);
  expect(await samples.findUnique("a")).toEqual({
    id: "a",
    tags: ["new", "unverified"],
    roles: ["USER"],
    prices: ["1.5"],
  });
});

describe("nonempty list defaults on every create path", () => {
  const SCHEMA = `
    enum Role {
      ADMIN
      USER
    }

    model Author {
      id    String @id
      tags  String[] @default(["a", "b"])
      roles Role[]   @default([USER])
      notes Note[]
    }

    model Note {
      id       String   @id
      tags     String[] @default(["a", "b"])
      roles    Role[]   @default([USER])
      authorId String?
      author   Author?  @relation(fields: [authorId], references: [id])
    }
  `;
  const DEFAULTS = { tags: ["a", "b"], roles: ["USER"] };
  // The contract is built at run time, so the stores are untyped.
  type Row = Record<string, unknown>;
  interface Store {
    create(data: object): Promise<Row>;
    createAll(data: object[]): { toArray(): Promise<Row[]> };
    createAndCount(data: object[]): Promise<number>;
    findUnique(key: string): Promise<Row | null>;
    upsert(args: object): Promise<Row>;
  }
  type Rel = { create(rows: Record<string, unknown> | Record<string, unknown>[]): unknown };

  async function open() {
    const { document, sources } = parse(SCHEMA, "schema.prisma");
    const { symbolTable } = buildSymbolTable({ documents: [document], sources, defaultNamespaceId: "unbound" });
    const result = interpretPslDocumentToIdbContract(symbolTable, "schema.prisma");
    if (!result.ok) throw new Error(JSON.stringify(result.failure.diagnostics));
    const client = await createAutoMigratingIdbClient({
      contractSpace: buildContractSpaceFixture([result.value as never]),
      dbName: `scalar-list-defaults-${crypto.randomUUID()}`,
    });
    opened.push(client);
    return client.orm as unknown as { author: Store; note: Store };
  }

  /**
   * The rows a write returns are the arrays it stored, so each row must own
   * its arrays: a shared default would show up as one array in two rows.
   */
  function expectOwnArrays(rows: Record<string, unknown>[]) {
    for (const row of rows) expect(row).toMatchObject(DEFAULTS);
    const arrays = rows.flatMap((row) => [row["tags"], row["roles"]]);
    expect(new Set(arrays).size).toBe(arrays.length);
  }

  it("clones the default into a child created through a parent", async () => {
    const orm = await open();
    await orm.author.create({
      id: "a1",
      notes: (rel: Rel) => rel.create([{ id: "n1", tags: [] }, { id: "n2" }, { id: "n3" }]),
    });
    expect(await orm.note.findUnique("n1")).toMatchObject({ tags: [], roles: ["USER"] });
    expect(await orm.author.findUnique("a1")).toMatchObject(DEFAULTS);
    expect(await orm.note.findUnique("n2")).toMatchObject(DEFAULTS);
    expect(await orm.note.findUnique("n3")).toMatchObject(DEFAULTS);
  });

  it("clones the default into a parent created through a child", async () => {
    const orm = await open();
    await orm.note.create({ id: "n1", author: (rel: Rel) => rel.create({ id: "a1" }) });
    expect(await orm.author.findUnique("a1")).toMatchObject(DEFAULTS);
    expect(await orm.note.findUnique("n1")).toMatchObject({ ...DEFAULTS, authorId: "a1" });
  });

  it("fills the create arm of upsert, with its own arrays per row", async () => {
    const orm = await open();
    const first = await orm.author.upsert({ where: { id: "a1" }, create: { id: "a1" }, update: {} });
    const second = await orm.author.upsert({ where: { id: "a2" }, create: { id: "a2" }, update: {} });
    expectOwnArrays([first, second]);
    expect(await orm.author.findUnique("a2")).toMatchObject(DEFAULTS);
  });

  it("fills createAndCount rows and createAll rows that set a foreign key", async () => {
    const orm = await open();
    await orm.author.create({ id: "a1", tags: [] });
    expect(await orm.author.createAndCount([{ id: "a2" }, { id: "a3" }])).toBe(2);
    expect(await orm.author.findUnique("a2")).toMatchObject(DEFAULTS);
    expect(await orm.author.findUnique("a3")).toMatchObject(DEFAULTS);
    const rows = await orm.note
      .createAll([
        { id: "n1", authorId: "a1" },
        { id: "n2", authorId: "a1" },
      ])
      .toArray();
    expect(rows).toHaveLength(2);
    const single = await orm.note.create({ id: "n3", authorId: "a1" });
    expectOwnArrays([...rows, single]);
  });
});

describe("defaults on fields named like inherited members", () => {
  it("fills toString, valueOf and constructor on create", async () => {
    const schema = `
      model Item {
        id          String   @id
        toString    String[] @default(["new"])
        valueOf     String[] @default([])
        constructor String   @default("x")
      }
    `;
    const { document, sources } = parse(schema, "schema.prisma");
    const { symbolTable } = buildSymbolTable({ documents: [document], sources, defaultNamespaceId: "unbound" });
    const result = interpretPslDocumentToIdbContract(symbolTable, "schema.prisma");
    if (!result.ok) throw new Error(JSON.stringify(result.failure.diagnostics));
    const client = await createAutoMigratingIdbClient({
      contractSpace: buildContractSpaceFixture([result.value as never]),
      dbName: `inherited-names-${crypto.randomUUID()}`,
    });
    opened.push(client);
    const items = client.orm["item"] as unknown as {
      create(data: object): Promise<Record<string, unknown>>;
      findUnique(key: string): Promise<Record<string, unknown> | null>;
    };
    const expected = { id: "a", toString: ["new"], valueOf: [], constructor: "x" };
    expect(await items.create({ id: "a" })).toEqual(expected);
    expect(await items.findUnique("a")).toEqual(expected);
  });
});
