import { autoincrement, gen, now } from "../src/exports/contract-ts";
import type { DefineContractInput, EnumDefs } from "../src/exports/contract-ts";

/** Model and enum declarations shared with the current TypeScript authoring API. */
export type AuthoringTsInput = Omit<DefineContractInput<EnumDefs>, "family" | "target">;

/** Paired inputs record each surface independently, including unsupported declarations. */
export type AuthoringScenario = {
  name: string;
  psl: string;
  ts: AuthoringTsInput;
  /** Also record client projection where exclusion can change the result. */
  clientProjection?: boolean;
  /** Why the surfaces intentionally build different results. The parity suite asserts they still differ. */
  divergence?: string;
};

// Casts below deliberately exercise declarations outside the TS type system.
export const authoringScenarios: AuthoringScenario[] = [
  {
    name: "singular backrelations",
    psl: `
      model User {
        id      String   @id
        email   String   @unique
        profile Profile?
        avatar  Avatar?  @relation("UserAvatar")
      }
      model Profile {
        id     String @id
        user   User   @relation(fields: [userId], references: [id], onDelete: Cascade)
        userId String @unique
      }
      model Avatar {
        id        String @id
        user      User   @relation("UserAvatar", fields: [userEmail], references: [email])
        userEmail String @unique
      }
    `,
    ts: {
      models: {
        User: {
          store: "user",
          key: "id",
          fields: { id: "String", email: "String" },
          indexes: { email_unique: { keyPath: "email", unique: true } },
          relations: {
            profile: { to: "Profile", cardinality: "1:1", on: { local: ["id"], target: ["userId"] } },
            avatar: { to: "Avatar", cardinality: "1:1", on: { local: ["email"], target: ["userEmail"] } },
          },
        },
        Profile: {
          store: "profile",
          key: "id",
          fields: { id: "String", userId: "String" },
          indexes: { userId: { keyPath: "userId", unique: true } },
          relations: {
            user: { to: "User", cardinality: "N:1", on: { local: ["userId"], target: ["id"] }, onDelete: "cascade" },
          },
        },
        Avatar: {
          store: "avatar",
          key: "id",
          fields: { id: "String", userEmail: "String" },
          indexes: { userEmail: { keyPath: "userEmail", unique: true } },
          relations: {
            user: { to: "User", cardinality: "N:1", on: { local: ["userEmail"], target: ["email"] } },
          },
        },
      },
    },
  },
  {
    name: "singular backrelation refusals",
    psl: `
      model User {
        id      String   @id
        profile Profile
        avatar  Avatar?
      }
      model Profile {
        id     String @id
        userId String @unique
        user   User   @relation(fields: [userId], references: [id])
      }
      model Avatar {
        id     String @id
        userId String
        user   User   @relation(fields: [userId], references: [id])
      }
    `,
    ts: {
      models: {
        User: {
          store: "user",
          key: "id",
          fields: { id: "String" },
          relations: {
            // @ts-expect-error The types allow only an optional 1:1; untyped callers still reach the validator.
            profile: { to: "Profile", cardinality: "1:1", on: { local: ["id"], target: ["userId"] }, nullable: false },
            avatar: { to: "Avatar", cardinality: "1:1", on: { local: ["id"], target: ["userId"] } },
          },
        },
        Profile: {
          store: "profile",
          key: "id",
          fields: { id: "String", userId: "String" },
          indexes: { userId: { keyPath: "userId", unique: true } },
          relations: { user: { to: "User", cardinality: "N:1", on: { local: ["userId"], target: ["id"] } } },
        },
        Avatar: {
          store: "avatar",
          key: "id",
          fields: { id: "String", userId: "String" },
          relations: { user: { to: "User", cardinality: "N:1", on: { local: ["userId"], target: ["id"] } } },
        },
      },
    },
  },
  {
    name: "one-to-one without a foreign-key side",
    psl: `
      model User {
        id      String   @id
        profile Profile?
      }
      model Profile {
        id     String @id
        userId String @unique
      }
    `,
    ts: {
      models: {
        User: {
          store: "user",
          key: "id",
          fields: { id: "String" },
          relations: { profile: { to: "Profile", cardinality: "1:1", on: { local: ["id"], target: ["userId"] } } },
        },
        Profile: {
          store: "profile",
          key: "id",
          fields: { id: "String", userId: "String" },
          indexes: { userId: { keyPath: "userId", unique: true } },
        },
      },
    },
  },
  {
    name: "one-to-many without a foreign-key side",
    psl: `
      model User {
        id    String @id
        posts Post[]
      }
      model Post {
        id       String @id
        authorId String
      }
    `,
    ts: {
      models: {
        User: {
          store: "user",
          key: "id",
          fields: { id: "String" },
          relations: { posts: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["authorId"] } } },
        },
        Post: { store: "post", key: "id", fields: { id: "String", authorId: "String" } },
      },
    },
  },
  {
    name: "two models share a store name",
    psl: `
      model Todo {
        id String @id
      }
      model todo {
        num Int @id
      }
    `,
    ts: {
      models: {
        Todo: { store: "todo", key: "id", fields: { id: "String" } },
        todo: { store: "todo", key: "num", fields: { num: "Int" } },
      },
    },
  },
  {
    name: "feature-complete (no defaults)",
    clientProjection: true,
    psl: `
      enum Role {
        USER
        ADMIN
      }
      model User {
        id    String @id
        email String @unique
        role  Role
        past  Role[]
        posts Post[]
        @@map("users")
      }
      model Post {
        id       String @id
        title    String
        authorId String
        author   User   @relation(fields: [authorId], references: [id], onDelete: Cascade)
        secret   String @idb.exclude
        @@index([title, authorId], name: "byTitleAuthor")
        @@map("posts")
      }
      model Audit {
        id     Int    @id
        postId String
        @@idb.exclude
        @@map("audits")
      }
    `,
    ts: {
      enums: { Role: ["USER", "ADMIN"] },
      models: {
        User: {
          store: "users",
          key: "id",
          fields: { id: "String", email: "String", role: "Role", past: "Role[]" },
          indexes: { email_unique: { keyPath: "email", unique: true } },
          relations: { posts: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["authorId"] } } },
        },
        Post: {
          store: "posts",
          key: "id",
          fields: { id: "String", title: "String", authorId: "String", secret: "String" },
          indexes: { byTitleAuthor: { keyPath: ["title", "authorId"] } },
          relations: {
            author: {
              to: "User",
              cardinality: "N:1",
              on: { local: ["authorId"], target: ["id"] },
              onDelete: "cascade",
            },
          },
          excludeFields: ["secret"],
        },
        Audit: { store: "audits", key: "id", fields: { id: "Int", postId: "String" }, exclude: true },
      },
    },
  },
  {
    name: "implicit FK index (TS without explicit index)",
    psl: `
      model User {
        id    String @id
        posts Post[]
      }
      model Post {
        id       String @id
        authorId String
        author   User   @relation(fields: [authorId], references: [id])
      }
    `,
    ts: {
      models: {
        User: {
          store: "user",
          key: "id",
          fields: { id: "String" },
          relations: { posts: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["authorId"] } } },
        },
        Post: {
          store: "post",
          key: "id",
          fields: { id: "String", authorId: "String" },
          relations: { author: { to: "User", cardinality: "N:1", on: { local: ["authorId"], target: ["id"] } } },
        },
      },
    },
  },
  {
    name: "optional enum list",
    psl: `
      enum Role {
        USER
      }
      model User {
        id    String @id
        roles Role[]?
      }
    `,
    ts: {
      enums: { Role: ["USER"] },
      models: { User: { store: "user", key: "id", fields: { id: "String", roles: "Role[]?" as never } } },
    },
  },
  {
    name: "enum named like a scalar",
    psl: `
      enum String {
        A
      }
      model User {
        id Int @id
      }
    `,
    ts: { enums: { String: ["A"] }, models: { User: { store: "user", key: "id", fields: { id: "Int" } } } },
  },
  {
    name: "scalar list",
    psl: `
      model User {
        id   String   @id
        tags String[]
      }
    `,
    ts: { models: { User: { store: "user", key: "id", fields: { id: "String", tags: "String[]" } } } },
  },
  {
    name: "nonempty list defaults",
    psl: `
      enum Role {
        USER
        ADMIN
      }
      model User {
        id     String    @id
        tags   String[]  @default(["new", "unverified"])
        scores Decimal[] @default([1.10])
        roles  Role[]    @default([USER])
      }
    `,
    ts: {
      enums: { Role: ["USER", "ADMIN"] },
      models: {
        User: {
          store: "user",
          key: "id",
          fields: { id: "String", tags: "String[]", scores: "Decimal[]", roles: "Role[]" },
          defaults: { tags: ["new", "unverified"], scores: ["1.10"], roles: ["USER"] },
        },
      },
    },
  },
  {
    name: "enum named like an Object.prototype key",
    divergence: "The TS API keeps rejecting an enum named like an inherited object key.",
    psl: `
      enum constructor {
        A
      }
      model User {
        id String @id
        c  constructor
      }
    `,
    ts: {
      enums: { constructor: ["A"] },
      models: { User: { store: "user", key: "id", fields: { id: "String", c: "constructor" as never } } },
    },
  },
  {
    name: "enum list as @id",
    psl: `
      enum Role {
        A
      }
      model User {
        roles Role[] @id
      }
    `,
    ts: { enums: { Role: ["A"] }, models: { User: { store: "user", key: "roles", fields: { roles: "Role[]" } } } },
  },
  {
    name: "enum with mapped values and a default",
    divergence: "The TS API declares enums as plain member lists and has no mapped values.",
    psl: `
      enum Status {
        ACTIVE = "active"
        INACTIVE = "inactive"
      }
      model Item {
        id     String @id
        status Status @default(ACTIVE)
      }
    `,
    ts: {
      // Mapped enum declarations are not supported by the current TS API.
      enums: { Status: { ACTIVE: "active", INACTIVE: "inactive" } as never },
      models: {
        Item: {
          store: "item",
          key: "id",
          fields: { id: "String", status: "Status" },
          fieldDefaults: { status: "active" },
        },
      },
    },
  },
  {
    name: "generated defaults",
    psl: `
      model Doc {
        id String   @id @onCreate(uuid())
        v7 String   @onCreate(uuid(7))
        at DateTime @default(now())
        c  String   @onCreate(cuid(2))
      }
    `,
    ts: {
      models: {
        Doc: {
          store: "doc",
          key: "id",
          fields: { id: "String", v7: "String", at: "DateTime", c: "String" },
          defaults: {
            id: { onCreate: gen.uuid() },
            v7: { onCreate: gen.uuid(7) },
            at: now(),
            c: { onCreate: gen.cuid(2) },
          },
        },
      },
    },
  },
  {
    name: "autoincrement key",
    psl: `
      model Seq {
        id   Int    @id @default(autoincrement())
        name String
      }
    `,
    ts: {
      models: {
        Seq: {
          store: "seq",
          key: "id",
          fields: { id: "Int", name: "String" },
          defaults: { id: autoincrement() },
        },
      },
    },
  },
  {
    name: "update timestamp",
    psl: `
      model Row {
        id String   @id
        t  DateTime @onCreate(now()) @onUpdate(now())
      }
    `,
    ts: {
      models: {
        Row: {
          store: "row",
          key: "id",
          fields: { id: "String", t: "DateTime" },
          defaults: { t: { onCreate: gen.now(), onUpdate: gen.now() } },
        },
      },
    },
  },
  {
    name: "literal defaults",
    psl: `
      model Row {
        id   String  @id
        name String  @default("x")
        n    Int     @default(3)
        b    Boolean @default(true)
      }
    `,
    ts: {
      models: {
        Row: {
          store: "row",
          key: "id",
          fields: { id: "String", name: "String", n: "Int", b: "Boolean" },
          defaults: { name: "x", n: 3, b: true },
        },
      },
    },
  },
  {
    name: "relation to excluded model",
    clientProjection: true,
    psl: `
      model User {
        id    String @id
        posts Post[]
        @@idb.exclude
      }
      model Post {
        id       String @id
        authorId String
        author   User   @relation(fields: [authorId], references: [id])
      }
    `,
    ts: {
      models: {
        User: {
          store: "user",
          key: "id",
          fields: { id: "String" },
          relations: { posts: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["authorId"] } } },
          exclude: true,
        },
        Post: {
          store: "post",
          key: "id",
          fields: { id: "String", authorId: "String" },
          relations: {
            author: { to: "User", cardinality: "N:1", on: { local: ["authorId"], target: ["id"] } },
          },
        },
      },
    },
  },
  {
    name: "all scalar codecs and nullable fields",
    psl: `
      model Scalar {
        id String @id
        text String
        integer Int
        float Float
        boolean Boolean
        date DateTime
        bigint BigInt
        decimal Decimal
        json Json
        bytes Bytes
        optionalText String?
        optionalInteger Int?
        optionalFloat Float?
        optionalBoolean Boolean?
        optionalDate DateTime?
        optionalBigint BigInt?
        optionalDecimal Decimal?
        optionalJson Json?
        optionalBytes Bytes?
      }
    `,
    ts: {
      models: {
        Scalar: {
          store: "scalar",
          key: "id",
          fields: {
            id: "String",
            text: "String",
            integer: "Int",
            float: "Float",
            boolean: "Boolean",
            date: "DateTime",
            bigint: "BigInt",
            decimal: "Decimal",
            json: "Json",
            bytes: "Bytes",
            optionalText: "String?",
            optionalInteger: "Int?",
            optionalFloat: "Float?",
            optionalBoolean: "Boolean?",
            optionalDate: "DateTime?",
            optionalBigint: "BigInt?",
            optionalDecimal: "Decimal?",
            optionalJson: "Json?",
            optionalBytes: "Bytes?",
          },
        },
      },
    },
  },
  {
    name: "optional enum and enum list",
    psl: `
      enum Role {
        USER
        ADMIN
      }
      model User {
        id String @id
        role Role?
        roles Role[]
      }
    `,
    ts: {
      enums: { Role: ["USER", "ADMIN"] },
      models: { User: { store: "user", key: "id", fields: { id: "String", role: "Role?", roles: "Role[]" } } },
    },
  },
  {
    name: "composite id unique and index",
    psl: `
      model Membership {
        teamId String
        userId String
        email String @unique
        role String
        @@id([teamId, userId])
        @@unique([teamId, email], name: "teamEmail")
        @@index([role, userId], name: "byRoleUser")
      }
    `,
    ts: {
      models: {
        Membership: {
          store: "membership",
          key: ["teamId", "userId"],
          fields: { teamId: "String", userId: "String", email: "String", role: "String" },
          indexes: {
            email_unique: { keyPath: "email", unique: true },
            teamEmail: { keyPath: ["teamId", "email"], unique: true },
            byRoleUser: { keyPath: ["role", "userId"] },
          },
        },
      },
    },
  },
  {
    name: "one-to-one with actions unique before relation",
    psl: `
      model User {
        id String @id
      }
      model Profile {
        id String @id
        userId String? @unique
        user User? @relation(fields: [userId], references: [id], onDelete: SetNull, onUpdate: Cascade)
      }
    `,
    ts: {
      models: {
        User: { store: "user", key: "id", fields: { id: "String" } },
        Profile: {
          store: "profile",
          key: "id",
          fields: { id: "String", userId: "String?" },
          indexes: { userId_unique: { keyPath: "userId", unique: true } },
          relations: {
            user: {
              to: "User",
              cardinality: "N:1",
              on: { local: ["userId"], target: ["id"] },
              onDelete: "setNull",
              onUpdate: "cascade",
            },
          },
        },
      },
    },
  },
  {
    name: "unique after relation",
    psl: `
      model User {
        id String @id
      }
      model Profile {
        id String @id
        user User @relation(fields: [userId], references: [id], onDelete: Restrict, onUpdate: NoAction)
        userId String @unique
      }
    `,
    ts: {
      models: {
        User: { store: "user", key: "id", fields: { id: "String" } },
        Profile: {
          store: "profile",
          key: "id",
          fields: { id: "String", userId: "String" },
          // PSL names the unique index after the field when `@unique` follows its `@relation`.
          indexes: { userId: { keyPath: "userId", unique: true } },
          relations: {
            user: {
              to: "User",
              cardinality: "N:1",
              on: { local: ["userId"], target: ["id"] },
              onDelete: "restrict",
              onUpdate: "noAction",
            },
          },
        },
      },
    },
  },
  {
    name: "self relation with actions",
    psl: `
      model Node {
        id String @id
        parentId String?
        parent Node? @relation("Tree", fields: [parentId], references: [id], onDelete: SetNull, onUpdate: Cascade)
        children Node[] @relation("Tree")
      }
    `,
    ts: {
      models: {
        Node: {
          store: "node",
          key: "id",
          fields: { id: "String", parentId: "String?" },
          relations: {
            parent: {
              to: "Node",
              cardinality: "N:1",
              on: { local: ["parentId"], target: ["id"] },
              onDelete: "setNull",
              onUpdate: "cascade",
            },
            children: { to: "Node", cardinality: "1:N", on: { local: ["id"], target: ["parentId"] } },
          },
        },
      },
    },
  },
  {
    name: "index with a name lost during contract emission",
    psl: `
      model User {
        id    String @id
        email String
        @@unique([email], name: "__proto__")
      }
    `,
    ts: {
      models: {
        User: {
          store: "user",
          key: "id",
          fields: { id: "String", email: "String" },
          indexes: { ["__proto__"]: { keyPath: "email", unique: true } },
        },
      },
    },
  },
  {
    name: "excluded fields with reserved names",
    clientProjection: true,
    psl: `
      model User {
        id String @id
        __proto__ String @idb.exclude
        _generated String @idb.exclude
      }
    `,
    ts: {
      models: {
        User: {
          store: "user",
          key: "id",
          fields: { id: "String", ["__proto__"]: "String", _generated: "String" },
          excludeFields: ["__proto__", "_generated"],
        },
      },
    },
  },
  {
    name: "index on unknown field",
    psl: `
      model User {
        id String @id
        @@index([unknown])
      }
    `,
    ts: {
      models: {
        User: { store: "user", key: "id", fields: { id: "String" }, indexes: { unknown: { keyPath: "unknown" } } },
      },
    },
  },
  {
    name: "relation references a non-unique field",
    psl: `
      model User {
        id    String @id
        email String
        posts Post[]
      }
      model Post {
        id          String @id
        authorEmail String
        author      User   @relation(fields: [authorEmail], references: [email])
      }
    `,
    ts: {
      models: {
        User: {
          store: "user",
          key: "id",
          fields: { id: "String", email: "String" },
          relations: { posts: { to: "Post", cardinality: "1:N", on: { local: ["email"], target: ["authorEmail"] } } },
        },
        Post: {
          store: "post",
          key: "id",
          fields: { id: "String", authorEmail: "String" },
          relations: { author: { to: "User", cardinality: "N:1", on: { local: ["authorEmail"], target: ["email"] } } },
        },
      },
    },
  },
  {
    name: "Decimal in keys, unique indexes and relations",
    psl: `
      model Rate {
        amount  Decimal @id
        entries Entry[]
      }
      model Entry {
        region     String
        code       Decimal
        serial     Decimal @unique
        rateAmount Decimal
        rate       Rate    @relation(fields: [rateAmount], references: [amount])

        @@id([region, code])
        @@unique([region, serial])
      }
    `,
    ts: {
      models: {
        Rate: {
          store: "rate",
          key: "amount",
          fields: { amount: "Decimal" },
          relations: {
            entries: { to: "Entry", cardinality: "1:N", on: { local: ["amount"], target: ["rateAmount"] } },
          },
        },
        Entry: {
          store: "entry",
          key: ["region", "code"],
          fields: { region: "String", code: "Decimal", serial: "Decimal", rateAmount: "Decimal" },
          indexes: {
            region_serial_unique: { keyPath: ["region", "serial"], unique: true },
            serial_unique: { keyPath: "serial", unique: true },
          },
          relations: { rate: { to: "Rate", cardinality: "N:1", on: { local: ["rateAmount"], target: ["amount"] } } },
        },
      },
    },
  },
  {
    name: "to-one nullability and SetNull refusals",
    psl: `
      model User {
        id       String    @id
        posts    Post[]
        comments Comment[]
      }
      model Post {
        id       String  @id
        authorId String?
        author   User    @relation(fields: [authorId], references: [id])
      }
      model Comment {
        id       String @id
        authorId String
        author   User   @relation(fields: [authorId], references: [id], onDelete: SetNull)
      }
    `,
    ts: {
      models: {
        User: {
          store: "user",
          key: "id",
          fields: { id: "String" },
          relations: {
            posts: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["authorId"] } },
            comments: { to: "Comment", cardinality: "1:N", on: { local: ["id"], target: ["authorId"] } },
          },
        },
        Post: {
          store: "post",
          key: "id",
          fields: { id: "String", authorId: "String?" },
          relations: {
            author: { to: "User", cardinality: "N:1", on: { local: ["authorId"], target: ["id"] }, nullable: false },
          },
        },
        Comment: {
          store: "comment",
          key: "id",
          fields: { id: "String", authorId: "String" },
          relations: {
            author: {
              to: "User",
              cardinality: "N:1",
              on: { local: ["authorId"], target: ["id"] },
              onDelete: "setNull",
            },
          },
        },
      },
    },
  },
  {
    name: "id on unknown field",
    psl: `
      model User {
        name String
        @@id([unknown])
      }
    `,
    ts: { models: { User: { store: "user", key: ["unknown"], fields: { name: "String" } } } },
  },
  {
    name: "exclude back-relation list",
    clientProjection: true,
    psl: `
      model User {
        id String @id
        posts Post[] @idb.exclude
      }
      model Post {
        id String @id
        authorId String
        author User @relation(fields: [authorId], references: [id])
      }
    `,
    ts: {
      models: {
        User: {
          store: "user",
          key: "id",
          fields: { id: "String" },
          excludeFields: ["posts"],
          relations: { posts: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["authorId"] } } },
        },
        Post: {
          store: "post",
          key: "id",
          fields: { id: "String", authorId: "String" },
          relations: { author: { to: "User", cardinality: "N:1", on: { local: ["authorId"], target: ["id"] } } },
        },
      },
    },
  },
  {
    name: "optional update timestamp",
    psl: `
      model Row {
        id String     @id
        t  DateTime?  @onCreate(now()) @onUpdate(now())
      }
    `,
    ts: {
      models: {
        Row: {
          store: "row",
          key: "id",
          fields: { id: "String", t: "DateTime?" },
          defaults: { t: { onCreate: gen.now(), onUpdate: gen.now() } },
        },
      },
    },
  },
  {
    name: "excluded foreign-key scalar",
    clientProjection: true,
    psl: `
      model User {
        id String @id
        posts Post[]
      }
      model Post {
        id String @id
        authorId String @idb.exclude
        author User @relation(fields: [authorId], references: [id])
      }
    `,
    ts: {
      models: {
        User: {
          store: "user",
          key: "id",
          fields: { id: "String" },
          relations: { posts: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["authorId"] } } },
        },
        Post: {
          store: "post",
          key: "id",
          fields: { id: "String", authorId: "String" },
          excludeFields: ["authorId"],
          relations: { author: { to: "User", cardinality: "N:1", on: { local: ["authorId"], target: ["id"] } } },
        },
      },
    },
  },
  {
    name: "excluded relation field",
    clientProjection: true,
    psl: `
      model User {
        id String @id
        posts Post[]
      }
      model Post {
        id String @id
        authorId String
        author User @relation(fields: [authorId], references: [id]) @idb.exclude
      }
    `,
    ts: {
      models: {
        User: {
          store: "user",
          key: "id",
          fields: { id: "String" },
          relations: { posts: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["authorId"] } } },
        },
        Post: {
          store: "post",
          key: "id",
          fields: { id: "String", authorId: "String" },
          excludeFields: ["author"],
          relations: { author: { to: "User", cardinality: "N:1", on: { local: ["authorId"], target: ["id"] } } },
        },
      },
    },
  },
  {
    name: "unknown field type",
    psl: `
      model User {
        id String @id
        role MissingRole
      }
    `,
    ts: { models: { User: { store: "user", key: "id", fields: { id: "String", role: "MissingRole" } } } },
  },
  {
    name: "missing primary key",
    psl: `
      model User {
        name String
      }
    `,
    ts: { models: { User: { store: "user", key: [], fields: { name: "String" } } } },
  },
  {
    name: "decimal defaults keep their digits",
    psl: `
      model Price {
        id     String  @id
        exact  Decimal @default(1234567890123456789.123)
        simple Decimal @default(1.5)
        signed Decimal @default(-0.10)
      }
    `,
    ts: {
      models: {
        Price: {
          store: "price",
          key: "id",
          fields: { id: "String", exact: "Decimal", simple: "Decimal", signed: "Decimal" },
          defaults: { exact: "1234567890123456789.123", simple: 1.5, signed: "-0.10" },
        },
      },
    },
  },
];
