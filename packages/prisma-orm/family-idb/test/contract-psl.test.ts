import { buildSymbolTable } from "@prisma/orm-framework/psl-parser";
import { parse } from "@prisma/orm-framework/psl-parser/syntax";
import { UNBOUND_DOMAIN_NAMESPACE_ID } from "@prisma/orm-framework/contract/types";
import type { MockInstance } from "vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ContractProjection } from "../src/core/psl-interpreter";
import { interpretPslDocumentToIdbContract } from "../src/core/psl-interpreter";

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
    readonly relations: Record<string, unknown>;
    readonly fieldDefaults?: Record<string, unknown>;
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

    it("stores onDelete in IdbModelStorage.relations", () => {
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
      expect(postModel.storage.relations["user"]).toMatchObject({ onDelete: "cascade" });
    });

    it("stores onUpdate in IdbModelStorage.relations", () => {
      const result = interpret(`
        model User {
          id    String @id
          posts Post[]
        }
        model Post {
          id     String @id
          userId String?
          user   User?  @relation(fields: [userId], references: [id], onUpdate: SetNull)
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const postModel = result.value.domain.namespaces[NS]!.models["Post"] as unknown as TestContractModel;
      expect(postModel.storage.relations["user"]).toMatchObject({ onUpdate: "setNull" });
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
      expect(postModel.storage.relations["user"]).toMatchObject({ onDelete: "cascade", onUpdate: "restrict" });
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

    it.each(['@relation("ProfileUser")', '@relation(name: "ProfileUser")'])(
      "pairs a singular backrelation named with %s",
      (attribute) => {
        const result = interpret(`
          model User {
            id      String   @id
            profile Profile? ${attribute}
            other   Profile? @relation("Other")
          }
          model Profile {
            id      String @id
            user    User   @relation("ProfileUser", fields: [userId], references: [id])
            userId  String @unique
            owner   User   @relation("Other", fields: [ownerId], references: [id])
            ownerId String @unique
          }
        `);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        const models = result.value.domain.namespaces[NS]!.models as unknown as Record<string, TestContractModel>;
        expect(models["User"]!.relations["profile"]).toMatchObject({
          cardinality: "1:1",
          nullable: true,
          on: { localFields: ["id"], targetFields: ["userId"] },
        });
        expect(models["User"]!.relations["other"]).toMatchObject({
          cardinality: "1:1",
          on: { localFields: ["id"], targetFields: ["ownerId"] },
        });
      }
    );

    it.each([
      ["profile Profile? @relation(onDelete: Cascade)", "profile", "onDelete"],
      ["profiles Profile[] @relation(onUpdate: Cascade, onDelete: Cascade)", "profiles", "onDelete and onUpdate"],
    ])("refuses referential actions on a backrelation: %s", (field, name, actions) => {
      const result = interpret(`
        model User {
          id String @id
          ${field}
        }
        model Profile {
          id     String @id
          user   User   @relation(fields: [userId], references: [id])
          userId String @unique
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics.map(({ code, message }) => [code, message])).toEqual([
        [
          "IDB_INVALID_RELATION",
          `Backrelation field "User.${name}" declares ${actions}, but it doesn't hold the foreign key. Declare referential actions on the relation field with fields and references in "Profile".`,
        ],
      ]);
    });

    it.each([
      ["a Profile?", "b Profile?"],
      ["a Profile?", "b Profile[]"],
    ])("pairs both aliases with one foreign key: %s, %s", (first, second) => {
      const result = interpret(`
        model User {
          id String @id
          ${first} @relation("Account")
          ${second} @relation("Account")
        }
        model Profile {
          id     String @id
          user   User   @relation("Account", fields: [userId], references: [id])
          userId String @unique
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const models = result.value.domain.namespaces[NS]!.models as unknown as Record<string, TestContractModel>;
      for (const alias of ["a", "b"]) {
        expect(models["User"]!.relations[alias]).toMatchObject({
          on: { localFields: ["id"], targetFields: ["userId"] },
        });
      }
    });

    it.each(['@default("unused")', "@unique"])(
      "rejects scalar attribute %s on a singular backrelation",
      (attribute) => {
        const result = interpret(`
        model User {
          id String @id
          profile Profile? ${attribute}
        }
        model Profile {
          id String @id
          user User @relation(fields: [userId], references: [id])
          userId String @unique
        }
      `);
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.failure.diagnostics.map(({ code }) => code)).toEqual(["PSL_UNSUPPORTED_FIELD_ATTRIBUTE"]);
      }
    );

    // @map and @db.* are the only attributes the binder lets through onto a
    // relation field, so they are the only inputs the second-pass rejection sees.
    it.each([
      ['posts Profile[] @map("profile_rows")', "posts", "map"],
      ["posts Profile[] @db.Text", "posts", "db.Text"],
      ['profile Profile? @map("owner")', "profile", "map"],
      ["profile Profile? @db.Text", "profile", "db.Text"],
    ])("rejects a portable attribute on a backrelation: %s", (field, name, attribute) => {
      const result = interpret(`
        model User {
          id String @id
          ${field}
        }
        model Profile {
          id String @id
          user User @relation(fields: [userId], references: [id])
          userId String @unique
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics.map(({ code, message }) => [code, message])).toEqual([
        ["PSL_UNSUPPORTED_FIELD_ATTRIBUTE", `Backrelation field "User.${name}" does not support "@${attribute}".`],
      ]);
    });

    it("treats an empty relation name as no name", () => {
      const result = interpret(`
        model User {
          id    String @id
          posts Post[] @relation("")
        }
        model Post {
          id       String @id
          authorId String
          author   User   @relation(fields: [authorId], references: [id])
        }
      `);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const models = result.value.domain.namespaces[NS]!.models as unknown as Record<string, TestContractModel>;
      expect(models["User"]!.relations["posts"]).toMatchObject({
        cardinality: "1:N",
        on: { localFields: ["id"], targetFields: ["authorId"] },
      });
    });

    it("says the names differ when a named backrelation matches no relation name", () => {
      const result = interpret(`
        model User {
          id    String @id
          posts Post[] @relation("Writen")
        }
        model Post {
          id       String @id
          authorId String
          author   User   @relation("Written", fields: [authorId], references: [id])
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics.map(({ code, message }) => [code, message])).toEqual([
        [
          "IDB_UNRESOLVED_BACKRELATION",
          'Backrelation field "User.posts" is named "Writen", but no relation on "Post" that points at "User" has that name (found "Written"). Use the same name in @relation("...") on both sides.',
        ],
      ]);
    });

    it("reports a named singular backrelation that matches no foreign key", () => {
      const result = interpret(`
        model User {
          id      String   @id
          profile Profile? @relation("Missing")
        }
        model Profile {
          id     String @id
          user   User   @relation(fields: [userId], references: [id])
          userId String @unique
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics.map(({ code, message }) => [code, message])).toEqual([
        [
          "IDB_UNRESOLVED_BACKRELATION",
          expect.stringContaining('Backrelation field "User.profile" is named "Missing", but no relation on "Profile"'),
        ],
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

    it("refuses fields and references on a backrelation list, as upstream does", () => {
      const result = interpret(`
        model User {
          id    String @id
          posts Post[] @relation(fields: [id], references: [authorId])
        }
        model Post {
          id       String @id
          authorId String
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics.map(({ code, message }) => [code, message])).toEqual([
        [
          "IDB_INVALID_RELATION",
          'Backrelation list field "User.posts" cannot declare fields or references. Define them on the relation field in "Post" that holds the foreign key.',
        ],
      ]);
    });

    it("drops a malformed list backrelation to an excluded model only in client projection", () => {
      const schema = `
        model User {
          id    String @id
          posts Post[] @relation(fields: [id], references: [authorId])
        }
        model Post {
          id       String @id
          authorId String
          @@idb.exclude
        }
      `;
      expect(interpret(schema, "client").ok).toBe(true);
      expect(warnSpy).toHaveBeenCalled();
      const full = interpret(schema, "full");
      expect(full.ok).toBe(false);
      if (!full.ok) expect(full.failure.diagnostics).toMatchObject([{ code: "IDB_INVALID_RELATION" }]);
    });

    it.each(["client", "full"] as const)("rejects unknown fields on a named join in %s projection", (projection) => {
      const result = interpret(
        `
          model User {
            id    String @id
            posts Post[] @relation("Written")
          }
          model Post {
            id       String @id
            authorId String
            author   User   @relation("Written", fields: [authorId], references: [misspelled])
          }
        `,
        projection
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics).toMatchObject([
        {
          code: "IDB_INVALID_RELATION",
          message: expect.stringContaining('unknown referenced field "User.misspelled"'),
        },
      ]);
    });

    it("refuses a navigation field as a foreign key target", () => {
      const result = interpret(`
        model User {
          id    String @id
          posts Post[] @relation("Written")
        }
        model Post {
          id       String @id
          authorId String
          author   User   @relation("Written", fields: [authorId], references: [posts])
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics).toMatchObject([
        { code: "IDB_INVALID_RELATION", message: expect.stringContaining('relation field "User.posts"') },
      ]);
    });

    it.each([
      ["onDelete", "__proto__"],
      ["onUpdate", "constructor"],
    ])("rejects inherited names in %s: %s on a paired relation", (action, value) => {
      const result = interpret(`
        model User {
          id   String @id
          post Post?  @relation("Written")
        }
        model Post {
          id       String @id
          authorId String @unique
          author   User   @relation("Written", fields: [authorId], references: [id], ${action}: ${value})
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics).toMatchObject([
        {
          code: "IDB_UNKNOWN_REFERENTIAL_ACTION",
          message: expect.stringContaining(`unknown ${action} value "${value}"`),
        },
      ]);
    });

    it.each([
      ["a list", "posts Post[]"],
      ["a singular", "post Post?"],
    ])("reports only the refused foreign key, not %s backrelation that pairs with it", (_, backrelation) => {
      const result = interpret(`
        model User {
          id    String @id
          ${backrelation}
        }
        model Post {
          id       String @id
          authorId String @unique
          author   User   @relation(fields: [authorId])
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics.map(({ code, message }) => [code, message])).toEqual([
        ["IDB_INVALID_RELATION", 'Relation field "Post.author" must declare both fields and references in @relation.'],
      ]);
    });

    it("still reports a second backrelation that pairs with an already claimed refused foreign key", () => {
      const result = interpret(`
        model User {
          id     String @id
          posts  Post[]
          drafts Post[]
        }
        model Post {
          id       String @id
          authorId String
          author   User   @relation(fields: [authorId])
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics.map(({ code }) => code)).toEqual([
        "IDB_INVALID_RELATION",
        "IDB_UNRESOLVED_BACKRELATION",
      ]);
    });

    it("pairs several named self-relations on one model", () => {
      const result = interpret(`
        model Employee {
          id        String     @id
          managerId String?
          mentorId  String?
          manager   Employee?  @relation("M", fields: [managerId], references: [id])
          reports   Employee[] @relation("M")
          mentor    Employee?  @relation("T", fields: [mentorId], references: [id])
          mentees   Employee[] @relation("T")
        }
      `);
      if (!result.ok) throw new Error(JSON.stringify(result.failure.diagnostics));
      const relations = (
        result.value.domain.namespaces[NS]!.models["Employee"] as { relations: Record<string, unknown> }
      ).relations;
      expect(relations["reports"]).toMatchObject({
        cardinality: "1:N",
        on: { localFields: ["id"], targetFields: ["managerId"] },
      });
      expect(relations["mentees"]).toMatchObject({
        cardinality: "1:N",
        on: { localFields: ["id"], targetFields: ["mentorId"] },
      });
      expect(relations["manager"]).toMatchObject({
        cardinality: "N:1",
        on: { localFields: ["managerId"], targetFields: ["id"] },
      });
      expect(relations["mentor"]).toMatchObject({
        cardinality: "N:1",
        on: { localFields: ["mentorId"], targetFields: ["id"] },
      });
    });

    it("pairs named backrelations with the foreign key of the same name", () => {
      const result = interpret(`
        model User {
          id      String @id
          written Post[] @relation("Written")
          edited  Post[] @relation("Edited")
        }
        model Post {
          id       String @id
          authorId String
          editorId String
          author   User   @relation("Written", fields: [authorId], references: [id])
          editor   User   @relation("Edited", fields: [editorId], references: [id])
        }
      `);
      if (!result.ok) throw new Error(JSON.stringify(result.failure.diagnostics));
      const relations = (result.value.domain.namespaces[NS]!.models["User"] as { relations: Record<string, unknown> })
        .relations;
      expect(relations["written"]).toMatchObject({ on: { localFields: ["id"], targetFields: ["authorId"] } });
      expect(relations["edited"]).toMatchObject({ on: { localFields: ["id"], targetFields: ["editorId"] } });
    });

    it("errors when a backrelation names a relation that no foreign key has", () => {
      const result = interpret(`
        model User {
          id    String @id
          posts Post[] @relation("Other")
        }
        model Post {
          id       String @id
          authorId String
          author   User   @relation("Written", fields: [authorId], references: [id])
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics.map((d) => d.code)).toEqual(["IDB_UNRESOLVED_BACKRELATION"]);
    });

    it("errors on a required one-to-one relation over a nullable field and on SetNull over a required one", () => {
      const result = interpret(`
        model User {
          id String @id
        }
        model Profile {
          id     String  @id
          userId String? @unique
          user   User    @relation(fields: [userId], references: [id])
        }
        model Note {
          id     String @id
          userId String
          user   User   @relation(fields: [userId], references: [id], onUpdate: SetNull)
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics.map((d) => [d.code, d.message])).toEqual([
        [
          "IDB_INVALID_RELATION",
          expect.stringContaining('"Profile.user" is required but a foreign-key field it joins on is optional'),
        ],
        ["IDB_INVALID_RELATION", expect.stringContaining('"Note.user" declares onUpdate: SetNull')],
      ]);
    });

    it("errors when an unnamed backrelation matches several foreign keys", () => {
      const result = interpret(`
        model User {
          id    String @id
          posts Post[]
        }
        model Post {
          id       String @id
          authorId String
          editorId String
          author   User   @relation("Written", fields: [authorId], references: [id])
          editor   User   @relation("Edited", fields: [editorId], references: [id])
        }
      `);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.diagnostics.map((d) => d.code)).toEqual(["IDB_AMBIGUOUS_BACKRELATION"]);
      expect(result.failure.diagnostics[0]!.message).toContain('"User.posts" matches multiple relations on "Post"');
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
          'Field "Item.id" is marked @ignore, but the primary key of model "Item" uses it, and a model needs its key. Remove @ignore from the field, or mark the model @@ignore.',
        ],
      ],
      [
        "an @ignore field in a compound key",
        "model Item {\n  a String\n  b String @ignore\n  @@id([a, b])\n}",
        [
          "IDB_IGNORED_FIELD_REFERENCED",
          'Field "Item.b" is marked @ignore, but the primary key of model "Item" uses it, and a model needs its key. Remove @ignore from the field, or mark the model @@ignore.',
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
          'Field "Post.authorId" is marked @ignore, but relation field "Post.author" joins on it. Mark the relation field @ignore as well, or remove @ignore from the field.',
        ],
      ],
      [
        "a relation that references an @ignore field",
        "model User {\n  id String @id\n  code String @ignore\n}\nmodel Post {\n  id String @id\n  authorCode String\n  author User @relation(fields: [authorCode], references: [code])\n}",
        [
          "IDB_IGNORED_FIELD_REFERENCED",
          'Field "User.code" is marked @ignore, but relation field "Post.author" references it. Mark the relation field @ignore as well, or remove @ignore from the field.',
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
        "model Item {\n  id String @id @madeUp\n  @@ignore\n}",
        ["PSL_UNSUPPORTED_FIELD_ATTRIBUTE", 'Field "Item.id" uses unsupported attribute "@madeUp".'],
      ],
    ])("refuses %s", (_, schema, diagnostic) => {
      expect(codes(schema, projection)).toEqual([diagnostic]);
    });

    it("refuses @ignore with arguments", () => {
      expect(codes("model Item {\n  id String @id\n  s String @ignore(1)\n}", projection)).toEqual([
        ["PSL_INVALID_ATTRIBUTE_SYNTAX", 'Attribute "ignore" received too many positional arguments'],
      ]);
    });

    it.each(["backrelation", "owner"] as const)(
      "ignores one named %s while preserving the other relation",
      (ignoredSide) => {
        const result = interpret(
          `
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
      `,
          projection
        );
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        const models = result.value.domain.namespaces[NS]!.models as unknown as Record<string, TestContractModel>;
        expect(Object.keys(models["User"]!.relations)).toEqual(["edited"]);
        expect(models["User"]!.relations["edited"]).toMatchObject({ on: { targetFields: ["editorId"] } });
        expect(Object.keys(models["Post"]!.relations).sort()).toEqual(
          ignoredSide === "backrelation" ? ["editor", "writer"] : ["editor"]
        );
        expect(Object.keys(models["Post"]!.fields)).toContain("writerId");
      }
    );

    it.each(["backrelation", "owner"] as const)(
      "ignores one side of a named self-relation while preserving the other self-relation (%s)",
      (ignoredSide) => {
        const result = interpret(
          `
        model User {
          id String @id
          managerId String?
          mentorId String?
          manager User? @relation("Management", fields: [managerId], references: [id]) ${ignoredSide === "owner" ? "@ignore" : ""}
          reports User[] @relation("Management") ${ignoredSide === "backrelation" ? "@ignore" : ""}
          mentor User? @relation("Mentoring", fields: [mentorId], references: [id])
          mentees User[] @relation("Mentoring")
        }
      `,
          projection
        );
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        const models = result.value.domain.namespaces[NS]!.models as unknown as Record<string, TestContractModel>;
        expect(Object.keys(models["User"]!.relations).sort()).toEqual(
          ignoredSide === "backrelation" ? ["manager", "mentees", "mentor"] : ["mentees", "mentor"]
        );
        expect(models["User"]!.relations["mentees"]).toMatchObject({ on: { targetFields: ["mentorId"] } });
        expect(Object.keys(models["User"]!.fields)).toContain("managerId");
      }
    );

    it("keeps a one-to-one owning relation when only its singular backrelation is @ignore", () => {
      const result = interpret(
        "model User {\n  id String @id\n  profile Profile? @ignore\n}\nmodel Profile {\n  id String @id\n  userId String @unique\n  user User @relation(fields: [userId], references: [id])\n}",
        projection
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const models = result.value.domain.namespaces[NS]!.models as unknown as Record<string, TestContractModel>;
      expect(models["User"]!.relations).toEqual({});
      expect(Object.keys(models["Profile"]!.relations)).toEqual(["user"]);
    });

    it("removes the singular backrelation of an @ignore one-to-one owner", () => {
      const result = interpret(
        "model User {\n  id String @id\n  profile Profile?\n}\nmodel Profile {\n  id String @id\n  userId String @unique\n  user User @relation(fields: [userId], references: [id]) @ignore\n}",
        projection
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const models = result.value.domain.namespaces[NS]!.models as unknown as Record<string, TestContractModel>;
      expect(models["User"]!.relations).toEqual({});
      expect(models["Profile"]!.relations).toEqual({});
      expect(Object.keys(models["Profile"]!.fields)).toEqual(["id", "userId"]);
    });

    it("treats an empty relation name as no name when it decides what @ignore removes", () => {
      const result = interpret(
        'model User {\n  id String @id\n  posts Post[]\n}\nmodel Post {\n  id String @id\n  authorId String\n  author User @relation("", fields: [authorId], references: [id]) @ignore\n}',
        projection
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const models = result.value.domain.namespaces[NS]!.models as unknown as Record<string, TestContractModel>;
      expect(models["User"]!.relations).toEqual({});
      expect(models["Post"]!.relations).toEqual({});
    });

    it.each(["", " @ignore"])("pairs a named owner with an unnamed backrelation (owner suffix: %j)", (ignore) => {
      const result = interpret(
        `model User {
  id String @id
  posts Post[]
}
model Post {
  id String @id
  authorId String
  author User @relation("Authored", fields: [authorId], references: [id])${ignore}
}`,
        projection
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const models = result.value.domain.namespaces[NS]!.models as unknown as Record<string, TestContractModel>;
      if (ignore) {
        expect(models["User"]!.relations).toEqual({});
        expect(models["Post"]!.relations).toEqual({});
        expect(Object.keys(models["Post"]!.fields)).toContain("authorId");
      } else {
        expect(models["User"]!.relations["posts"]).toMatchObject({
          cardinality: "1:N",
          on: { targetFields: ["authorId"] },
        });
        expect(Object.keys(models["Post"]!.relations)).toEqual(["author"]);
      }
    });

    it("leaves an @@ignore model with relations out, keeping the foreign key of the other side", () => {
      const result = interpret(
        "model User {\n  id String @id\n  legacy Legacy[]\n}\nmodel Legacy {\n  id String @id\n  userId String\n  user User @relation(fields: [userId], references: [id])\n  @@ignore\n}\nmodel Post {\n  id String @id\n  legacyId String\n  legacy Legacy @relation(fields: [legacyId], references: [id])\n}",
        projection
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const models = result.value.domain.namespaces[NS]!.models as unknown as Record<string, TestContractModel>;
      expect(Object.keys(models).sort()).toEqual(["Post", "User"]);
      expect(Object.keys(models["Post"]!.fields)).toEqual(["id", "legacyId"]);
      expect(models["Post"]!.relations).toEqual({});
      expect(models["User"]!.relations).toEqual({});
      expect(Object.keys(result.value.storage.stores).sort()).toEqual(["post", "user"]);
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
      [syntax("ignore", tooMany), syntax("ignore", tooMany)],
    ],
    [
      "a @@idb.exclude with arguments on an @@ignore model",
      `${ignored}\n  ${excluded}(1)`,
      "s String @ignore(1)",
      [syntax("idb.exclude", tooMany), syntax("ignore", tooMany)],
    ],
    [
      "a second @@ignore on an excluded model",
      `${ignored}\n  ${ignored}\n  ${excluded}`,
      "s String @ignore(1)",
      [["PSL_DUPLICATE_ATTRIBUTE", '`@@ignore` declared more than once on model "Item".'], syntax("ignore", tooMany)],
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
      [syntax("ignore", tooMany), intDefault],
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
      [syntax("idb.exclude", tooMany), intDefault],
    ],
  ])("reports %s the same in both projections", (_, modelAttributes, field, expected) => {
    const schema = `model Item {\n  id String @id\n  ${field}\n  ${modelAttributes}\n}`;
    expect(diagnostics(schema, "full")).toEqual(expected);
    expect(diagnostics(schema, "client")).toEqual(expected);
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
