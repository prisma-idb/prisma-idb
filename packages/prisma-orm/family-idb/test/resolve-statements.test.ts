import { describe, expect, it } from "vitest";
import { buildSymbolTable } from "@prisma/orm-framework/psl-parser";
import { parse } from "@prisma/orm-framework/psl-parser/syntax";
import { interpretPslDocumentToIdbContract } from "../src/core/psl-interpreter";
import { resolveStatements, type StatementText } from "../src/core/resolve-statements";

function contract(source: string) {
  const { document, sources } = parse(source, "test.prisma");
  const { symbolTable } = buildSymbolTable({ documents: [document], sources, defaultNamespaceId: "unbound" });
  const result = interpretPslDocumentToIdbContract(symbolTable, "test.prisma");
  if (!result.ok) throw new Error(JSON.stringify(result.failure));
  return result.value;
}

const origin = contract(`
  model Todo {
    id    String  @id
    title String
    size  Int
    note  String?
    @@map("todos")
  }
  model Tag {
    id String @id
  }
`);
const destination = contract(`
  model Task {
    id   String @id
    name String
    size String
    note String
    link String?
    @@map("todos")
  }
  model Tag {
    id String @id
  }
`);

function resolve(...texts: string[]) {
  const statements = texts.map((entry) => {
    const [verb, text] = entry.split(" ");
    return { verb, text } as StatementText;
  });
  return resolveStatements({ statements, origin, destination });
}

const unbound = { namespaceId: "unbound" };

describe("resolveStatements", () => {
  it("resolves a convert before the renames it depends on, and keeps the order given", () => {
    expect(resolve("convert Task.size", "rename Task.title:Task.name", "rename Todo:Task")).toMatchObject({
      ok: true,
      value: [
        { kind: "convert", entity: "field", field: { ...unbound, model: "Task", field: "size" } },
        {
          kind: "rename",
          entity: "field",
          from: { ...unbound, model: "Todo", field: "title" },
          to: { ...unbound, model: "Task", field: "name" },
        },
        { kind: "rename", entity: "model", from: { ...unbound, model: "Todo" }, to: { ...unbound, model: "Task" } },
      ],
    });
  });

  it("accepts the old model name on the old side of a field rename", () => {
    expect(resolve("rename Todo:Task", "rename Todo.title:Task.name").ok).toBe(true);
  });

  it("resolves a backfill of a field that becomes required", () => {
    expect(resolve("rename Todo:Task", "backfill Task.note").ok).toBe(true);
  });

  it("reads names with the namespace in front as the names without it", () => {
    const plain = resolve("rename Todo:Task", "rename Task.title:Task.name", "convert Task.size");
    expect(plain.ok).toBe(true);
    expect(
      resolve(
        "rename unbound.Todo:unbound.Task",
        "rename unbound.Task.title:unbound.Task.name",
        "convert unbound.Task.size"
      )
    ).toEqual(plain);
  });

  it("refuses to convert an enum field that only changed its namespace's name in the Prisma 8.0.1 upgrade", () => {
    const current = contract(`
      enum Role {
        @@type("text")
        USER = "USER"
      }
      model User {
        id   String @id
        role Role
      }
    `);
    const earlier = JSON.parse(JSON.stringify(current).replaceAll('"unbound"', '"__unbound__"')) as typeof current;
    const statements: StatementText[] = [{ verb: "convert", text: "User.role" }];
    expect(resolveStatements({ statements, origin: earlier, destination: current })).toMatchObject({
      ok: false,
      failure: { why: expect.stringMatching(/same type/) },
    });
  });

  it.each([
    [["rename Todo"], /both must be models or both fields/],
    [["rename Todo:Task.name"], /both must be models or both fields/],
    [["rename a.b.c:Task.name"], /both must be models or both fields/],
    [["rename Nope:Task"], /origin contract has no model "Nope"/],
    [["rename Todo:Nope"], /destination contract has no model "Nope"/],
    [["rename Tag:Task"], /still has a model "Tag"/],
    [["rename Todo:Task", "rename Todo:Task"], /already renames/],
    [["rename Todo:Task", "rename Tag.id:Task.name"], /same model/],
    [["rename Task.title:Task.name"], /origin contract has no model "Task"/],
    [["convert Task"], /doesn't name a field/],
    [["rename Todo:Task", "convert Task.name"], /has no field "name"/],
    [["rename Todo:Task", "convert Task.note"], /same type/],
    [["rename Todo:Task", "backfill Task.link"], /is optional/],
    [["rename Todo:Task", "backfill Task.size"], /already required/],
    [["rename Todo:Task", "convert Task.size", "convert Task.size"], /earlier statement/],
  ])("refuses %j", (texts, why) => {
    expect(resolve(...texts)).toMatchObject({
      ok: false,
      failure: { message: expect.stringContaining("Cannot resolve statement"), why: expect.stringMatching(why) },
    });
  });
});
