import { buildSymbolTable } from "@prisma/orm-framework/psl-parser";
import { parse } from "@prisma/orm-framework/psl-parser/syntax";
import { UNBOUND_DOMAIN_NAMESPACE_ID } from "@prisma/orm-framework/contract/types";
import type { MockInstance } from "vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ContractProjection } from "../src/core/psl-interpreter";
import { interpretPslDocumentToIdbContract } from "../src/core/psl-interpreter";
import { IdbMigrationPlanner } from "@prisma-idb/target-idb/migration";

let warnSpy: MockInstance<(...args: unknown[]) => void>;

beforeEach(() => {
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  warnSpy.mockRestore();
});

function interpret(schema: string, projection?: ContractProjection) {
  const { document, sources } = parse(schema, "test.prisma");
  const { symbolTable: table } = buildSymbolTable({
    documents: [document],
    sources,
    defaultNamespaceId: "__unbound__",
  });
  return interpretPslDocumentToIdbContract(table, "test.prisma", projection !== undefined ? { projection } : undefined);
}

const NS = UNBOUND_DOMAIN_NAMESPACE_ID;

type TestContractField = {
  readonly nullable: boolean;
  readonly type: {
    readonly kind: string;
    readonly codecId: string;
  };
};

type TestContractModel = {
  readonly fields: Record<string, TestContractField>;
  readonly relations: Record<string, unknown>;
  readonly storage: {
    readonly foreignKeys?: readonly Record<string, unknown>[];
    readonly fieldDefaults?: Record<string, unknown>;
    readonly storeName?: string;
    readonly ignored?: boolean;
    readonly ignoredRelations?: readonly string[];
  };
};

describe("interpretPslDocumentToIdbContract", () => {
  describe("basic contract shape", () => {
    it("produces a valid IDB contract for a single model", () => {
      const result = interpret(`
        model User {
          id    String  @id
          name  String
          email String?
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const contract = result.value;
      expect(contract.target).toBe("idb");
      expect(contract.targetFamily).toBe("idb");
      expect(contract.storage.stores).toHaveProperty("user");
      expect(contract.storage.stores["user"]).toMatchObject({ keyPath: "id" });
      expect(contract.roots).toHaveProperty("user");
      expect(contract.domain.namespaces[NS]!.models).toHaveProperty("User");
    });

    it("derives store name from @@map", () => {
      const result = interpret(`
        model User {
          id   String @id
          name String
          @@map("users")
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.storage.stores).toHaveProperty("users");
      expect(result.value.roots).toHaveProperty("users");
    });

    it("defaults store name to lowerFirst(modelName)", () => {
      const result = interpret(`
        model BlogPost {
          id    String @id
          title String
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.storage.stores).toHaveProperty("blogPost");
    });

    it("builds correct ContractField entries", () => {
      const result = interpret(`
        model Item {
          id        String   @id
          name      String
          price     Float?
          createdAt DateTime
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const model = result.value.domain.namespaces[NS]!.models["Item"] as unknown as TestContractModel;
      expect(model.fields["name"]).toMatchObject({
        nullable: false,
        type: { kind: "scalar", codecId: "idb/string@1" },
      });
      expect(model.fields["price"]).toMatchObject({
        nullable: true,
        type: { kind: "scalar", codecId: "idb/double@1" },
      });
      expect(model.fields["createdAt"]).toMatchObject({
        nullable: false,
        type: { kind: "scalar", codecId: "idb/date@1" },
      });
    });

    it("emits profileHash and storageHash", () => {
      const result = interpret(`model T { id String @id }`);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(typeof result.value.storage.storageHash).toBe("string");
      expect(typeof result.value.profileHash).toBe("string");
    });

    it("interprets enum blocks, optional/list enum fields, and enum defaults", () => {
      const result = interpret(`
        enum Role {
          USER
          ADMIN
        }

        model User {
          id            String @id
          role          Role   @default(USER)
          invitedAs     Role?
          previousRoles Role[]
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const ns = result.value.domain.namespaces[NS]!;
      expect(ns.enum?.["Role"]).toEqual({
        codecId: "idb/string@1",
        members: [
          { name: "USER", value: "USER" },
          { name: "ADMIN", value: "ADMIN" },
        ],
      });
      expect(ns.models["User"]!.fields["role"]).toMatchObject({
        nullable: false,
        type: { kind: "scalar", codecId: "idb/string@1" },
        valueSet: { plane: "domain", entityKind: "enum", namespaceId: NS, entityName: "Role" },
      });
      expect(ns.models["User"]!.fields["invitedAs"]).toMatchObject({ nullable: true });
      expect(ns.models["User"]!.fields["previousRoles"]).toMatchObject({ many: { elementNullable: false } });
      expect(result.value.execution?.mutations.defaults).toContainEqual({
        ref: { namespace: NS, entry: "user", field: "role" },
        onCreate: { kind: "generator", id: "literal", params: { value: "USER" } },
      });
      expect(JSON.parse(JSON.stringify(result.value)).domain.namespaces[NS].enum.Role.members).toEqual([
        { name: "USER", value: "USER" },
        { name: "ADMIN", value: "ADMIN" },
      ]);
    });

    it("drops enums used only by excluded models or fields in the client projection", () => {
      const schema = `
        enum Role { USER ADMIN }
        enum Secret { A B }
        enum Audit { X }
        model User {
          id     String @id
          role   Role
          secret Secret @idb.exclude
        }
        model AuditLog {
          id   String @id
          kind Audit
          @@idb.exclude
        }
      `;
      const enumNames = (projection?: ContractProjection) => {
        const result = interpret(schema, projection);
        expect(result.ok).toBe(true);
        if (!result.ok) return [];
        return Object.keys(result.value.domain.namespaces[NS]!.enum ?? {}).sort();
      };
      expect(enumNames()).toEqual(["Audit", "Role", "Secret"]);
      expect(enumNames("client")).toEqual(["Role"]);
    });

    it("still diagnoses a malformed enum that only excluded fields use in the client projection", () => {
      const result = interpret(
        `
        enum Secret { }
        model User {
          id     String @id
          secret Secret @idb.exclude
        }
      `,
        "client"
      );
      expect(result.ok).toBe(false);
    });

    it("rejects an enum default that is not a declared member", () => {
      const result = interpret(`
        enum Role { USER ADMIN }
        model User {
          id   String @id
          role Role   @default(OWNER)
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: "IDB_INVALID_ENUM_DEFAULT" })])
      );
    });

    it('stores a member\'s `= "value"` mapping and uses it for defaults', () => {
      const result = interpret(`
        enum Role {
          USER  = "user"
          ADMIN = "admin"
        }
        model User {
          id   String @id
          role Role   @default(USER)
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.domain.namespaces[NS]!.enum?.["Role"]?.members).toEqual([
        { name: "USER", value: "user" },
        { name: "ADMIN", value: "admin" },
      ]);
      expect(result.value.execution?.mutations.defaults).toContainEqual({
        ref: { namespace: NS, entry: "user", field: "role" },
        onCreate: { kind: "generator", id: "literal", params: { value: "user" } },
      });
    });
  });

  describe("@@id model-level attribute", () => {
    it("accepts @@id([field]) as equivalent to @id", () => {
      const result = interpret(`
        model Post {
          id    String
          title String
          @@id([id])
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.storage.stores["post"]).toMatchObject({ keyPath: "id" });
    });

    it("accepts compound @@id as an ordered array keyPath", () => {
      const result = interpret(`
        model Post {
          a String
          b String
          @@id([a, b])
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.storage.stores["post"]).toMatchObject({ keyPath: ["a", "b"] });
    });

    it("preserves declaration order for compound @@id (order-sensitive)", () => {
      const result = interpret(`
        model Post {
          a String
          b String
          @@id([b, a])
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.storage.stores["post"]).toMatchObject({ keyPath: ["b", "a"] });
    });

    it("errors when @@id repeats a field", () => {
      const result = interpret(`
        model Post {
          a String
          @@id([a, a])
        }
      `);
      expect(result.ok).toBe(false);
    });

    it("errors when a compound @@id member is optional", () => {
      const result = interpret(`
        model Post {
          a String
          b String?
          @@id([a, b])
        }
      `);
      expect(result.ok).toBe(false);
    });

    it("errors when a compound @@id member has @default(autoincrement())", () => {
      const result = interpret(`
        model Post {
          a Int    @default(autoincrement())
          b String
          @@id([a, b])
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics[0]!.code).toBe("IDB_AUTOINCREMENT_ON_COMPOUND_KEY");
    });

    it("errors when declaring @id on multiple fields (use @@id([...]) instead)", () => {
      const result = interpret(`
        model Post {
          a String @id
          b String @id
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics[0]!.code).toBe("IDB_MULTIPLE_ID_FIELDS");
    });

    it("errors when both @id and @@id are used", () => {
      const result = interpret(`
        model Post {
          id String @id
          @@id([id])
        }
      `);
      expect(result.ok).toBe(false);
    });
  });

  describe("indexes", () => {
    it("creates IDB index from @@index", () => {
      const result = interpret(`
        model User {
          id    String @id
          email String
          @@index([email])
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const store = result.value.storage.stores["user"]!;
      expect(store.indexes).toHaveProperty("email");
      expect(store.indexes!["email"]).toMatchObject({ keyPath: "email", unique: false });
    });

    it("creates unique IDB index from @@unique", () => {
      const result = interpret(`
        model User {
          id    String @id
          email String
          @@unique([email])
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const store = result.value.storage.stores["user"]!;
      expect(store.indexes).toHaveProperty("email_unique");
      expect(store.indexes!["email_unique"]).toMatchObject({ keyPath: "email", unique: true });
    });

    it.each(["byEmail", "constructor"])("keeps an explicitly named unique index (%s)", (name) => {
      const result = interpret(`
        model User {
          id    String @id
          email String
          @@unique([email], name: "${name}")
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const store = result.value.storage.stores["user"]!;
      expect(Object.entries(store.indexes ?? {})).toEqual([[name, { keyPath: "email", unique: true }]]);
    });

    describe.each([
      ["__proto__", "JavaScript reads it as an object's prototype rather than as a key"],
      ["_generated", "contract emission drops every key with that name"],
    ])("the reserved name %s", (name, reason) => {
      it.each([
        [
          "an index",
          `model User {\n id String @id\n email String\n @@unique([email], name: "${name}")\n}`,
          `Model "User" index name`,
        ],
        ["a field", `model User {\n id String @id\n ${name} String\n}`, `Model "User" field name`],
        ["a store", `model User {\n id String @id\n @@map("${name}")\n}`, `Model "User" store name`],
        ["a model", `model ${name} {\n id String @id\n}`, "Model name"],
        [
          "a relation",
          `model User {\n id String @id\n}\nmodel Post {\n id String @id\n authorId String\n ${name} User @relation(fields: [authorId], references: [id])\n}`,
          `Model "Post" relation name`,
        ],
        ["an enum", `enum ${name} {\n A\n}\nmodel User {\n id String @id\n}`, "Enum name"],
        ["an enum member", `enum Role {\n ${name}\n}\nmodel User {\n id String @id\n}`, `Enum "Role" member name`],
      ])("refuses %s with that name", (_, schema, label) => {
        const result = interpret(schema);
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.failure.diagnostics.map(({ code, message }) => [code, message])).toContainEqual([
          "IDB_RESERVED_NAME",
          `${label} "${name}" can't be used: ${reason}. Rename it.`,
        ]);
      });
    });

    it("refuses the store that holds the contract marker", () => {
      const result = interpret(`model User {\n id String @id\n @@map("_prisma_next_marker")\n}`);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics.map(({ code, message }) => [code, message])).toContainEqual([
        "IDB_RESERVED_NAME",
        `Model "User" store name "_prisma_next_marker" can't be used: the client keeps its contract marker in a store with that name. Rename it.`,
      ]);
    });

    it("creates unique index from @unique field attribute", () => {
      const result = interpret(`
        model User {
          id    String @id
          email String @unique
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const store = result.value.storage.stores["user"]!;
      expect(store.indexes).toHaveProperty("email_unique");
      expect(store.indexes!["email_unique"]).toMatchObject({ unique: true });
    });

    it("creates a compound index from @@index([a, b]) as an ordered array keyPath", () => {
      const result = interpret(`
        model User {
          id    String @id
          first String
          last  String
          @@index([first, last])
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const store = result.value.storage.stores["user"]!;
      expect(store.indexes).toHaveProperty("first_last");
      expect(store.indexes!["first_last"]).toMatchObject({ keyPath: ["first", "last"], unique: false });
    });

    it("creates a compound unique index from @@unique([a, b]) with a joined default name", () => {
      const result = interpret(`
        model Membership {
          id     String @id
          userId String
          orgId  String
          @@unique([userId, orgId])
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const store = result.value.storage.stores["membership"]!;
      expect(store.indexes).toHaveProperty("userId_orgId_unique");
      expect(store.indexes!["userId_orgId_unique"]).toMatchObject({ keyPath: ["userId", "orgId"], unique: true });
    });

    it("preserves declaration order for a compound index (order-sensitive)", () => {
      const result = interpret(`
        model User {
          id    String @id
          first String
          last  String
          @@index([last, first])
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const store = result.value.storage.stores["user"]!;
      expect(store.indexes!["last_first"]).toMatchObject({ keyPath: ["last", "first"] });
    });

    it("names a compound index from an explicit name: arg", () => {
      const result = interpret(`
        model User {
          id    String @id
          first String
          last  String
          @@index([first, last], name: "byFullName")
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const store = result.value.storage.stores["user"]!;
      expect(store.indexes).toHaveProperty("byFullName");
    });

    it("errors when @@index repeats a field", () => {
      const result = interpret(`
        model User {
          id    String @id
          first String
          @@index([first, first])
        }
      `);
      expect(result.ok).toBe(false);
    });

    it("does not conflate a compound index with a multiEntry index (PSL has no multiEntry authoring surface)", () => {
      const result = interpret(`
        model User {
          id    String @id
          first String
          last  String
          @@index([first, last])
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const idx = result.value.storage.stores["user"]!.indexes!["first_last"]!;
      expect(idx.multiEntry).toBeUndefined();
    });
  });

  describe("IDB valid-key type validation (ADR 016)", () => {
    it("errors when @id is Boolean", () => {
      const result = interpret(`
        model Flag {
          active Boolean @id
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics[0]!.code).toBe("IDB_INVALID_KEY_TYPE");
    });

    it("errors when @id is BigInt", () => {
      const result = interpret(`
        model Counter {
          n BigInt @id
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics[0]!.code).toBe("IDB_INVALID_KEY_TYPE");
    });

    it("errors when @id is Json", () => {
      const result = interpret(`
        model Blob {
          data Json @id
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics[0]!.code).toBe("IDB_INVALID_KEY_TYPE");
    });

    it("errors when a @@id([…]) field is Boolean", () => {
      const result = interpret(`
        model Flag {
          active Boolean
          @@id([active])
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics[0]!.code).toBe("IDB_INVALID_KEY_TYPE");
    });

    it("errors when a @unique field is Boolean", () => {
      const result = interpret(`
        model OutboxEvent {
          id     String  @id
          synced Boolean @unique
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics[0]!.code).toBe("IDB_INVALID_INDEX_KEY_TYPE");
    });

    it("errors when a @@index([…]) field is BigInt", () => {
      const result = interpret(`
        model Counter {
          id String @id
          n  BigInt
          @@index([n])
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics[0]!.code).toBe("IDB_INVALID_INDEX_KEY_TYPE");
    });

    it("errors when a @@unique([…]) field is Json", () => {
      const result = interpret(`
        model Blob {
          id   String @id
          data Json
          @@unique([data])
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics[0]!.code).toBe("IDB_INVALID_INDEX_KEY_TYPE");
    });

    it("errors when a relation's auto-created FK index is on a Boolean-typed field", () => {
      // Pathological, but the auto-generated FK index (psl-interpreter.ts's
      // "default index on the FK field(s)") must be checked too, not just
      // explicit @@index/@@unique/@unique — it goes through the same
      // `indexes` map.
      const result = interpret(`
        model User {
          id    String @id
          posts Post[]
        }
        model Post {
          id       String  @id
          authorId Boolean
          author   User    @relation(fields: [authorId], references: [id])
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics.some((d) => d.code === "IDB_INVALID_INDEX_KEY_TYPE")).toBe(true);
    });

    it("rejects a relation whose foreign-key field is not declared, pointing at the relation", () => {
      const result = interpret(`
        model User {
          id String @id
        }
        model Post {
          id   String @id
          user User   @relation(fields: [missing], references: [id])
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      const diagnostic = result.failure.diagnostics.find((d) => d.code === "IDB_INVALID_INDEX");
      expect(diagnostic?.message).toContain('references field "missing"');
      expect(diagnostic?.span).toBeDefined();
    });

    it("indexes a foreign key named like an inherited object key", () => {
      // The previous `in` check treated "constructor" as an existing index and skipped it, leaving
      // the foreign key unindexed. Such a contract now gets the index, so its storageHash changes.
      const result = interpret(`
        model User {
          id String @id
        }
        model Post {
          id          String @id
          constructor String
          user        User   @relation(fields: [constructor], references: [id])
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.storage.stores["post"]!.indexes).toEqual({
        constructor: { keyPath: "constructor", unique: false },
      });
    });

    it("accepts String, Int, Float, DateTime, Decimal, and Bytes as @id or index types", () => {
      const result = interpret(`
        model Types {
          id  String   @id
          n   Int
          f   Float
          d   DateTime
          dec Decimal
          b   Bytes
          @@index([n])
          @@index([f])
          @@index([d])
          @@index([dec])
          @@index([b])
        }
      `);
      expect(result.ok).toBe(true);
    });

    it("does not double-report a field that already failed IDB_UNSUPPORTED_FIELD_TYPE", () => {
      const result = interpret(`
        model User {
          id   Unknown @id
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics.map((d) => d.code)).toEqual(["IDB_UNSUPPORTED_FIELD_TYPE"]);
    });
  });

  describe("relations", () => {
    it("builds N:1 and 1:N relations between two models", () => {
      const result = interpret(`
        model User {
          id    String @id
          name  String
          posts Post[]
        }

        model Post {
          id     String @id
          title  String
          userId String
          user   User   @relation(fields: [userId], references: [id])
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const userModel = result.value.domain.namespaces[NS]!.models["User"] as unknown as TestContractModel;
      const postModel = result.value.domain.namespaces[NS]!.models["Post"] as unknown as TestContractModel;

      // Post has N:1 (user) → points to User
      expect(postModel.relations["user"]).toMatchObject({
        cardinality: "N:1",
        on: { localFields: ["userId"], targetFields: ["id"] },
      });

      // User has 1:N (posts) → points to Post
      expect(userModel.relations["posts"]).toMatchObject({
        cardinality: "1:N",
        on: { localFields: ["id"], targetFields: ["userId"] },
      });
      expect(userModel.relations["posts"]).not.toHaveProperty("nullable");
    });

    it("marks a to-one relation nullable from the relation field's optionality", () => {
      const result = interpret(`
        model User {
          id       String  @id
          posts    Post[]
          comments Comment[]
        }
        model Post {
          id     String @id
          userId String
          user   User   @relation(fields: [userId], references: [id])
        }
        model Comment {
          id     String  @id
          userId String?
          user   User?   @relation(fields: [userId], references: [id])
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const models = result.value.domain.namespaces[NS]!.models as unknown as Record<string, TestContractModel>;
      expect(models["Post"]!.relations["user"]).toMatchObject({ cardinality: "N:1", nullable: false });
      expect(models["Comment"]!.relations["user"]).toMatchObject({ cardinality: "N:1", nullable: true });
    });

    it("stores onDelete in the model's foreign keys", () => {
      const result = interpret(`
        model User {
          id    String @id
          posts Post[]
        }
        model Post {
          id     String @id
          userId String
          user   User   @relation(fields: [userId], references: [id], onDelete: Cascade)
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const postModel = result.value.domain.namespaces[NS]!.models["Post"] as unknown as TestContractModel;
      expect(postModel.storage.foreignKeys).toEqual([{ relation: "user", onDelete: "cascade" }]);
    });

    it("stores onUpdate in the model's foreign keys", () => {
      const result = interpret(`
        model User {
          id    String @id
          posts Post[]
        }
        model Post {
          id     String @id
          userId String
          user   User   @relation(fields: [userId], references: [id], onUpdate: SetNull)
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const postModel = result.value.domain.namespaces[NS]!.models["Post"] as unknown as TestContractModel;
      expect(postModel.storage.foreignKeys).toEqual([{ relation: "user", onUpdate: "setNull" }]);
    });

    it("lists every foreign key in field declaration order", () => {
      const result = interpret(`
        model User {
          id     String @id
          edited Post[] @relation("edited")
          posts  Post[] @relation("authored")
        }
        model Post {
          id       String @id
          editorId String
          editor   User   @relation("edited", fields: [editorId], references: [id])
          authorId String
          author   User   @relation("authored", fields: [authorId], references: [id], onDelete: Cascade)
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const postModel = result.value.domain.namespaces[NS]!.models["Post"] as unknown as TestContractModel;
      expect(postModel.storage.foreignKeys).toEqual([
        { relation: "editor" },
        { relation: "author", onDelete: "cascade" },
      ]);
    });

    it("stores both onDelete and onUpdate on the same relation", () => {
      const result = interpret(`
        model User {
          id    String @id
          posts Post[]
        }
        model Post {
          id     String @id
          userId String
          user   User   @relation(fields: [userId], references: [id], onDelete: Cascade, onUpdate: Restrict)
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const postModel = result.value.domain.namespaces[NS]!.models["Post"] as unknown as TestContractModel;
      expect(postModel.storage.foreignKeys).toEqual([{ relation: "user", onDelete: "cascade", onUpdate: "restrict" }]);
    });

    it("errors on an unknown onUpdate value", () => {
      const result = interpret(`
        model User {
          id    String @id
          posts Post[]
        }
        model Post {
          id     String @id
          userId String
          user   User   @relation(fields: [userId], references: [id], onUpdate: Bogus)
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics[0]!.code).toBe("IDB_UNKNOWN_REFERENTIAL_ACTION");
    });

    it("automatically creates an index on the FK field", () => {
      const result = interpret(`
        model User {
          id    String @id
          posts Post[]
        }
        model Post {
          id     String @id
          userId String
          user   User   @relation(fields: [userId], references: [id])
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const postStore = result.value.storage.stores["post"]!;
      expect(postStore.indexes).toHaveProperty("userId");
    });

    it("errors on missing @relation attribute", () => {
      const result = interpret(`
        model User {
          id   String @id
          post Post
        }
        model Post {
          id String @id
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics[0]!.code).toBe("IDB_MISSING_RELATION_ATTRIBUTE");
    });

    it.each([
      {
        attribute: "@relation(onDelete: Cascade)",
        code: "IDB_RELATION_ACTION_NOT_ON_FOREIGN_KEY",
        message:
          'Back-relation list field "User.posts" can\'t declare onDelete or onUpdate. Declare them on the relation field in "Post" that holds the foreign key.',
      },
      {
        attribute: "@relation(onUpdate: SetNull)",
        code: "IDB_RELATION_ACTION_NOT_ON_FOREIGN_KEY",
        message:
          'Back-relation list field "User.posts" can\'t declare onDelete or onUpdate. Declare them on the relation field in "Post" that holds the foreign key.',
      },
      {
        attribute: "@relation(fields: [id], references: [userId])",
        code: "IDB_INVALID_RELATION",
        message:
          'Back-relation list field "User.posts" can\'t declare fields or references. Declare them on the relation field in "Post" that holds the foreign key.',
      },
    ])("rejects $attribute on a back-relation list", ({ attribute, code, message }) => {
      const result = interpret(`
        model User {
          id    String @id
          posts Post[] ${attribute}
        }
        model Post {
          id     String @id
          userId String
          user   User   @relation(fields: [userId], references: [id])
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics).toEqual([expect.objectContaining({ code, message })]);
    });

    it("rejects actions on a back-relation list targeting an excluded model in client projection", () => {
      const result = interpret(
        `
        model User {
          id    String @id
          posts Post[] @relation(onDelete: Cascade)
        }
        model Post {
          id     String @id
          userId String
          user   User   @relation(fields: [userId], references: [id])
          @@idb.exclude
        }
      `,
        "client"
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics).toEqual([
        expect.objectContaining({
          code: "IDB_RELATION_ACTION_NOT_ON_FOREIGN_KEY",
          message:
            'Back-relation list field "User.posts" can\'t declare onDelete or onUpdate. Declare them on the relation field in "Post" that holds the foreign key.',
        }),
      ]);
    });

    it("errors when backrelation has no matching FK", () => {
      const result = interpret(`
        model User {
          id    String @id
          posts Post[]
        }
        model Post {
          id    String @id
          title String
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics[0]!.code).toBe("IDB_UNRESOLVED_BACKRELATION");
    });

    it.each(["both", "constructor", "__proto__"])("rejects two indexes with the name %s", (name) => {
      const result = interpret(`
        model Item {
          id String @id
          a  String
          b  String
          @@unique([a], name: "${name}")
          @@index([b], name: "${name}")
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics.map(({ code, message }) => [code, message])).toContainEqual([
        "IDB_INVALID_INDEX",
        `Model "Item" declares index name "${name}" more than once. Give each index its own name.`,
      ]);
    });

    it.each([
      {
        name: "a field-level @unique",
        schema: `
          model Post {
            id    String @id
            email String @unique
            other String
            @@unique([other], name: "email_unique")
          }`,
        projection: undefined,
        message:
          'Model "Post" has two different indexes named "email_unique": one declared with that name and one generated from @unique on "email".',
      },
      {
        name: "a unique foreign key",
        schema: `
          model User {
            id    String @id
            posts Post[]
          }
          model Post {
            id       String @id
            other    String
            authorId String @unique
            author   User   @relation(fields: [authorId], references: [id])
            @@index([other], name: "authorId_unique")
          }`,
        projection: undefined,
        message:
          'Model "Post" has two different indexes named "authorId_unique": one declared with that name and one generated from @unique on "authorId".',
      },
      {
        name: "an excluded field's @unique",
        schema: `
          model Post {
            id    String @id
            email String @unique @idb.exclude
            other String
            @@index([other], name: "email_unique")
          }`,
        projection: "client" as const,
        message:
          'Model "Post" has two different indexes named "email_unique": one declared with that name and one generated from @unique on "email".',
      },
      {
        name: "a model-level index without a name",
        schema: `
          model Post {
            id    String @id
            a     String
            b     String
            @@index([a])
            @@unique([b], name: "a")
          }`,
        projection: undefined,
        message:
          'Model "Post" has two different indexes named "a": one generated from @@index([a]) and one declared with that name.',
      },
    ])("rejects a declared index name that $name generates on other fields", ({ schema, projection, message }) => {
      const result = interpret(schema, projection);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      const diagnostic = result.failure.diagnostics.find(({ code }) => code === "IDB_INVALID_INDEX");
      expect(diagnostic?.message).toBe(
        `${message} Give the declared index another name, or name a generated one with name: on @@index or @@unique.`
      );
    });

    it("merges a field-level @unique into a model-level @@index with the same name", () => {
      const result = interpret(`
        model Post {
          id    String @id
          email String @unique
          @@index([email], name: "email_unique")
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.storage.stores["post"]!.indexes).toEqual({
        email_unique: { keyPath: "email", unique: true },
      });
    });

    it.each([
      ['@@index([value], map: "by_value")', false],
      ['@@unique([value], map: "by_value")', true],
    ])("merges a repeated index over the same fields into one: %s", (second, unique) => {
      const result = interpret(`
        model Item {
          id    String @id
          value String
          @@index([value], map: "by_value")
          ${second}
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const store = result.value.storage.stores["item"]!;
      expect(store.indexes).toEqual({ by_value: { keyPath: "value", unique } });
    });
  });

  describe("error cases", () => {
    it("errors when no @id is declared", () => {
      const result = interpret(`
        model User {
          id   String
          name String
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics[0]!.code).toBe("IDB_MISSING_ID");
    });

    it("errors on namespace blocks", () => {
      const result = interpret(`
        namespace auth {
          model User { id String @id }
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics[0]!.code).toBe("IDB_UNSUPPORTED_NAMESPACE_BLOCK");
    });

    it("errors on unsupported scalar types", () => {
      const result = interpret(`
        model User {
          id   String @id
          data Unknown
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics[0]!.code).toBe("IDB_UNSUPPORTED_FIELD_TYPE");
    });

    it("handles multiple models correctly", () => {
      const result = interpret(`
        model Category {
          id   String @id
          name String
          posts Post[]
        }
        model Post {
          id         String   @id
          title      String
          categoryId String
          category   Category @relation(fields: [categoryId], references: [id])
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(Object.keys(result.value.storage.stores)).toEqual(expect.arrayContaining(["category", "post"]));
    });
  });

  describe("all Prisma scalar types", () => {
    it("maps all supported scalar types to correct codec IDs", () => {
      const result = interpret(`
        model Types {
          id        String   @id
          str       String
          int       Int
          float     Float
          bool      Boolean
          date      DateTime
          bigint    BigInt
          decimal   Decimal
          json      Json
          bytes     Bytes
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const model = result.value.domain.namespaces[NS]!.models["Types"] as unknown as TestContractModel;
      expect(model.fields["str"]?.type.codecId).toBe("idb/string@1");
      expect(model.fields["int"]?.type.codecId).toBe("idb/int32@1");
      expect(model.fields["float"]?.type.codecId).toBe("idb/double@1");
      expect(model.fields["bool"]?.type.codecId).toBe("idb/bool@1");
      expect(model.fields["date"]?.type.codecId).toBe("idb/date@1");
      expect(model.fields["bigint"]?.type.codecId).toBe("idb/bigint@1");
      expect(model.fields["decimal"]?.type.codecId).toBe("idb/decimal@1");
      expect(model.fields["json"]?.type.codecId).toBe("idb/json@1");
      expect(model.fields["bytes"]?.type.codecId).toBe("idb/bytes@1");
    });
  });

  describe("@idb.exclude / @@idb.exclude (ADR 012)", () => {
    it("ignores the exclude attributes entirely in full projection (default)", () => {
      const result = interpret(`
        model User {
          id           String @id
          name         String
          passwordHash String @idb.exclude
        }

        model AuditLog {
          id String @id
          @@idb.exclude
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.domain.namespaces[NS]!.models).toHaveProperty("User");
      expect(result.value.domain.namespaces[NS]!.models).toHaveProperty("AuditLog");
      const userModel = result.value.domain.namespaces[NS]!.models["User"] as unknown as TestContractModel;
      expect(userModel.fields).toHaveProperty("passwordHash");
    });

    it("drops a field marked @idb.exclude in client projection", () => {
      const result = interpret(
        `
        model User {
          id           String @id
          name         String
          passwordHash String @idb.exclude
        }
      `,
        "client"
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const model = result.value.domain.namespaces[NS]!.models["User"] as unknown as TestContractModel;
      expect(model.fields).toHaveProperty("name");
      expect(model.fields).not.toHaveProperty("passwordHash");
    });

    it("drops a whole model marked @@idb.exclude in client projection", () => {
      const result = interpret(
        `
        model User {
          id String @id
        }

        model AuditLog {
          id     String @id
          action String
          @@idb.exclude
        }
      `,
        "client"
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.domain.namespaces[NS]!.models).toHaveProperty("User");
      expect(result.value.domain.namespaces[NS]!.models).not.toHaveProperty("AuditLog");
      expect(result.value.storage.stores).not.toHaveProperty("auditLog");
      expect(result.value.roots).not.toHaveProperty("auditLog");
    });

    it("errors when excluding the @id key field", () => {
      const result = interpret(
        `
        model User {
          id String @id @idb.exclude
        }
      `,
        "client"
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics.map((d) => d.code)).toContain("IDB_CANNOT_EXCLUDE_KEY_FIELD");
    });

    it("errors when an @@index/@@unique references an excluded field", () => {
      const result = interpret(
        `
        model User {
          id    String @id
          email String @idb.exclude
          @@index([email])
        }
      `,
        "client"
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics.map((d) => d.code)).toContain("IDB_INDEX_ON_EXCLUDED_FIELD");
    });

    it("errors when a field-level @unique is combined with @idb.exclude", () => {
      const result = interpret(
        `
        model User {
          id    String @id
          email String @unique @idb.exclude
        }
      `,
        "client"
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics.map((d) => d.code)).toContain("IDB_INDEX_ON_EXCLUDED_FIELD");
    });

    it("errors when excluding a scalar field that backs a relation's FK", () => {
      const result = interpret(
        `
        model User {
          id    String @id
          posts Post[]
        }
        model Post {
          id     String @id
          userId String @idb.exclude
          user   User   @relation(fields: [userId], references: [id])
        }
      `,
        "client"
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics.map((d) => d.code)).toContain("IDB_CANNOT_EXCLUDE_RELATION_FIELD");
    });

    it("errors when @idb.exclude is placed directly on a relation field", () => {
      const result = interpret(
        `
        model User {
          id    String @id
          posts Post[]
        }
        model Post {
          id     String @id
          userId String
          user   User   @relation(fields: [userId], references: [id]) @idb.exclude
        }
      `,
        "client"
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics.map((d) => d.code)).toContain("IDB_EXCLUDE_ON_RELATION_FIELD_UNSUPPORTED");
    });

    it("errors on @idb.exclude on a relation field that is also @ignore", () => {
      const result = interpret(
        `
        model User {
          id    String @id
          posts Post[]
        }
        model Post {
          id     String @id
          userId String
          user   User   @relation(fields: [userId], references: [id]) @ignore @idb.exclude
        }
      `,
        "client"
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics.map((d) => d.code)).toContain("IDB_EXCLUDE_ON_RELATION_FIELD_UNSUPPORTED");
    });

    it("errors when a relation references an excluded unique field on the target model", () => {
      const result = interpret(
        `
        model User {
          id    String @id
          email String @unique @idb.exclude
        }
        model Post {
          id        String @id
          userEmail String
          user      User   @relation(fields: [userEmail], references: [email])
        }
      `,
        "client"
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics.map((d) => d.code)).toContain("IDB_CANNOT_EXCLUDE_RELATION_FIELD");
    });

    it("excludes a self-contained model with no relations cleanly", () => {
      const result = interpret(
        `
        model User {
          id    String @id
          name  String
        }
        model AuditLog {
          id        String   @id
          action    String
          createdAt DateTime
          @@idb.exclude
        }
      `,
        "client"
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(Object.keys(result.value.storage.stores)).toEqual(["user"]);
    });
  });

  describe("FK projection cascade (ADR 013)", () => {
    it("drops a surviving model's backrelation to an excluded model, keeping the surviving model", () => {
      const result = interpret(
        `
        model User {
          id    String @id
          posts Post[]
        }
        model Post {
          id     String @id
          userId String
          user   User   @relation(fields: [userId], references: [id])
          @@idb.exclude
        }
      `,
        "client"
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(Object.keys(result.value.storage.stores)).toEqual(["user"]);
      const models = result.value.domain.namespaces[NS]!.models as Record<string, { relations: object }>;
      expect(models["User"]!.relations).not.toHaveProperty("posts");
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('"User.posts"'))).toBe(true);
    });

    it("drops a required N:1 relation to an excluded model, keeping the model and its FK scalar field", () => {
      const result = interpret(
        `
        model User {
          id String @id
          @@idb.exclude
        }
        model Post {
          id     String @id
          userId String
          user   User   @relation(fields: [userId], references: [id])
        }
      `,
        "client"
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(Object.keys(result.value.storage.stores)).toEqual(["post"]);
      const models = result.value.domain.namespaces[NS]!.models as Record<
        string,
        { fields: object; relations: object }
      >;
      expect(models).not.toHaveProperty("User");
      expect(models).toHaveProperty("Post");
      expect(models["Post"]!.relations).not.toHaveProperty("user");
      // Orphaned FK scalar field is kept, per ADR 013, even though it was required.
      expect(models["Post"]!.fields).toHaveProperty("userId");
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('"Post.user"'))).toBe(true);
    });

    it("does not cascade through a chain of required relations — only the directly-excluded model's relation is dropped", () => {
      const result = interpret(
        `
        model C {
          id String @id
          @@idb.exclude
        }
        model B {
          id  String @id
          cId String
          c   C      @relation(fields: [cId], references: [id])
        }
        model A {
          id  String @id
          bId String
          b   B      @relation(fields: [bId], references: [id])
        }
      `,
        "client"
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      // B and A both survive — only C (the explicitly excluded model) is gone.
      // A's relation to B is untouched since B was never excluded.
      expect(Object.keys(result.value.storage.stores).sort()).toEqual(["a", "b"]);
      const models = result.value.domain.namespaces[NS]!.models as Record<string, { relations: object }>;
      expect(models["B"]!.relations).not.toHaveProperty("c");
      expect(models["A"]!.relations).toHaveProperty("b");
    });

    it("keeps a required N:1 relation whose target survives", () => {
      const result = interpret(
        `
        model User {
          id    String @id
          posts Post[]
        }
        model Post {
          id     String @id
          userId String
          user   User   @relation(fields: [userId], references: [id])
        }
      `,
        "client"
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const models = result.value.domain.namespaces[NS]!.models as Record<string, { relations: object }>;
      expect(models["Post"]!.relations).toHaveProperty("user");
      expect(models["User"]!.relations).toHaveProperty("posts");
    });
  });

  describe("type constructors", () => {
    it("omits `execution` entirely when no model has a generated default", () => {
      const result = interpret(`model Post { id String @id }`);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.execution).toBeUndefined();
    });

    it.each(["other.thing()", "temporal.timestamp()"])("errors on the type constructor %s", (type) => {
      const result = interpret(`
        model Post {
          id String @id
          ts ${type}
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics[0]!.code).toBe("IDB_UNSUPPORTED_TYPE_CONSTRUCTOR");
    });
  });

  describe("forms Prisma 8 removed", () => {
    it.each([
      ["updatedAt temporal.updatedAt()", "Write DateTime @onCreate(now()) @onUpdate(now())."],
      ["updatedAt temporal.updatedAt()?", "Write DateTime? @onCreate(now()) @onUpdate(now())."],
      ["updatedAt temporal.updatedAt(3)", "Write DateTime @onCreate(now()) @onUpdate(now())."],
    ])("refuses the field preset in %s, naming the rewrite", (field, rewrite) => {
      const result = interpret(`model Post {\n id String @id\n ${field}\n}`);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics).toEqual([
        expect.objectContaining({
          code: "PSL_UNRESOLVED_REFERENCE",
          message: `temporal.updatedAt() was a field preset, and Prisma 8 removed field presets. ${rewrite}`,
        }),
      ]);
    });

    it("refuses @updatedAt, naming @onCreate(now()) @onUpdate(now())", () => {
      const result = interpret("model Post {\n id String @id\n updatedAt DateTime @updatedAt\n}");
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics).toEqual([
        expect.objectContaining({
          code: "PSL_UNSUPPORTED_FIELD_ATTRIBUTE",
          message:
            'Field "Post.updatedAt" uses unsupported attribute "@updatedAt". Use @onCreate(now()) @onUpdate(now()).',
        }),
      ]);
    });

    it("leaves the hint out when the field already writes @onUpdate(...)", () => {
      const result = interpret(
        "model Post {\n id String @id\n updatedAt DateTime @updatedAt @onCreate(now()) @onUpdate(now())\n}"
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics.map(({ message }) => message)).toEqual([
        'Field "Post.updatedAt" uses unsupported attribute "@updatedAt".',
      ]);
    });

    it.each(["uuid()", "uuid(7)", "cuid(2)", "ulid()", "nanoid(10)", "ksuid()"])(
      "refuses @default(%s), naming @onCreate(...)",
      (call) => {
        const result = interpret(`model Post {\n id String @id @default(${call})\n}`);
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.failure.diagnostics).toEqual([
          expect.objectContaining({
            code: "PSL_GENERATOR_IN_DEFAULT",
            message: `Field "Post.id": ${call} is a value the client generates, and @default sets a database default only. Write @onCreate(${call}) instead.`,
          }),
        ]);
      }
    );

    it("rewrites Prisma 6's @default(cuid()) as @onCreate(cuid(2)), the version Prisma 8 requires", () => {
      const result = interpret("model Post {\n id String @id @default(cuid())\n}");
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics[0]!.message).toBe(
        'Field "Post.id": cuid() is a value the client generates, and @default sets a database default only. Write @onCreate(cuid(2)) instead.'
      );
    });

    it("refuses @updatedAt on a relation field", () => {
      const result = interpret(`
        model User {
          id    String @id
          posts Post[]
        }
        model Post {
          id       String @id
          authorId String
          author   User   @relation(fields: [authorId], references: [id]) @updatedAt
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics).toContainEqual(
        expect.objectContaining({
          code: "PSL_UNSUPPORTED_FIELD_ATTRIBUTE",
          message: 'Field "Post.author" uses unsupported attribute "@updatedAt".',
        })
      );
    });

    it("still reports an unknown @default function", () => {
      const result = interpret('model Post {\n id String @id @default(dbgenerated("gen_random_uuid()"))\n}');
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics[0]).toMatchObject({
        code: "IDB_UNKNOWN_DEFAULT_FUNCTION",
        message: expect.stringContaining("Supported: now(), autoincrement()."),
      });
    });
  });

  describe("@onUpdate(...) on a key field", () => {
    it.each(["id DateTime @id @onCreate(now()) @onUpdate(now())", "id String @id @onUpdate(uuid(7))"])(
      "errors on %s, because a primary key never changes",
      (field) => {
        const result = interpret(`model Post {\n ${field}\n}`);
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.failure.diagnostics[0]!.code).toBe("IDB_ON_UPDATE_ON_KEY_FIELD");
      }
    );

    it("allows @onCreate(...) on a key field", () => {
      expect(interpret("model Post {\n id String @id @onCreate(uuid(7))\n}").ok).toBe(true);
    });
  });

  describe("@default(literal)", () => {
    it.each(["1e5", "1e999", "9e999", "-1.2E-3", "1e+3"])(
      "rejects an incomplete numeric default recovered from %s",
      (value) => {
        const result = interpret(`model Item {\n id String @id\n score Float @default(${value})\n}`);
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.failure.diagnostics).toContainEqual(
            expect.objectContaining({ code: "PSL_INVALID_ATTRIBUTE_SYNTAX" })
          );
        }
      }
    );

    it("resolves boolean/number/string literals", () => {
      const result = interpret(`
        model Post {
          id        String  @id
          published Boolean @default(false)
          views     Int     @default(0)
          title     String  @default("untitled")
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.execution?.mutations.defaults).toEqual(
        expect.arrayContaining([
          {
            ref: { namespace: NS, entry: "post", field: "published" },
            onCreate: { kind: "generator", id: "literal", params: { value: false } },
          },
          {
            ref: { namespace: NS, entry: "post", field: "views" },
            onCreate: { kind: "generator", id: "literal", params: { value: 0 } },
          },
          {
            ref: { namespace: NS, entry: "post", field: "title" },
            onCreate: { kind: "generator", id: "literal", params: { value: "untitled" } },
          },
        ])
      );
    });

    it("allows a literal default on an optional field", () => {
      const result = interpret(`
        model Post {
          id       String   @id
          archived Boolean? @default(false)
        }
      `);
      expect(result.ok).toBe(true);
    });

    it("errors on a string default for an Int field", () => {
      const result = interpret(`
        model Post {
          id    String @id
          views Int    @default("not a number")
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics[0]!.code).toBe("IDB_INVALID_DEFAULT_VALUE");
    });

    it("errors on a numeric default for a Boolean field", () => {
      const result = interpret(`
        model Post {
          id        String  @id
          published Boolean @default(1)
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics[0]!.code).toBe("IDB_INVALID_DEFAULT_VALUE");
    });
  });

  describe("@default(literal) — setDefault fieldDefaults", () => {
    it("populates IdbModelStorage.fieldDefaults for a literal default", () => {
      const result = interpret(`
        model Post {
          id        String  @id
          published Boolean @default(false)
          views     Int     @default(0)
          title     String  @default("untitled")
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const postModel = result.value.domain.namespaces[NS]!.models["Post"] as unknown as TestContractModel;
      expect(postModel.storage.fieldDefaults).toEqual({ published: false, views: 0, title: "untitled" });
    });

    it("does not populate fieldDefaults for generated values (uuid/cuid/now/autoincrement)", () => {
      const result = interpret(`
        model Post {
          id        Int      @id @default(autoincrement())
          slug      String   @onCreate(uuid())
          extId     String   @onCreate(cuid(2))
          createdAt DateTime @default(now())
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const postModel = result.value.domain.namespaces[NS]!.models["Post"] as unknown as TestContractModel;
      expect(postModel.storage.fieldDefaults).toBeUndefined();
    });
  });

  describe("@default(now())", () => {
    it("errors on a field that is not DateTime even when @onCreate(...) supplies the value", () => {
      const result = interpret("model Post {\n id String @id\n token String @default(now()) @onCreate(uuid(7))\n}");
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics[0]).toMatchObject({
        code: "IDB_INVALID_DEFAULT_VALUE",
        message: 'Field "Post.token" uses now(), which requires a DateTime field.',
      });
    });

    it.each(["String", "Int", "DateTime[]"])("errors on a %s field", (type) => {
      const result = interpret(`model Post {\n id String @id\n at ${type} @default(now())\n}`);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics[0]).toMatchObject({
        code: "IDB_INVALID_DEFAULT_VALUE",
        message: 'Field "Post.at" uses now(), which requires a DateTime field.',
      });
    });

    it("resolves to timestampNow, onCreate only (no onUpdate)", () => {
      const result = interpret(`
        model Post {
          id        String   @id
          createdAt DateTime @default(now())
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.execution?.mutations.defaults).toEqual([
        {
          ref: { namespace: NS, entry: "post", field: "createdAt" },
          onCreate: { kind: "generator", id: "timestampNow" },
        },
      ]);
    });

    it("allows an optional field", () => {
      const result = interpret(`
        model Post {
          id        String    @id
          createdAt DateTime? @default(now())
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.execution?.mutations.defaults).toEqual([
        {
          ref: { namespace: NS, entry: "post", field: "createdAt" },
          onCreate: { kind: "generator", id: "timestampNow" },
        },
      ]);
    });
  });

  describe("@default(autoincrement())", () => {
    it("sets IdbStoreDefinition.autoIncrement and adds no execution default", () => {
      const result = interpret(`
        model Post {
          id Int @id @default(autoincrement())
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.storage.stores["post"]).toMatchObject({ autoIncrement: true });
      expect(result.value.execution).toBeUndefined();
    });

    it("errors when used on a non-@id field", () => {
      const result = interpret(`
        model Post {
          id    String @id
          order Int    @default(autoincrement())
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics[0]!.code).toBe("IDB_AUTOINCREMENT_NOT_ON_KEY_FIELD");
    });

    it("errors when the @id field is not Int", () => {
      const result = interpret(`
        model Post {
          id String @id @default(autoincrement())
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics[0]!.code).toBe("IDB_AUTOINCREMENT_NOT_INT");
    });
  });

  describe("@default(...) error cases", () => {
    it("errors on an unknown default function", () => {
      const result = interpret(`
        model Post {
          id String @id @default(dbgenerated("gen_random_uuid()"))
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics[0]!.code).toBe("IDB_UNKNOWN_DEFAULT_FUNCTION");
    });
  });

  describe("@onCreate(...) and @onUpdate(...)", () => {
    it.each([
      ["uuid()", { kind: "generator", id: "uuidv4" }],
      ["uuid(4)", { kind: "generator", id: "uuidv4" }],
      ["uuid(7)", { kind: "generator", id: "uuidv7" }],
      ["cuid(2)", { kind: "generator", id: "cuid2" }],
      ["ulid()", { kind: "generator", id: "ulid" }],
      ["nanoid()", { kind: "generator", id: "nanoid" }],
      ["nanoid(10)", { kind: "generator", id: "nanoid", params: { size: 10 } }],
      ["ksuid()", { kind: "generator", id: "ksuid" }],
    ])("resolves @onCreate(%s) on a String field", (call, onCreate) => {
      const result = interpret(`
        model Post {
          id String @id @onCreate(${call})
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.execution?.mutations.defaults).toEqual([
        { ref: { namespace: NS, entry: "post", field: "id" }, onCreate },
      ]);
    });

    it("resolves @onCreate(now()) @onUpdate(now()) on a DateTime field", () => {
      const result = interpret(`
        model Post {
          id        String   @id
          updatedAt DateTime @onCreate(now()) @onUpdate(now())
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.execution?.mutations.defaults).toEqual([
        {
          ref: { namespace: NS, entry: "post", field: "updatedAt" },
          onCreate: { kind: "generator", id: "timestampNow" },
          onUpdate: { kind: "generator", id: "timestampNow" },
        },
      ]);
    });

    it("lets @onCreate(...) supply the create value when @default(...) is also written", () => {
      const result = interpret(`
        model Post {
          id        String   @id
          updatedAt DateTime @default(now()) @onCreate(now()) @onUpdate(now())
          slug      String   @default("draft") @onCreate(nanoid())
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.execution?.mutations.defaults).toEqual([
        {
          ref: { namespace: NS, entry: "post", field: "updatedAt" },
          onCreate: { kind: "generator", id: "timestampNow" },
          onUpdate: { kind: "generator", id: "timestampNow" },
        },
        { ref: { namespace: NS, entry: "post", field: "slug" }, onCreate: { kind: "generator", id: "nanoid" } },
      ]);
    });

    it("allows a generator on an optional field", () => {
      const result = interpret(`
        model Post {
          id   String  @id
          code String? @onCreate(ulid())
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.execution?.mutations.defaults).toEqual([
        { ref: { namespace: NS, entry: "post", field: "code" }, onCreate: { kind: "generator", id: "ulid" } },
      ]);
    });

    it("keeps a @default(...) create value next to @onUpdate(...)", () => {
      const result = interpret(`
        model Post {
          id        String   @id
          touchedAt DateTime @default(date\`2024-01-01T00:00:00Z\`) @onUpdate(now())
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.execution?.mutations.defaults).toEqual([
        {
          ref: { namespace: NS, entry: "post", field: "touchedAt" },
          onCreate: {
            kind: "generator",
            id: "literal",
            params: { value: "2024-01-01T00:00:00.000Z", codecId: "idb/date@1" },
          },
          onUpdate: { kind: "generator", id: "timestampNow" },
        },
      ]);
    });

    it.each([
      ["id String @id @onCreate(uuid(5))", "PSL_INVALID_GENERATOR_ARGUMENT", "uuid: version must be 4 or 7, got 5"],
      ["id String @id @onCreate(cuid())", "PSL_INVALID_ATTRIBUTE_SYNTAX", 'missing required argument "version"'],
      [
        "id String @id @onCreate(nanoid(1))",
        "PSL_INVALID_GENERATOR_ARGUMENT",
        "nanoid: size must be between 2 and 255",
      ],
      [
        "id String @id @onCreate(now())",
        "PSL_GENERATOR_NOT_APPLICABLE",
        'now() does not apply to codec "idb/string@1"',
      ],
      [
        "id String @id\n n Int @onCreate(uuid())",
        "PSL_GENERATOR_NOT_APPLICABLE",
        'uuid() does not apply to codec "idb/int32@1"',
      ],
      [
        "id String @id\n tags String[] @onCreate(uuid())",
        "PSL_LIST_EXECUTION_DEFAULT_UNSUPPORTED",
        'Field "Post.tags" is a list and cannot use @onCreate(uuid()). Lists have no per-element generated values; remove @onCreate(...).',
      ],
      [
        "id String @id @onCreate(dbgenerated())",
        "PSL_UNKNOWN_GENERATOR_FUNCTION",
        'unknown generator function "dbgenerated"',
      ],
      [
        "id String @id @onCreate(uuid()) @onCreate(cuid(2))",
        "PSL_DUPLICATE_ATTRIBUTE",
        "`@onCreate` declared more than once",
      ],
    ])("rejects %s", (fields, code, message) => {
      const result = interpret(`model Post {\n ${fields}\n}`);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics[0]).toMatchObject({
        code,
        message: expect.stringContaining(message),
        sourceId: "test.prisma",
        span: expect.any(Object),
      });
    });
  });
});

/** Compare shared diagnostics through the two public authoring surfaces. */
async function sharedDiagnostics(
  schema: string,
  models: Record<string, import("../src/exports/contract-ts").ModelDef<string>>,
  enums: import("../src/exports/contract-ts").EnumDefs = {}
) {
  const { defineContract, IdbContractError } = await import("../src/exports/contract-ts");
  const { default: family } = await import("../src/exports/pack");
  const { default: target } = await import("@prisma-idb/target-idb/pack");
  const psl = interpret(schema);
  expect(psl.ok).toBe(false);
  if (psl.ok) throw new Error("expected invalid PSL contract");
  try {
    defineContract({ family, target, models, enums });
    expect.fail("expected invalid TS contract");
  } catch (error) {
    expect(error).toBeInstanceOf(IdbContractError);
    if (!(error instanceof IdbContractError)) throw error;
    expect(psl.failure.diagnostics.map(({ code, message }) => ({ code, message }))).toEqual(
      error.diagnostics.map(({ code, message }) => ({ code, message }))
    );
  }
  return psl.failure.diagnostics;
}

describe("attributes IDB doesn't read", () => {
  const codes = (schema: string, projection?: ContractProjection) => {
    const result = interpret(schema, projection);
    return result.ok ? [] : result.failure.diagnostics.map((d) => [d.code, d.message]);
  };

  // Each case is refused in both projections: excluding a field or model must not hide it.
  describe.each(["full", "client"] as const)("in the %s projection", (projection) => {
    it.each([
      [
        "an unknown attribute",
        "name String @madeUp",
        ["PSL_UNSUPPORTED_FIELD_ATTRIBUTE", 'Field "Item.name" uses unsupported attribute "@madeUp".'],
      ],
      [
        "an unknown attribute on an excluded field",
        "name String @idb.exclude @madeUp",
        ["PSL_UNSUPPORTED_FIELD_ATTRIBUTE", 'Field "Item.name" uses unsupported attribute "@madeUp".'],
      ],
      [
        "a second @default",
        'name String @default("a") @default("b")',
        ["PSL_DUPLICATE_ATTRIBUTE", '`@default` declared more than once on field "Item.name".'],
      ],
      [
        "a second @default on an excluded field",
        'name String @idb.exclude @default("a") @default("b")',
        ["PSL_DUPLICATE_ATTRIBUTE", '`@default` declared more than once on field "Item.name".'],
      ],
      [
        "a second @unique",
        "name String @unique @unique",
        ["PSL_DUPLICATE_ATTRIBUTE", '`@unique` declared more than once on field "Item.name".'],
      ],
      [
        "a second @idb.exclude",
        "name String @idb.exclude @idb.exclude",
        ["PSL_DUPLICATE_ATTRIBUTE", '`@idb.exclude` declared more than once on field "Item.name".'],
      ],
      [
        "an unknown model attribute",
        "@@whatever",
        ["PSL_UNSUPPORTED_MODEL_ATTRIBUTE", 'Model "Item" uses unsupported attribute "@@whatever".'],
      ],
      [
        "an unknown attribute on an excluded model",
        "@@idb.exclude\n  @@fulltext([id])",
        ["PSL_UNSUPPORTED_MODEL_ATTRIBUTE", 'Model "Item" uses unsupported attribute "@@fulltext".'],
      ],
      [
        "an unknown field attribute in an excluded model",
        "name String @madeUp\n  @@idb.exclude",
        ["PSL_UNSUPPORTED_FIELD_ATTRIBUTE", 'Field "Item.name" uses unsupported attribute "@madeUp".'],
      ],
      [
        "a second @@map",
        '@@map("a")\n  @@map("b")',
        ["PSL_DUPLICATE_ATTRIBUTE", '`@@map` declared more than once on model "Item".'],
      ],
      [
        "a second @@idb.exclude",
        "@@idb.exclude\n  @@idb.exclude",
        ["PSL_DUPLICATE_ATTRIBUTE", '`@@idb.exclude` declared more than once on model "Item".'],
      ],
    ])("refuses %s instead of dropping it", (_, declaration, diagnostic) => {
      expect(codes(`model Item {\n  id String @id\n  ${declaration}\n}`, projection)).toEqual([diagnostic]);
    });

    it.each([
      [
        "@relation on an excluded scalar",
        "name String @idb.exclude @relation(fields: [name], references: [id])",
        [
          "IDB_INVALID_RELATION",
          'Field "Item.name" has type "String", which is not a model, so it can\'t declare @relation.',
        ],
      ],
      [
        "@relation on a scalar in an excluded model",
        "name String @relation(fields: [name], references: [id])\n  @@idb.exclude",
        [
          "IDB_INVALID_RELATION",
          'Field "Item.name" has type "String", which is not a model, so it can\'t declare @relation.',
        ],
      ],
      [
        "@updatedAt on an excluded field",
        "stamp DateTime @idb.exclude @updatedAt",
        [
          "PSL_UNSUPPORTED_FIELD_ATTRIBUTE",
          'Field "Item.stamp" uses unsupported attribute "@updatedAt". Use @onCreate(now()) @onUpdate(now()).',
        ],
      ],
      [
        "@updatedAt in an excluded model",
        "stamp DateTime @updatedAt\n  @@idb.exclude",
        [
          "PSL_UNSUPPORTED_FIELD_ATTRIBUTE",
          'Field "Item.stamp" uses unsupported attribute "@updatedAt". Use @onCreate(now()) @onUpdate(now()).',
        ],
      ],
      [
        "a second @onCreate on an excluded field",
        "stamp DateTime @idb.exclude @onCreate(now()) @onCreate(now())",
        ["PSL_DUPLICATE_ATTRIBUTE", '`@onCreate` declared more than once on field "Item.stamp".'],
      ],
      [
        "a second @onUpdate in an excluded model",
        "stamp DateTime @onUpdate(now()) @onUpdate(now())\n  @@idb.exclude",
        ["PSL_DUPLICATE_ATTRIBUTE", '`@onUpdate` declared more than once on field "Item.stamp".'],
      ],
    ])("refuses %s instead of dropping it", (_, declaration, diagnostic) => {
      expect(codes(`model Item {\n  id String @id\n  ${declaration}\n}`, projection)).toEqual([diagnostic]);
    });

    it.each(["stamp DateTime @id @updatedAt", "id String\n stamp DateTime @updatedAt\n @@id([id, stamp])"])(
      "refuses @updatedAt on a primary-key field without suggesting an onUpdate generator",
      (declaration) => {
        expect(codes(`model Item {\n ${declaration}\n}`, projection)).toContainEqual([
          "PSL_UNSUPPORTED_FIELD_ATTRIBUTE",
          'Field "Item.stamp" uses unsupported attribute "@updatedAt".',
        ]);
      }
    );

    it.each(["score Int @idb.exclude @default(1) @default(2", "@@madeUp\n score Int @default(2"])(
      "reports malformed default syntax even when another attribute is refused",
      (declaration) => {
        const result = codes(`model Item {\n id String @id\n ${declaration}\n}`, projection);
        expect(result.filter(([, message]) => message === "The @default argument list is incomplete.")).toEqual([
          ["PSL_INVALID_ATTRIBUTE_SYNTAX", "The @default argument list is incomplete."],
        ]);
      }
    );

    it("validates the field exclusion marker even when binding the model fails", () => {
      const result = codes(
        "model Item {\n id String @id\n label String @idb.exclude(1)\n @@idb.exclude\n @@whatever\n}",
        projection
      );
      expect(result).toContainEqual(["PSL_INVALID_ATTRIBUTE_SYNTAX", expect.stringContaining("idb.exclude")]);
    });

    it("counts a repeated @onCreate even when the first one fails to bind", () => {
      expect(
        codes("model Item {\n  id String @id\n  s String @onCreate(bogus()) @onCreate(uuid())\n}", projection)
      ).toEqual(
        expect.arrayContaining([["PSL_DUPLICATE_ATTRIBUTE", '`@onCreate` declared more than once on field "Item.s".']])
      );
    });

    it.each(["@unique", "@id", '@default("x")', "@onCreate(uuid())", "@onUpdate(now())"])(
      "refuses %s on a relation field",
      (attribute) => {
        const name = attribute.replace(/\(.*$/, "");
        expect(
          codes(
            `model User {\n  id String @id\n  posts Post[]\n}\nmodel Post {\n  id String @id\n  authorId String\n  author User @relation(fields: [authorId], references: [id]) ${attribute}\n}`,
            projection
          )
        ).toEqual(
          // The backrelation then has no owning side, which is reported too.
          expect.arrayContaining([
            [
              "PSL_UNSUPPORTED_FIELD_ATTRIBUTE",
              `Field "Post.author" is a relation field and stores no value, so it can't take "${name}". Put it on the foreign-key field instead.`,
            ],
          ])
        );
      }
    );

    it("refuses a second @@id instead of dropping it", () => {
      expect(codes("model Item {\n  id String\n  @@id([id])\n  @@id([id])\n}", projection)).toEqual([
        ["PSL_DUPLICATE_ATTRIBUTE", '`@@id` declared more than once on model "Item".'],
      ]);
    });

    it("accepts @map and ignores legacy @db.* and @@schema attributes", () => {
      expect(
        codes(
          `model Item {\n  id String @id @db.Uuid\n  name String @map("item_name") @db.VarChar(20)\n  @@schema("public")\n}`,
          projection
        )
      ).toEqual([]);
    });

    it("reports a refused field attribute even when binding the model fails", () => {
      expect(codes("model Item {\n id String @id\n name String @madeUp\n @@madeUp\n}", projection)).toEqual([
        ["PSL_UNSUPPORTED_MODEL_ATTRIBUTE", 'Model "Item" uses unsupported attribute "@@madeUp".'],
        ["PSL_UNSUPPORTED_FIELD_ATTRIBUTE", 'Field "Item.name" uses unsupported attribute "@madeUp".'],
      ]);
    });

    it("refuses a malformed field exclusion inside an excluded model", () => {
      const result = codes("model Item {\n id String @id\n name String @idb.exclude(1)\n @@idb.exclude\n}", projection);
      expect(result).toEqual([["PSL_INVALID_ATTRIBUTE_SYNTAX", expect.stringContaining("idb.exclude")]]);
    });

    it.each(["onCreate", "onUpdate"] as const)("refuses @%s on a relation in an excluded model", (phase) => {
      const result = codes(
        `model Parent {\n id String @id\n}\nmodel Child {\n id String @id\n parentId String\n parent Parent @relation(fields: [parentId], references: [id]) @${phase}(uuid())\n @@idb.exclude\n}`,
        projection
      );
      expect(result).toEqual([["PSL_UNSUPPORTED_FIELD_ATTRIBUTE", expect.stringContaining(`can't take "@${phase}"`)]]);
    });
  });

  it("refuses @relation on a field whose type isn't a model", () => {
    expect(
      codes("model Item {\n  id String @id\n  name String @relation(fields: [name], references: [id])\n}")
    ).toEqual([
      [
        "IDB_INVALID_RELATION",
        'Field "Item.name" has type "String", which is not a model, so it can\'t declare @relation.',
      ],
    ]);
  });
});

describe("relations reference unique fields", () => {
  const codes = (schema: string) => {
    const result = interpret(schema);
    return result.ok ? [] : result.failure.diagnostics.map((d) => [d.code, d.message]);
  };
  const post = (references: string, user: string) =>
    `model User {\n  id String @id\n${user}\n  posts Post[]\n}\nmodel Post {\n  id String @id\n  authorKey String\n  author User @relation(fields: [authorKey], references: [${references}])\n}`;

  it("refuses a relation whose references are not unique, once for the pair", () => {
    expect(codes(post("email", "  email String"))).toEqual([
      [
        "IDB_NON_UNIQUE_RELATION_REFERENCE",
        'Relation "Post.author" references fields (email) of "User" that are not unique. Reference the primary key of "User", or add a unique index on exactly those fields (@unique or @@unique([...]) in PSL, or unique: true on a TypeScript index).',
      ],
    ]);
  });

  it("reports IDB_INVALID_RELATION instead of IDB_NON_UNIQUE_RELATION_REFERENCE for an undeclared referenced field", () => {
    expect(codes(post("doesNotExist", "  email String"))).toEqual([
      [
        "IDB_INVALID_RELATION",
        'Relation "Post.author" references field "doesNotExist", which is not declared on "User".',
      ],
    ]);
  });

  it.each([
    ["the primary key", "id", ""],
    ["a @unique field", "email", "  email String @unique"],
  ])("accepts a relation that references %s", (_, references, user) => {
    expect(codes(post(references, user))).toEqual([]);
  });

  it("accepts references in a different order than their @@unique", () => {
    const schema =
      "model User {\n  id String @id\n  tenant String\n  email String\n  posts Post[]\n  @@unique([tenant, email])\n}\n" +
      "model Post {\n  id String @id\n  authorEmail String\n  authorTenant String\n  author User @relation(fields: [authorEmail, authorTenant], references: [email, tenant])\n}";
    expect(codes(schema)).toEqual([]);
  });

  it("refuses references covered only by a wider @@unique", () => {
    const schema =
      "model User {\n  id String @id\n  tenant String\n  email String\n  @@unique([tenant, email])\n}\n" +
      "model Post {\n  id String @id\n  authorEmail String\n  author User @relation(fields: [authorEmail], references: [email])\n}";
    expect(codes(schema).map(([code]) => code)).toEqual(["IDB_NON_UNIQUE_RELATION_REFERENCE"]);
  });
});

describe("@ignore and @@ignore", () => {
  const codes = (schema: string, projection?: ContractProjection) => {
    const result = interpret(schema, projection);
    return result.ok ? [] : result.failure.diagnostics.map((d) => [d.code, d.message]);
  };
  const user = "model User {\n  id String @id\n}\n";

  describe.each(["full", "client"] as const)("in the %s projection", (projection) => {
    it.each([
      [
        "a field-level unique index on an ignored field",
        "model Item {\n  id String @id\n  code String @unique @ignore\n}",
        [
          "IDB_IGNORED_FIELD_REFERENCED",
          'Field "Item.code" is marked @ignore, but @unique requires the field in the contract. Remove @ignore or remove @unique.',
        ],
      ],
      [
        "an @ignore key field",
        "model Item {\n  id String @id @ignore\n  name String\n}",
        [
          "IDB_IGNORED_FIELD_REFERENCED",
          'Field "Item.id" is marked @ignore, but the primary key of model "Item" uses it, and a model needs its key. Remove @ignore from the field.',
        ],
      ],
      [
        "an @ignore field in a compound key",
        "model Item {\n  a String\n  b String @ignore\n  @@id([a, b])\n}",
        [
          "IDB_IGNORED_FIELD_REFERENCED",
          'Field "Item.b" is marked @ignore, but the primary key of model "Item" uses it, and a model needs its key. Remove @ignore from the field.',
        ],
      ],
      [
        "an @ignore field in a unique index",
        "model Item {\n  id String @id\n  code String @ignore\n  @@unique([code])\n}",
        [
          "IDB_IGNORED_FIELD_REFERENCED",
          'Field "Item.code" is marked @ignore, but an index of model "Item" uses it, and the field is not in the contract. Remove @ignore from the field, or remove the field from the index.',
        ],
      ],
      [
        "an @ignore field in an index",
        "model Item {\n  id String @id\n  name String @ignore\n  @@index([name])\n}",
        [
          "IDB_IGNORED_FIELD_REFERENCED",
          'Field "Item.name" is marked @ignore, but an index of model "Item" uses it, and the field is not in the contract. Remove @ignore from the field, or remove the field from the index.',
        ],
      ],
      [
        "a relation that joins on an @ignore foreign key",
        `${user}model Post {\n  id String @id\n  authorId String @ignore\n  author User @relation(fields: [authorId], references: [id])\n}`,
        [
          "IDB_IGNORED_FIELD_REFERENCED",
          'Field "Post.authorId" is marked @ignore, but relation field "Post.author" joins on it. The relation enforces its foreign key even when it is @ignore, so remove @ignore from the field.',
        ],
      ],
      [
        "a relation that references an @ignore field",
        "model User {\n  id String @id\n  code String @ignore\n}\nmodel Post {\n  id String @id\n  authorCode String\n  author User @relation(fields: [authorCode], references: [code])\n}",
        [
          "IDB_IGNORED_FIELD_REFERENCED",
          'Field "User.code" is marked @ignore, but relation field "Post.author" references it. The relation enforces its foreign key even when it is @ignore, so remove @ignore from the field.',
        ],
      ],
      [
        "a second @ignore",
        "model Item {\n  id String @id\n  s String @ignore @ignore\n}",
        ["PSL_DUPLICATE_ATTRIBUTE", '`@ignore` declared more than once on field "Item.s".'],
      ],
      [
        "a second @@ignore",
        "model Item {\n  id String @id\n  @@ignore\n  @@ignore\n}",
        ["PSL_DUPLICATE_ATTRIBUTE", '`@@ignore` declared more than once on model "Item".'],
      ],
      [
        "an unknown attribute on an @ignore field",
        "model Item {\n  id String @id\n  s String @ignore @madeUp\n}",
        ["PSL_UNSUPPORTED_FIELD_ATTRIBUTE", 'Field "Item.s" uses unsupported attribute "@madeUp".'],
      ],
      [
        "a second @default on an @ignore field",
        'model Item {\n  id String @id\n  s String @ignore @default("a") @default("b")\n}',
        ["PSL_DUPLICATE_ATTRIBUTE", '`@default` declared more than once on field "Item.s".'],
      ],
      [
        "an unknown attribute on an @@ignore model",
        "model Item {\n  id String @id\n  @@ignore\n  @@fulltext([id])\n}",
        ["PSL_UNSUPPORTED_MODEL_ATTRIBUTE", 'Model "Item" uses unsupported attribute "@@fulltext".'],
      ],
      [
        "an unknown field attribute in an @@ignore model",
        "model Item {\n  id String @id\n  name String @madeUp\n  @@ignore\n}",
        ["PSL_UNSUPPORTED_FIELD_ATTRIBUTE", 'Field "Item.name" uses unsupported attribute "@madeUp".'],
      ],
    ])("refuses %s", (_, schema, diagnostic) => {
      expect(codes(schema, projection)).toEqual([diagnostic]);
    });

    it("refuses @ignore with arguments", () => {
      expect(codes("model Item {\n  id String @id\n  s String @ignore(1)\n}", projection)).toEqual([
        ["PSL_INVALID_ATTRIBUTE_SYNTAX", 'Attribute "ignore" received too many positional arguments'],
      ]);
    });

    const modelsOf = (schema: string) => {
      const result = interpret(schema, projection);
      if (!result.ok) throw new Error(JSON.stringify(result.failure.diagnostics));
      return {
        contract: result.value,
        models: result.value.domain.namespaces[NS]!.models as unknown as Record<string, TestContractModel>,
      };
    };
    /** The relations the client hides: those named in `storage.ignoredRelations`. */
    const hidden = (model: TestContractModel) => [...(model.storage.ignoredRelations ?? [])].sort();

    it.each(["backrelation", "owner"] as const)(
      "hides one named %s and keeps every relation for enforcement",
      (ignoredSide) => {
        const { models } = modelsOf(`
        model User {
          id String @id
          written Post[] @relation("Written") ${ignoredSide === "backrelation" ? "@ignore" : ""}
          edited Post[] @relation("Edited")
        }
        model Post {
          id String @id
          writerId String
          editorId String
          writer User @relation("Written", fields: [writerId], references: [id]) ${ignoredSide === "owner" ? "@ignore" : ""}
          editor User @relation("Edited", fields: [editorId], references: [id])
        }
      `);
        expect(Object.keys(models["User"]!.relations).sort()).toEqual(["edited", "written"]);
        expect(models["User"]!.relations["written"]).toMatchObject({ on: { targetFields: ["writerId"] } });
        expect(models["User"]!.relations["edited"]).toMatchObject({ on: { targetFields: ["editorId"] } });
        expect(Object.keys(models["Post"]!.relations).sort()).toEqual(["editor", "writer"]);
        expect(hidden(models["User"]!)).toEqual(["written"]);
        expect(hidden(models["Post"]!)).toEqual(ignoredSide === "owner" ? ["writer"] : []);
      }
    );

    it.each(["backrelation", "owner"] as const)("hides one side of a named self-relation (%s)", (ignoredSide) => {
      const { models } = modelsOf(`
        model User {
          id String @id
          managerId String?
          mentorId String?
          manager User? @relation("Management", fields: [managerId], references: [id]) ${ignoredSide === "owner" ? "@ignore" : ""}
          reports User[] @relation("Management") ${ignoredSide === "backrelation" ? "@ignore" : ""}
          mentor User? @relation("Mentoring", fields: [mentorId], references: [id])
          mentees User[] @relation("Mentoring")
        }
      `);
      expect(Object.keys(models["User"]!.relations).sort()).toEqual(["manager", "mentees", "mentor", "reports"]);
      expect(models["User"]!.relations["reports"]).toMatchObject({ on: { targetFields: ["managerId"] } });
      expect(models["User"]!.relations["mentees"]).toMatchObject({ on: { targetFields: ["mentorId"] } });
      expect(hidden(models["User"]!)).toEqual(ignoredSide === "owner" ? ["manager", "reports"] : ["reports"]);
    });

    it("keeps a one-to-one owning relation visible when only its singular backrelation is @ignore", () => {
      const { models } = modelsOf(
        "model User {\n  id String @id\n  profile Profile? @ignore\n}\nmodel Profile {\n  id String @id\n  userId String @unique\n  user User @relation(fields: [userId], references: [id])\n}"
      );
      expect(Object.keys(models["User"]!.relations)).toEqual(["profile"]);
      expect(models["User"]!.relations["profile"]).toMatchObject({
        cardinality: "1:N",
        on: { localFields: ["id"], targetFields: ["userId"] },
      });
      expect(hidden(models["User"]!)).toEqual(["profile"]);
      expect(Object.keys(models["Profile"]!.relations)).toEqual(["user"]);
      expect(hidden(models["Profile"]!)).toEqual([]);
    });

    it("hides an @ignore one-to-one owner and its singular backrelation", () => {
      const { models } = modelsOf(
        "model User {\n  id String @id\n  profile Profile?\n}\nmodel Profile {\n  id String @id\n  userId String @unique\n  user User @relation(fields: [userId], references: [id]) @ignore\n}"
      );
      expect(Object.keys(models["User"]!.relations)).toEqual(["profile"]);
      expect(hidden(models["User"]!)).toEqual(["profile"]);
      expect(Object.keys(models["Profile"]!.relations)).toEqual(["user"]);
      expect(hidden(models["Profile"]!)).toEqual(["user"]);
    });

    it("hides an unnamed backrelation of a named @ignore owner, which it resolves to", () => {
      const { models } = modelsOf(
        'model User {\n  id String @id\n  posts Post[]\n}\nmodel Post {\n  id String @id\n  authorId String\n  author User @relation("Authored", fields: [authorId], references: [id]) @ignore\n}'
      );
      expect(models["User"]!.relations["posts"]).toMatchObject({ on: { targetFields: ["authorId"] } });
      expect(hidden(models["User"]!)).toEqual(["posts"]);
      expect(hidden(models["Post"]!)).toEqual(["author"]);
    });

    it("hides an unnamed singular backrelation of a named @ignore owner", () => {
      const { models } = modelsOf(
        'model User {\n  id String @id\n  profile Profile?\n}\nmodel Profile {\n  id String @id\n  userId String @unique\n  user User @relation("Owns", fields: [userId], references: [id]) @ignore\n}'
      );
      expect(Object.keys(models["User"]!.relations)).toEqual(["profile"]);
      expect(hidden(models["User"]!)).toEqual(["profile"]);
      expect(hidden(models["Profile"]!)).toEqual(["user"]);
    });

    it("hides a named singular backrelation by pairing it with its named owner", () => {
      const { models } = modelsOf(
        'model User {\n  id String @id\n  profile Profile? @relation("Owns") @ignore\n  edited Profile[] @relation("Edits") @ignore\n}\nmodel Profile {\n  id String @id\n  userId String @unique\n  editorId String\n  user User @relation("Owns", fields: [userId], references: [id])\n  editor User @relation("Edits", fields: [editorId], references: [id]) @ignore\n}'
      );
      // The "Edits" owner is the last relation to User, so only pairing by name finds "Owns".
      expect(Object.keys(models["User"]!.relations)).toEqual(["profile", "edited"]);
      expect(models["User"]!.relations["profile"]).toMatchObject({ on: { targetFields: ["userId"] } });
      expect(hidden(models["User"]!)).toEqual(["edited", "profile"]);
    });

    it("pairs a visible list with the visible one of two owners that share a pair key", () => {
      const { models } = modelsOf(
        "model User {\n  id String @id\n  posts Post[]\n}\nmodel Post {\n  id String @id\n  editorId String\n  authorId String\n  editor User @relation(fields: [editorId], references: [id])\n  author User @relation(fields: [authorId], references: [id]) @ignore\n}"
      );
      expect(models["User"]!.relations["posts"]).toMatchObject({ on: { targetFields: ["editorId"] } });
      expect(hidden(models["User"]!)).toEqual([]);
    });

    it("pairs an unnamed visible list with a visible named owner when the unnamed owner is @ignore", () => {
      const { models } = modelsOf(
        'model User {\n  id String @id\n  posts Post[]\n}\nmodel Post {\n  id String @id\n  aId String\n  bId String\n  a User @relation(fields: [aId], references: [id]) @ignore\n  b User @relation("B", fields: [bId], references: [id])\n}'
      );
      expect(models["User"]!.relations["posts"]).toMatchObject({ on: { targetFields: ["bId"] } });
      expect(hidden(models["User"]!)).toEqual([]);
    });

    it.each([
      ["a list, with a named owner last", "Post[]", "", '"Last", ', ""],
      ["a list, with an @ignore owner last", "Post[]", "", '"Last", ', "@ignore"],
      ["a list, with an unnamed owner last", "Post[]", '"First", ', "", ""],
    ])("keeps the join of an unnamed backrelation when @ignore hides it: %s", (_, type, first, last, lastIgnore) => {
      const joinOf = (attribute: string) =>
        modelsOf(
          `model User {\n  id String @id\n  posts ${type} ${attribute}\n}\nmodel Post {\n  id String @id\n  firstId String\n  lastId String\n  first User @relation(${first}fields: [firstId], references: [id])\n  last User @relation(${last}fields: [lastId], references: [id]) ${lastIgnore}\n}`
        ).models["User"]!.relations["posts"];
      expect(joinOf("@ignore")).toEqual(joinOf(""));
      expect(joinOf("@ignore")).toMatchObject({ on: { targetFields: [lastIgnore ? "firstId" : "lastId"] } });
    });

    it("pairs an unnamed hidden singular backrelation with the last owner, not an earlier unnamed one", () => {
      const { models } = modelsOf(
        'model User {\n  id String @id\n  profile Profile? @ignore\n}\nmodel Profile {\n  id String @id\n  firstId String @unique\n  lastId String @unique\n  first User @relation(fields: [firstId], references: [id])\n  last User @relation("Last", fields: [lastId], references: [id])\n}'
      );
      expect(models["User"]!.relations["profile"]).toMatchObject({ on: { targetFields: ["lastId"] } });
    });

    it("leaves out a named hidden list whose owner has another name, instead of borrowing that foreign key", () => {
      const { models } = modelsOf(
        'model User {\n  id String @id\n  posts Post[] @relation("Owned")\n  saved Post[] @relation("Saved") @ignore\n}\nmodel Post {\n  id String @id\n  userId String\n  user User @relation("Owned", fields: [userId], references: [id])\n  savers User[] @relation("Saved") @ignore\n}'
      );
      expect(Object.keys(models["User"]!.relations)).toEqual(["posts"]);
    });

    it("pairs two named lists of an @@ignore model with their own owners", () => {
      const { models } = modelsOf(
        'model User {\n  id String @id\n  written Post[] @relation("Written")\n  edited Post[] @relation("Edited")\n}\nmodel Post {\n  id String @id\n  writerId String\n  editorId String\n  writer User @relation("Written", fields: [writerId], references: [id])\n  editor User @relation("Edited", fields: [editorId], references: [id])\n  @@ignore\n}'
      );
      expect(models["User"]!.relations["written"]).toMatchObject({ on: { targetFields: ["writerId"] } });
      expect(models["User"]!.relations["edited"]).toMatchObject({ on: { targetFields: ["editorId"] } });
      expect(hidden(models["User"]!)).toEqual(["edited", "written"]);
    });

    it("hides a singular backrelation of an @@ignore model", () => {
      const { models } = modelsOf(
        "model User {\n  id String @id\n  profile Profile?\n}\nmodel Profile {\n  id String @id\n  userId String @unique\n  user User @relation(fields: [userId], references: [id])\n  @@ignore\n}"
      );
      expect(Object.keys(models["User"]!.relations)).toEqual(["profile"]);
      expect(hidden(models["User"]!)).toEqual(["profile"]);
      expect(Object.keys(models["Profile"]!.relations)).toEqual(["user"]);
    });

    it("hides a singular backrelation inside an @@ignore model", () => {
      const { models } = modelsOf(
        "model User {\n  id String @id\n  profile Profile?\n  @@ignore\n}\nmodel Profile {\n  id String @id\n  userId String @unique\n  user User @relation(fields: [userId], references: [id])\n}"
      );
      expect(Object.keys(models["User"]!.relations)).toEqual(["profile"]);
      expect(hidden(models["User"]!)).toEqual(["profile"]);
      expect(Object.keys(models["Profile"]!.relations)).toEqual(["user"]);
    });

    it.each([
      ["both lists are @ignore", "  tags Tag[] @ignore\n", "  users User[] @ignore\n"],
      ["the other model is @@ignore", "  tags Tag[]\n", "  users User[]\n  @@ignore\n"],
    ])("leaves out an implicit many-to-many relation when %s", (_, userTags, tagUsers) => {
      const { models } = modelsOf(
        `model User {\n  id String @id\n${userTags}}\nmodel Tag {\n  id String @id\n${tagUsers}}`
      );
      expect(models["User"]!.relations).toEqual({});
      expect(models["Tag"]!.relations).toEqual({});
    });

    it("keeps a singular backrelation to an @ignore owner in an excluded model only in the full projection", () => {
      const result = interpret(
        "model User {\n  id String @id\n  profile Profile?\n}\nmodel Profile {\n  id String @id\n  userId String @unique\n  user User @relation(fields: [userId], references: [id]) @ignore\n  @@idb.exclude\n}",
        projection
      );
      if (!result.ok) throw new Error(JSON.stringify(result.failure.diagnostics));
      const models = result.value.domain.namespaces[NS]!.models as unknown as Record<string, TestContractModel>;
      expect(Object.keys(models["User"]!.relations)).toEqual(projection === "full" ? ["profile"] : []);
    });

    it.each([
      [
        "onDelete",
        "@relation(onDelete: Cascade)",
        "IDB_RELATION_ACTION_NOT_ON_FOREIGN_KEY",
        'Back-relation field "User.profile" can\'t declare onDelete or onUpdate. Declare them on the relation field in "Profile" that holds the foreign key.',
      ],
      [
        "onUpdate",
        "@relation(onUpdate: SetNull)",
        "IDB_RELATION_ACTION_NOT_ON_FOREIGN_KEY",
        'Back-relation field "User.profile" can\'t declare onDelete or onUpdate. Declare them on the relation field in "Profile" that holds the foreign key.',
      ],
      [
        "references",
        "@relation(references: [userId])",
        "IDB_INVALID_RELATION",
        'Back-relation field "User.profile" can\'t declare references without fields. Declare them on the relation field in "Profile" that holds the foreign key.',
      ],
    ])("refuses %s on a hidden singular backrelation", (_, attribute, code, message) => {
      expect(
        codes(
          `model User {\n  id String @id\n  profile Profile? ${attribute} @ignore\n}\nmodel Profile {\n  id String @id\n  userId String @unique\n  user User @relation(fields: [userId], references: [id])\n}`,
          projection
        )
      ).toEqual([[code, message]]);
    });

    it("refuses an unnamed singular backrelation whose visible named owner has an @ignore sibling", () => {
      expect(
        codes(
          'model User {\n  id String @id\n  profile Profile?\n}\nmodel Profile {\n  id String @id\n  userId String @unique\n  drafterId String @unique\n  user User @relation("Primary", fields: [userId], references: [id])\n  drafter User @relation("Draft", fields: [drafterId], references: [id]) @ignore\n}',
          projection
        ).map(([code]) => code)
      ).toContain("IDB_MISSING_RELATION_ATTRIBUTE");
    });

    it("reports only the model attribute error of a model whose attributes fail, as the client projection does", () => {
      const schema =
        "model User {\n  id String @id\n}\nmodel Post {\n  id String @id\n  authorId String\n  author User @relation(fields: 1, references: [id])\n  @@ignore(1)\n  @@idb.exclude\n}";
      expect(codes(schema, projection)).toEqual(codes(schema, "client"));
      expect(codes(schema, projection)).toHaveLength(1);
    });

    it("leaves a named list backrelation without a matching owner visible when the only owner is @ignore", () => {
      expect(
        codes(
          'model User {\n  id String @id\n  posts Post[] @relation("Missing")\n}\nmodel Post {\n  id String @id\n  userId String\n  user User @relation("Real", fields: [userId], references: [id]) @ignore\n}',
          projection
        )
      ).toEqual([
        [
          "IDB_UNRESOLVED_BACKRELATION",
          'Backrelation field "User.posts" (list of Post) has no matching @relation in "Post" pointing to "User". Add @relation(fields: [...], references: [...]) to the FK field in "Post".',
        ],
      ]);
    });

    it("refuses a singular backrelation when nothing is ignored", () => {
      expect(
        codes(
          "model User {\n  id String @id\n  profile Profile?\n}\nmodel Profile {\n  id String @id\n  userId String @unique\n  user User @relation(fields: [userId], references: [id])\n}",
          projection
        )
      ).toEqual([
        [
          "IDB_MISSING_RELATION_ATTRIBUTE",
          'Field "User.profile" has model type "Profile" but no @relation attribute. Add @relation(fields: [...], references: [...]).',
        ],
      ]);
    });

    it("keeps an @@ignore model without a key in a store with generated out-of-line keys", () => {
      const { contract, models } = modelsOf(
        `${user}model Log {\n  code String @unique\n  userId String\n  user User @relation(fields: [userId], references: [id], onDelete: Cascade)\n  @@ignore\n}`
      );
      expect(models["Log"]!.storage).toEqual({
        storeName: "log",
        foreignKeys: [{ relation: "user", onDelete: "cascade" }],
        ignoredRelations: ["user"],
        ignored: true,
      });
      const store = contract.storage.stores["log"]!;
      expect(store).not.toHaveProperty("keyPath");
      expect(store.autoIncrement).toBe(true);
      expect(store.indexes).toEqual({
        code_unique: { keyPath: "code", unique: true },
        userId: { keyPath: "userId", unique: false },
      });
      expect(Object.keys(contract.roots)).toEqual(["user"]);
    });

    it("still refuses a model without a key that is not @@ignore", () => {
      expect(codes("model Log {\n  msg String\n}", projection)).toEqual([
        [
          "IDB_MISSING_ID",
          'Model "Log" has no @id field. Add @id to exactly one scalar field, or @@id([...]) for a compound key.',
        ],
      ]);
    });

    it("refuses an empty @@id on an @@ignore model instead of treating it as keyless", () => {
      expect(codes("model Log {\n  msg String\n  @@id([])\n  @@ignore\n}", projection)).toEqual([
        ["IDB_INVALID_ID", 'Model "Log" key is empty, has an empty field name or repeats a field name.'],
      ]);
    });

    it("suggests removing the key when an @@ignore model's key field is @ignore", () => {
      expect(codes("model Log {\n  id String @id @ignore\n  msg String\n  @@ignore\n}", projection)).toEqual([
        [
          "IDB_IGNORED_FIELD_REFERENCED",
          'Field "Log.id" is marked @ignore, but the primary key of model "Log" uses it. Remove @ignore from the field, or remove the key so IndexedDB generates one.',
        ],
      ]);
    });

    it("refuses a model that is not @@ignore and has only a unique field, unlike upstream", () => {
      expect(codes("model Log {\n  slug String @unique\n  msg String\n}", projection)).toEqual([
        [
          "IDB_MISSING_ID",
          'Model "Log" has no @id field. Add @id to exactly one scalar field, or @@id([...]) for a compound key.',
        ],
      ]);
    });

    it("treats an empty relation name as no name when it pairs an @ignore owner with its backrelation", () => {
      const { models } = modelsOf(
        'model User {\n  id String @id\n  posts Post[]\n}\nmodel Post {\n  id String @id\n  authorId String\n  author User @relation("", fields: [authorId], references: [id]) @ignore\n}'
      );
      expect(hidden(models["User"]!)).toEqual(["posts"]);
      expect(hidden(models["Post"]!)).toEqual(["author"]);
    });

    it("pairs a named owning relation with an unnamed backrelation, as without @ignore", () => {
      const { models } = modelsOf(
        'model User {\n  id String @id\n  posts Post[]\n}\nmodel Post {\n  id String @id\n  authorId String\n  author User @relation("Authored", fields: [authorId], references: [id])\n}'
      );
      expect(models["User"]!.relations["posts"]).toMatchObject({
        cardinality: "1:N",
        on: { targetFields: ["authorId"] },
      });
      expect(Object.keys(models["Post"]!.relations)).toEqual(["author"]);
      expect(hidden(models["User"]!)).toEqual([]);
    });

    it.each([
      ["unnamed", ""],
      ["named", '"Written", '],
    ])(
      "pairs a visible unnamed backrelation with a visible %s owner, not with an @ignore owner declared after it",
      (_, name) => {
        const { models } = modelsOf(
          `model User {\n  id String @id\n  posts Post[]\n  edited Post[] @relation("Edited")\n}\nmodel Post {\n  id String @id\n  authorId String\n  editorId String\n  author User @relation(${name}fields: [authorId], references: [id])\n  editor User @relation("Edited", fields: [editorId], references: [id]) @ignore\n}`
        );
        expect(models["User"]!.relations["posts"]).toMatchObject({ on: { targetFields: ["authorId"] } });
        expect(models["User"]!.relations["edited"]).toMatchObject({ on: { targetFields: ["editorId"] } });
        expect(hidden(models["User"]!)).toEqual(["edited"]);
      }
    );

    it("keeps an @@ignore model's store and relations, hidden from the client", () => {
      const { contract, models } = modelsOf(
        "model User {\n  id String @id\n  legacy Legacy[]\n}\nmodel Legacy {\n  id String @id\n  userId String\n  user User @relation(fields: [userId], references: [id], onDelete: Cascade)\n  @@ignore\n}\nmodel Post {\n  id String @id\n  legacyId String\n  legacy Legacy @relation(fields: [legacyId], references: [id])\n}"
      );
      expect(Object.keys(models).sort()).toEqual(["Legacy", "Post", "User"]);
      expect(models["Legacy"]!.storage).toMatchObject({ storeName: "legacy", ignored: true });
      expect(models["Legacy"]!.storage.foreignKeys).toEqual([{ relation: "user", onDelete: "cascade" }]);
      expect(hidden(models["Legacy"]!)).toEqual(["user"]);
      expect(hidden(models["User"]!)).toEqual(["legacy"]);
      expect(hidden(models["Post"]!)).toEqual(["legacy"]);
      expect(Object.keys(contract.storage.stores).sort()).toEqual(["legacy", "post", "user"]);
      expect(contract.storage.stores["legacy"]!.indexes).toHaveProperty("userId");
      expect(Object.keys(contract.roots).sort()).toEqual(["post", "user"]);
    });

    it.each([
      ["@@ignore on a model", "", "@@ignore", ""],
      ["@ignore on an owning relation", "", "", "@ignore"],
    ])("plans no migration operation when a schema adds %s", (_, before, modelAttribute, relationAttribute) => {
      const schema = (attribute: string, relation: string) =>
        `model User {\n  id String @id\n  legacy Legacy[]\n}\nmodel Legacy {\n  id String @id\n  userId String\n  user User @relation(fields: [userId], references: [id]) ${relation}\n  ${attribute}\n}`;
      const from = modelsOf(schema(before, before)).contract;
      const to = modelsOf(schema(modelAttribute, relationAttribute)).contract;
      expect(to.storage.stores).toEqual(from.storage.stores);
      expect(to.storage.storageHash).toBe(from.storage.storageHash);
      const plan = new IdbMigrationPlanner().plan({
        contract: to,
        fromContract: from,
        origin: null,
        statements: [],
        schema: null,
        frameworkComponents: [],
        spaceId: "app",
        policy: { allowedOperationClasses: ["additive", "widening", "destructive", "data"] },
      });
      if (plan.kind !== "success") throw new Error("Expected a successful migration plan");
      expect(plan.plan.operations).toEqual([]);
    });

    describe("migrations of an @@ignore model without a key", () => {
      const keyless = (body = "", model = "Log", attributes = "@@ignore") =>
        modelsOf(`${user}model ${model} {\n  msg String\n  ${body}\n  ${attributes}\n}`).contract;
      const planBetween = (from: ReturnType<typeof keyless> | null, to: ReturnType<typeof keyless>) =>
        new IdbMigrationPlanner().plan({
          contract: to,
          fromContract: from,
          origin: null,
          statements: [],
          schema: null,
          frameworkComponents: [],
          spaceId: "app",
          policy: { allowedOperationClasses: ["additive", "widening", "destructive", "data"] },
        });
      const operations = (from: ReturnType<typeof keyless> | null, to: ReturnType<typeof keyless>) => {
        const plan = planBetween(from, to);
        if (plan.kind !== "success") throw new Error(`Expected a successful plan: ${JSON.stringify(plan.conflicts)}`);
        return {
          operations: plan.plan.operations as unknown as { id: string; def?: unknown }[],
          renderTypeScript: () => (plan.plan as unknown as { renderTypeScript(): string }).renderTypeScript(),
        };
      };

      it("creates its store with generated keys and renders it without a key path", () => {
        const plan = operations(null, keyless("tag String @unique"));
        const create = plan.operations.find((op) => op.id === "object-store.log.create");
        expect(create?.def).toEqual({ autoIncrement: true, indexes: { tag_unique: { keyPath: "tag", unique: true } } });
        const rendered = plan.renderTypeScript();
        expect(rendered).toContain(
          'createObjectStoreOp("log", { autoIncrement: true, indexes: { "tag_unique": { keyPath: "tag", unique: true } } })'
        );
        expect(rendered).toContain('createIndexOp("log", "tag_unique", { keyPath: "tag", unique: true })');
      });

      it("drops its store when the model is removed, and re-creates it under a new @@map name", () => {
        const before = keyless();
        expect(operations(before, modelsOf(user).contract).operations.map((op) => op.id)).toEqual([
          "object-store.log.drop",
        ]);
        expect(
          operations(before, keyless("", "Log", '@@ignore\n  @@map("logs")')).operations.map((op) => op.id)
        ).toEqual(["object-store.logs.create", "object-store.log.drop"]);
      });

      it.each([
        ["gains @id", "", "id String @id", "none (generated out-of-line keys)", '"id"'],
        ["loses @id", "id String @id", "", '"id"', "none (generated out-of-line keys)"],
      ])("refuses a plan when the model %s, because the store's key cannot change", (_, before, after, from, to) => {
        const plan = planBetween(keyless(before), keyless(after));
        expect(plan).toEqual({
          kind: "failure",
          conflicts: [
            {
              kind: "storeKeyChange",
              summary: 'Cannot change the primary key of store "log".',
              why:
                "IDB does not support altering an existing store's keyPath. " +
                `Store "log" keyPath changed from ${from} to ${to}. ` +
                "Author a manual migration that drops and re-creates the store with the desired data flow.",
            },
          ],
        });
      });

      it("refuses the schema when the model loses @@ignore", () => {
        expect(codes(`${user}model Log {\n  msg String\n}`, projection)).toEqual([
          [
            "IDB_MISSING_ID",
            'Model "Log" has no @id field. Add @id to exactly one scalar field, or @@id([...]) for a compound key.',
          ],
        ]);
      });
    });
  });
});

describe("PSL defaults on ignored declarations", () => {
  describe.each(["full", "client"] as const)("in the %s projection", (projection) => {
    it.each([
      ["an @ignore Int field", "n Int @default(1.5) @ignore"],
      ["an Int field in an @@ignore model", "n Int @default(1.5)\n  @@ignore"],
      ["an @ignore Decimal field", 'n Decimal @default("12.50") @ignore'],
    ])("rejects the default on %s", (_, declaration) => {
      const result = interpret(`model Item {\n  id String @id\n  ${declaration}\n}`, projection);
      expect(result.ok ? [] : result.failure.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
        "IDB_INVALID_DEFAULT_VALUE",
      ]);
    });
  });
});

describe("@ignore combined with @idb.exclude", () => {
  const diagnostics = (schema: string, projection: ContractProjection) => {
    const result = interpret(schema, projection);
    return result.ok ? [] : result.failure.diagnostics.map((d) => [d.code, d.message]);
  };
  /** The relation names of each model in the client contract. */
  const clientModels = (schema: string) => {
    const result = interpret(schema, "client");
    if (!result.ok) throw new Error(JSON.stringify(result.failure.diagnostics));
    return Object.fromEntries(
      Object.entries(result.value.domain.namespaces[NS]!.models).map(([name, model]) => [
        name,
        Object.keys(model.relations),
      ])
    );
  };
  const syntax = (name: string, problem: string) => ["PSL_INVALID_ATTRIBUTE_SYNTAX", `Attribute "${name}" ${problem}`];
  const tooMany = "received too many positional arguments";
  const intDefault = [
    "IDB_INVALID_DEFAULT_VALUE",
    'Field "Item.n" default 1.5 is not an Int. Write a whole number from -2147483648 to 2147483647.',
  ];
  const excluded = "@@idb.exclude";
  const ignored = "@@ignore";

  it.each([
    ["an @ignore field with arguments", excluded, "s String @ignore(1)", [syntax("ignore", tooMany)]],
    [
      "an @ignore field with arguments that is also @idb.exclude",
      excluded,
      "s String @idb.exclude @ignore(1)",
      [syntax("ignore", tooMany)],
    ],
    ["an @id with arguments on an @ignore field", excluded, "s String @ignore @id(1)", [syntax("id", tooMany)]],
    [
      "an unknown @unique argument on an @ignore field",
      excluded,
      "s String @ignore @unique(foo: 1)",
      [syntax("unique", 'received unknown argument "foo"')],
    ],
    [
      "an unknown generator function on an @ignore field",
      excluded,
      "s String @ignore @onCreate(nope())",
      [["PSL_UNKNOWN_GENERATOR_FUNCTION", expect.stringContaining('unknown generator function "nope"')]],
    ],
    ["a @@ignore with arguments", `${ignored}(1)\n  ${excluded}`, "s String", [syntax("ignore", tooMany)]],
    [
      "a @@ignore with arguments and an @ignore field with arguments",
      `${ignored}(1)\n  ${excluded}`,
      "s String @ignore(1)",
      [syntax("ignore", tooMany)],
    ],
    [
      "a @@idb.exclude with arguments on an @@ignore model",
      `${ignored}\n  ${excluded}(1)`,
      "s String @ignore(1)",
      [syntax("idb.exclude", tooMany)],
    ],
    [
      "a second @@ignore on an excluded model",
      `${ignored}\n  ${ignored}\n  ${excluded}`,
      "s String @ignore(1)",
      [["PSL_DUPLICATE_ATTRIBUTE", '`@@ignore` declared more than once on model "Item".']],
    ],
    ["an Int default on an @ignore field", excluded, "n Int @default(1.5) @ignore", [intDefault]],
    [
      "an Int default on an @ignore @idb.exclude field",
      excluded,
      "n Int @default(1.5) @ignore @idb.exclude",
      [intDefault],
    ],
    ["an Int default on a field that is not @ignore", excluded, "n Int @default(1.5)", [intDefault]],
    ["an Int default in an @@ignore model", `${ignored}\n  ${excluded}`, "n Int @default(1.5)", [intDefault]],
    [
      "a @@ignore with arguments and an Int default",
      `${ignored}(1)\n  ${excluded}`,
      "n Int @default(1.5)",
      [syntax("ignore", tooMany)],
    ],
    [
      "a @@idb.exclude with arguments and an Int default",
      `${excluded}(1)`,
      "n Int @default(1.5) @ignore",
      [syntax("idb.exclude", tooMany)],
    ],
    [
      "a @@idb.exclude with arguments on an @@ignore model with an Int default",
      `${ignored}\n  ${excluded}(1)`,
      "n Int @default(1.5)",
      [syntax("idb.exclude", tooMany)],
    ],
  ])("reports %s the same in both projections", (_, modelAttributes, field, expected) => {
    const schema = `model Item {\n  id String @id\n  ${field}\n  ${modelAttributes}\n}`;
    expect(diagnostics(schema, "full")).toEqual(expected);
    expect(diagnostics(schema, "client")).toEqual(expected);
  });

  it("does not read an excluded model's relation arguments in the client projection", () => {
    const schema =
      "model User {\n  id String @id\n}\nmodel Post {\n  id String @id\n  author User @relation(fields: 1, references: [id])\n  @@idb.exclude\n}";
    const full = diagnostics(schema, "full");
    expect(full).toHaveLength(1);
    expect(full[0]![0]).toBe("PSL_INVALID_ATTRIBUTE_SYNTAX");
    expect(diagnostics(schema, "client")).toEqual([]);
  });

  it.each([
    ["an index", "@@index([author])"],
    ["a key", "@@id([author])"],
  ])("reports an @ignore relation field in %s with the relation field's own error", (_, attribute) => {
    for (const marker of ["", excluded]) {
      const schema = `model User {\n  id String @id\n}\nmodel Post {\n  id String\n  authorId String\n  author User @relation(fields: [authorId], references: [id]) @ignore\n  ${attribute}\n  ${marker}\n}`;
      const full = diagnostics(schema, "full");
      expect(full.length).toBeGreaterThan(0);
      expect(full.map(([code]) => code)).not.toContain("IDB_IGNORED_FIELD_REFERENCED");
      expect(diagnostics(schema, "client").map(([code]) => code)).not.toContain("IDB_IGNORED_FIELD_REFERENCED");
    }
  });

  it("reads no fields of a model whose attributes fail while pairing an @ignore owner", () => {
    const schema = `model User {\n  id String @id\n  posts Post[] @relation(fields: 1)\n  @@map(1)\n}\nmodel Post {\n  id String @id\n  authorId String\n  author User @relation("A", fields: [authorId], references: [id]) @ignore\n}`;
    expect(diagnostics(schema, "full")).toEqual([["PSL_INVALID_ATTRIBUTE_SYNTAX", "Expected a string literal"]]);
  });

  it("does not read an excluded model's relation arguments when the model has an @ignore scalar", () => {
    const schema =
      "model User {\n  id String @id\n}\nmodel Post {\n  id String @id\n  secret String @ignore\n  author User @relation(fields: 1, references: [id])\n  @@idb.exclude\n}";
    expect(diagnostics(schema, "full").map(([code]) => code)).toEqual(["PSL_INVALID_ATTRIBUTE_SYNTAX"]);
    expect(diagnostics(schema, "client")).toEqual([]);
  });

  it("reports only the model attribute error when an excluded model with an @ignore relation fails its attributes", () => {
    const schema =
      "model User {\n  id String @id\n}\nmodel Post {\n  id String @id\n  authorId String\n  author User @relation(fields: 1, references: [id]) @ignore\n  @@ignore(1)\n  @@idb.exclude\n}";
    expect(diagnostics(schema, "full")).toHaveLength(1);
    expect(diagnostics(schema, "client")).toEqual(diagnostics(schema, "full"));
  });

  // The SQL contract keeps an `@ignore` field, so a shared schema can refer to one from a server-only model.
  it.each([
    ["an index", "a String @ignore\n  @@index([a])"],
    ["a unique index", "a String @ignore\n  @@unique([a])"],
    ["@unique", "a String @ignore @unique"],
    ["a compound key", "a String @ignore\n  b String\n  @@id([a, b])", ""],
    ["@id", "id String @id @ignore", ""],
    ["a relation that joins on it", "a String @ignore\n  user User @relation(fields: [a], references: [id])"],
    [
      "an @ignore relation that joins on it",
      "a String @ignore\n  user User @relation(fields: [a], references: [id]) @ignore",
    ],
    [
      "a relation that references it",
      "a String\n  user User @relation(fields: [a], references: [code])",
      "id String @id",
      "code String @ignore",
    ],
  ])(
    "accepts an @ignore field used by %s of an excluded model in the client projection only",
    (_, body, id = "id String @id", userField = "") => {
      const schema = `model User {\n  id String @id\n  ${userField}\n}\nmodel Audit {\n  ${id}\n  ${body}\n  ${excluded}\n}`;
      expect(diagnostics(schema, "full").map(([code]) => code)).toEqual(["IDB_IGNORED_FIELD_REFERENCED"]);
      expect(clientModels(schema)).toEqual({ User: [] });
    }
  );

  it.each([
    ["a local", "orgId String @ignore", "id String @id", "id"],
    ["a target", "orgId String", "id String @id\n  code String @ignore", "code"],
  ])("drops a relation to an excluded model that joins on %s @ignore field", (_, postField, orgFields, references) => {
    const schema = `model Org {\n  ${orgFields}\n  ${excluded}\n}\nmodel Post {\n  id String @id\n  ${postField}\n  org Org @relation(fields: [orgId], references: [${references}])\n}`;
    expect(diagnostics(schema, "full").map(([code]) => code)).toEqual(["IDB_IGNORED_FIELD_REFERENCED"]);
    expect(clientModels(schema)).toEqual({ Post: [] });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Dropped relation "Post.org"'));
  });

  it("drops a singular backrelation to an excluded model, with a warning", () => {
    const schema = `model User {\n  id String @id\n  profile Profile?\n}\nmodel Profile {\n  id String @id\n  userId String @unique\n  user User @relation(fields: [userId], references: [id])\n  ${excluded}\n}`;
    expect(diagnostics(schema, "full").map(([code]) => code)).toEqual(["IDB_MISSING_RELATION_ATTRIBUTE"]);
    expect(clientModels(schema)).toEqual({ User: [] });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Dropped relation "User.profile"'));
  });
});

describe("shared definition diagnostics", () => {
  it.each([
    { type: "Role[]?", enums: { Role: ["A"] }, enumPsl: "enum Role {\n A\n}\n", code: "IDB_OPTIONAL_LIST" },
    { type: "Unsupported", enums: {}, enumPsl: "", code: "IDB_UNSUPPORTED_FIELD_TYPE" },
  ])("matches $code for $type and points at the field", async ({ type, enums, enumPsl, code }) => {
    const schema = `${enumPsl}model User {\n id String @id\n value ${type}\n}`;
    const diagnostics = await sharedDiagnostics(
      schema,
      { User: { store: "user", key: "id", fields: { id: "String", value: type } } },
      enums
    );
    expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual([code]);
    expect(schema.slice(diagnostics[0]!.span!.start.offset, diagnostics[0]!.span!.end.offset)).toBe(`value ${type}`);
  });

  it("refuses a model without a key that is not ignored, in PSL and TypeScript alike", async () => {
    const diagnostics = await sharedDiagnostics("model Log {\n msg String\n}", {
      // @ts-expect-error The type requires `key` on a model that isn't ignored; this checks the runtime refusal.
      Log: { store: "log", fields: { msg: "String" } },
    });
    expect(diagnostics.map(({ code, message }) => [code, message])).toEqual([
      [
        "IDB_MISSING_ID",
        'Model "Log" has no @id field. Add @id to exactly one scalar field, or @@id([...]) for a compound key.',
      ],
    ]);
  });

  it("refuses an empty key on an ignored model, in PSL and TypeScript alike", async () => {
    const diagnostics = await sharedDiagnostics("model Log {\n msg String\n @@id([])\n @@ignore\n}", {
      Log: { store: "log", key: [], ignored: true, fields: { msg: "String" } },
    });
    expect(diagnostics.map(({ code, message }) => [code, message])).toEqual([
      ["IDB_INVALID_ID", 'Model "Log" key is empty, has an empty field name or repeats a field name.'],
    ]);
  });

  it.each(["index", "unique", "id"])("anchors an unknown @@%s field at its declaration", async (attribute) => {
    const schema = `model User {\n ${attribute === "id" ? "name String" : "id String @id"}\n @@${attribute}([unknown])\n}`;
    const diagnostics = await sharedDiagnostics(schema, {
      User: {
        store: "user",
        key: attribute === "id" ? "unknown" : "id",
        fields: attribute === "id" ? { name: "String" } : { id: "String" },
        ...(attribute === "id"
          ? {}
          : {
              indexes: {
                [attribute === "unique" ? "unknown_unique" : "unknown"]: {
                  keyPath: "unknown",
                  unique: attribute === "unique",
                },
              },
            }),
      },
    });
    expect(diagnostics).toHaveLength(1);
    const span = diagnostics[0]!.span!;
    expect(schema.slice(span.start.offset, span.end.offset)).toBe(`@@${attribute}([unknown])`);
  });

  it("reports literal-default mismatches at @default", async () => {
    const schema = 'model User {\n id String @id\n count Int @default("wrong")\n}';
    const diagnostics = await sharedDiagnostics(schema, {
      User: { store: "user", key: "id", fields: { id: "String", count: "Int" }, fieldDefaults: { count: "wrong" } },
    });
    const span = diagnostics[0]!.span!;
    expect(schema.slice(span.start.offset, span.end.offset)).toBe('@default("wrong")');
  });
});

describe("Decimal literal defaults", () => {
  it.each(["abc", "1.50", "1.25e3"])("refuses a quoted Decimal default %s", (written) => {
    const result = interpret(`model Item {\n  id String @id\n  d Decimal @default("${written}")\n}`);
    expect(result.ok ? [] : result.failure.diagnostics.map((d) => [d.code, d.message])).toEqual([
      [
        "IDB_INVALID_DEFAULT_VALUE",
        'Field "Item.d" has a quoted Decimal default. Write an unquoted decimal number, such as 12.50.',
      ],
    ]);
  });
});

describe("Int literal defaults", () => {
  it.each(["1.5", "1.0", "2147483648", "-2147483649", "2147483647.00000001", "99999999999999999999"])(
    "rejects @default(%s), which no Int write would accept",
    (value) => {
      const result = interpret(`
      model Item {
        id    String @id
        count Int    @default(${value})
      }
    `);
      expect(result.ok ? [] : result.failure.diagnostics.map((d) => [d.code, d.message])).toEqual([
        [
          "IDB_INVALID_DEFAULT_VALUE",
          `Field "Item.count" default ${value} is not an Int. Write a whole number from -2147483648 to 2147483647.`,
        ],
      ]);
    }
  );

  it("accepts an Int default at the edge of the range", () => {
    expect(interpret(`model Item {\n  id String @id\n  count Int @default(2147483647)\n}`).ok).toBe(true);
  });
});
