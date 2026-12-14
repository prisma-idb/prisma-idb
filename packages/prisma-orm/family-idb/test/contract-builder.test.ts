import { UNBOUND_DOMAIN_NAMESPACE_ID, domainModelsAtDefaultNamespace } from "@prisma/orm-framework/contract/types";
import type { MockInstance } from "vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IndexDef, ModelDef, RelationDef } from "../src/core/contract-builder";
import { defineContract } from "../src/core/contract-builder";
import { IdbContractError } from "../src/core/contract-error";
import { autoincrement, now } from "../src/core/field-defaults";
import { gen } from "../src/core/generator-functions";
import { expectTypechecks } from "./_typecheck";
import idbFamilyPack from "../src/exports/pack";
import idbTargetPack from "@prisma-idb/target-idb/pack";

let warnSpy: MockInstance<(...args: unknown[]) => void>;

beforeEach(() => {
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  warnSpy.mockRestore();
});

describe("defineContract — enums", () => {
  it("builds domain enums and enum-typed fields, including optional and list fields", () => {
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      enums: { Role: ["USER", "ADMIN"] },
      models: {
        User: {
          store: "users",
          key: "id",
          fields: { id: "String", role: "Role", invitedAs: "Role?", previousRoles: "Role[]" },
          fieldDefaults: { role: "USER" },
        },
      },
    });

    const ns = contract.domain.namespaces[UNBOUND_DOMAIN_NAMESPACE_ID]!;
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
      valueSet: {
        plane: "domain",
        entityKind: "enum",
        namespaceId: UNBOUND_DOMAIN_NAMESPACE_ID,
        entityName: "Role",
      },
    });
    expect(ns.models["User"]!.fields["invitedAs"]).toMatchObject({ nullable: true });
    expect(ns.models["User"]!.fields["previousRoles"]).toMatchObject({ many: { elementNullable: false } });
  });

  it("validates enum declarations and enum field defaults", () => {
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        enums: { Role: ["USER", "ADMIN"] },
        models: {
          User: {
            store: "users",
            key: "id",
            fields: { id: "String", role: "Role" },
            fieldDefaults: { role: "OWNER" },
          },
        },
      })
    ).toThrow(/not a declared value of enum "Role"/);
  });

  it("rejects a default on an enum list even when the value is an enum member", () => {
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        enums: { Role: ["USER", "ADMIN"] },
        models: {
          User: {
            store: "users",
            key: "id",
            fields: { id: "String", previousRoles: "Role[]" },
            fieldDefaults: { previousRoles: "USER" },
          },
        },
      })
    ).toThrow(/fieldDefaults holds only scalar values/);
  });

  it("accepts scalar lists and rejects optional lists", () => {
    const build = (spec: string) => () =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        enums: { Role: ["USER", "ADMIN"] },
        // Cast: an untyped caller can pass specs the `FieldSpec` type rejects.
        models: { User: { store: "users", key: "id", fields: { id: "String", tags: spec as "String" } } },
      });

    expect(build("String[]")).not.toThrow();
    expect(build("Json[]")).not.toThrow();
    expect(build("Role[]?")).toThrow(/A list field cannot be optional/);
    expect(build("Role[]")).not.toThrow();
  });
});

describe("defineContract — @idb.exclude projection (ADR 012)", () => {
  it("ignores exclude/excludeFields entirely in full projection (default)", () => {
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: {
          store: "users",
          key: "id",
          fields: { id: "String", name: "String", passwordHash: "String" },
          excludeFields: ["passwordHash"],
        },
        AuditLog: {
          store: "auditLog",
          key: "id",
          fields: { id: "String" },
          exclude: true,
        },
      },
    });

    const models = domainModelsAtDefaultNamespace(contract.domain) as Record<string, { fields: object }>;
    expect(models).toHaveProperty("User");
    expect(models).toHaveProperty("AuditLog");
    expect(models["User"]!.fields).toHaveProperty("passwordHash");
  });

  it("drops excludeFields entries in client projection", () => {
    const contract = defineContract(
      {
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          User: {
            store: "users",
            key: "id",
            fields: { id: "String", name: "String", passwordHash: "String" },
            excludeFields: ["passwordHash"],
          },
        },
      },
      { projection: "client" }
    );

    const models = domainModelsAtDefaultNamespace(contract.domain) as Record<string, { fields: object }>;
    expect(models["User"]!.fields).toHaveProperty("name");
    expect(models["User"]!.fields).not.toHaveProperty("passwordHash");
  });

  it("drops exclude: true models in client projection", () => {
    const contract = defineContract(
      {
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          User: { store: "users", key: "id", fields: { id: "String" } },
          AuditLog: { store: "auditLog", key: "id", fields: { id: "String" }, exclude: true },
        },
      },
      { projection: "client" }
    );

    const models = domainModelsAtDefaultNamespace(contract.domain) as Record<string, unknown>;
    expect(models).toHaveProperty("User");
    expect(models).not.toHaveProperty("AuditLog");
    expect(contract.storage.stores).not.toHaveProperty("auditLog");
    expect(contract.roots).not.toHaveProperty("auditLog");
  });

  it("throws when excluding the model's own key field", () => {
    expect(() =>
      defineContract(
        {
          family: idbFamilyPack,
          target: idbTargetPack,
          models: {
            User: { store: "users", key: "id", fields: { id: "String" }, excludeFields: ["id"] },
          },
        },
        { projection: "client" }
      )
    ).toThrow(/excludes its own key field/);
  });

  it("throws when an index references an excluded field", () => {
    expect(() =>
      defineContract(
        {
          family: idbFamilyPack,
          target: idbTargetPack,
          models: {
            User: {
              store: "users",
              key: "id",
              fields: { id: "String", email: "String" },
              indexes: { byEmail: { keyPath: "email", unique: true } },
              excludeFields: ["email"],
            },
          },
        },
        { projection: "client" }
      )
    ).toThrow(/references excluded field/);
  });

  it("throws when excluding a scalar field that backs a relation's FK", () => {
    expect(() =>
      defineContract(
        {
          family: idbFamilyPack,
          target: idbTargetPack,
          models: {
            User: { store: "users", key: "id", fields: { id: "String" } },
            Post: {
              store: "posts",
              key: "id",
              fields: { id: "String", userId: "String" },
              excludeFields: ["userId"],
              relations: {
                user: { to: "User", cardinality: "N:1", on: { local: ["userId"], target: ["id"] } },
              },
            },
          },
        },
        { projection: "client" }
      )
    ).toThrow(/cannot be excluded independently/);
  });

  it("throws when a relation references an excluded unique field on the target model", () => {
    expect(() =>
      defineContract(
        {
          family: idbFamilyPack,
          target: idbTargetPack,
          models: {
            User: {
              store: "users",
              key: "id",
              fields: { id: "String", email: "String" },
              excludeFields: ["email"],
            },
            Post: {
              store: "posts",
              key: "id",
              fields: { id: "String", userEmail: "String" },
              relations: {
                user: { to: "User", cardinality: "N:1", on: { local: ["userEmail"], target: ["email"] } },
              },
            },
          },
        },
        { projection: "client" }
      )
    ).toThrow(/references excluded field/);
  });

  it("throws when excludeFields references a field not declared on the model", () => {
    expect(() =>
      defineContract(
        {
          family: idbFamilyPack,
          target: idbTargetPack,
          models: {
            User: { store: "users", key: "id", fields: { id: "String" }, excludeFields: ["typoField"] },
          },
        },
        { projection: "client" }
      )
    ).toThrow(/unknown field/);
  });

  it("excludes a self-contained model with no relations cleanly", () => {
    const contract = defineContract(
      {
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          User: { store: "users", key: "id", fields: { id: "String" } },
          AuditLog: {
            store: "auditLog",
            key: "id",
            fields: { id: "String", action: "String" },
            exclude: true,
          },
        },
      },
      { projection: "client" }
    );

    expect(Object.keys(contract.storage.stores)).toEqual(["users"]);
  });
});

describe("defineContract — to-one relation nullability", () => {
  it("derives nullable from the local FK fields and accepts an agreeing declaration", () => {
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: {
          store: "users",
          key: "id",
          fields: { id: "String" },
          relations: {
            posts: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["authorId"] } },
          },
        },
        Post: {
          store: "posts",
          key: "id",
          fields: { id: "String", authorId: "String", editorId: "String?", reviewerId: "String?" },
          relations: {
            author: { to: "User", cardinality: "N:1", on: { local: ["authorId"], target: ["id"] } },
            editor: { to: "User", cardinality: "N:1", on: { local: ["editorId"], target: ["id"] } },
            reviewer: { to: "User", cardinality: "N:1", on: { local: ["reviewerId"], target: ["id"] }, nullable: true },
          },
        },
      },
    });

    const models = domainModelsAtDefaultNamespace(contract.domain) as Record<
      string,
      { relations: Record<string, object> }
    >;
    expect(models["Post"]!.relations["author"]).toMatchObject({ nullable: false });
    expect(models["Post"]!.relations["editor"]).toMatchObject({ nullable: true });
    expect(models["Post"]!.relations["reviewer"]).toMatchObject({ nullable: true });
    expect(models["User"]!.relations["posts"]).not.toHaveProperty("nullable");
  });
});

describe("defineContract — enums in the client projection", () => {
  const input = {
    family: idbFamilyPack,
    target: idbTargetPack,
    enums: { Role: ["USER", "ADMIN"], Secret: ["A", "B"], Audit: ["X"] },
    models: {
      User: {
        store: "users",
        key: "id",
        fields: { id: "String", role: "Role", secret: "Secret" },
        excludeFields: ["secret"],
      },
      AuditLog: { store: "auditLog", key: "id", fields: { id: "String", kind: "Audit" }, exclude: true },
    },
  } as const;
  const enumNames = (c: ReturnType<typeof defineContract>) =>
    Object.keys(c.domain.namespaces[UNBOUND_DOMAIN_NAMESPACE_ID]?.enum ?? {}).sort();

  it("keeps every enum in the full projection", () => {
    expect(enumNames(defineContract(input))).toEqual(["Audit", "Role", "Secret"]);
  });

  it("drops enums used only by excluded fields or models in the client projection", () => {
    expect(enumNames(defineContract(input, { projection: "client" }))).toEqual(["Role"]);
  });

  it("still validates an enum that only excluded fields use", () => {
    expect(() => defineContract({ ...input, enums: { ...input.enums, Secret: [] } }, { projection: "client" })).toThrow(
      /Enum "Secret" must declare at least one member/
    );
  });
});

describe("defineContract — FK projection cascade (ADR 013)", () => {
  it("drops a required N:1 relation to an excluded model, keeping the model and its FK scalar field", () => {
    const contract = defineContract(
      {
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          User: { store: "users", key: "id", fields: { id: "String" }, exclude: true },
          Post: {
            store: "posts",
            key: "id",
            fields: { id: "String", userId: "String" },
            relations: {
              user: { to: "User", cardinality: "N:1", on: { local: ["userId"], target: ["id"] } },
            },
          },
        },
      },
      { projection: "client" }
    );

    expect(Object.keys(contract.storage.stores)).toEqual(["posts"]);
    const models = domainModelsAtDefaultNamespace(contract.domain) as Record<
      string,
      { fields: object; relations: object }
    >;
    expect(models).not.toHaveProperty("User");
    expect(models).toHaveProperty("Post");
    expect(models["Post"]!.relations).not.toHaveProperty("user");
    // The orphaned FK scalar field is kept, per ADR 013, even though it was required.
    expect(models["Post"]!.fields).toHaveProperty("userId");

    const warnings = warnSpy.mock.calls.map((call) => String(call[0]));
    expect(warnings.some((w) => w.includes('"Post.user"') && w.includes("excluded"))).toBe(true);
  });

  it("does not cascade through a chain of required relations — only the directly-excluded model's relation is dropped", () => {
    const contract = defineContract(
      {
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          C: { store: "c", key: "id", fields: { id: "String" }, exclude: true },
          B: {
            store: "b",
            key: "id",
            fields: { id: "String", cId: "String" },
            relations: { c: { to: "C", cardinality: "N:1", on: { local: ["cId"], target: ["id"] } } },
          },
          A: {
            store: "a",
            key: "id",
            fields: { id: "String", bId: "String" },
            relations: { b: { to: "B", cardinality: "N:1", on: { local: ["bId"], target: ["id"] } } },
          },
        },
      },
      { projection: "client" }
    );

    // B and A both survive — only C (the explicitly excluded model) is gone.
    // A's relation to B is untouched since B was never excluded.
    expect(Object.keys(contract.storage.stores).sort()).toEqual(["a", "b"]);
    const models = domainModelsAtDefaultNamespace(contract.domain) as Record<string, { relations: object }>;
    expect(models["B"]!.relations).not.toHaveProperty("c");
    expect(models["A"]!.relations).toHaveProperty("b");
  });

  it("keeps a required N:1 relation whose target survives", () => {
    const contract = defineContract(
      {
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          User: { store: "users", key: "id", fields: { id: "String" } },
          Post: {
            store: "posts",
            key: "id",
            fields: { id: "String", userId: "String" },
            relations: {
              user: { to: "User", cardinality: "N:1", on: { local: ["userId"], target: ["id"] } },
            },
          },
        },
      },
      { projection: "client" }
    );

    const models = domainModelsAtDefaultNamespace(contract.domain) as Record<string, { relations: object }>;
    expect(models["Post"]!.relations).toHaveProperty("user");
  });
});

describe("defineContract — IDB valid-key type validation (ADR 016)", () => {
  it("throws when the key field is Boolean", () => {
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: { Flag: { store: "flags", key: "active", fields: { active: "Boolean" } } },
      })
    ).toThrow(/cannot use as a key/);
  });

  it("throws when the key field is BigInt", () => {
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: { Counter: { store: "counters", key: "n", fields: { n: "BigInt" } } },
      })
    ).toThrow(/cannot use as a key/);
  });

  it("throws when the key field is Json", () => {
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: { Blob: { store: "blobs", key: "data", fields: { data: "Json" } } },
      })
    ).toThrow(/cannot use as a key/);
  });

  it("throws when the key field is nullable", () => {
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: { User: { store: "users", key: "id", fields: { id: "String?" } } },
      })
    ).toThrow(/nullable/);
  });

  it("throws when the key field is not declared in fields", () => {
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: { User: { store: "users", key: "id", fields: { name: "String" } } },
      })
    ).toThrow(/not declared/);
  });

  it("throws when a @@unique-equivalent index is keyed on a Boolean field", () => {
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          OutboxEvent: {
            store: "outbox",
            key: "id",
            fields: { id: "String", synced: "Boolean" },
            indexes: { bySynced: { keyPath: "synced" } },
          },
        },
      })
    ).toThrow(/cannot use as an index key/);
  });

  it("throws when an index is keyed on a field not declared in fields", () => {
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          User: {
            store: "users",
            key: "id",
            fields: { id: "String" },
            indexes: { byEmail: { keyPath: "email" } },
          },
        },
      })
    ).toThrow(/not declared/);
  });

  it("accepts String, Int, Float, DateTime, Decimal, and Bytes as key or index types", () => {
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          Types: {
            store: "types",
            key: "id",
            fields: {
              id: "String",
              n: "Int",
              f: "Float",
              d: "DateTime",
              dec: "Decimal",
              b: "Bytes",
            },
            indexes: {
              byN: { keyPath: "n" },
              byF: { keyPath: "f" },
              byD: { keyPath: "d" },
              byDec: { keyPath: "dec" },
              byB: { keyPath: "b" },
            },
          },
        },
      })
    ).not.toThrow();
  });

  it("does not validate multiEntry index key types (array-element validity isn't statically knowable here)", () => {
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          Post: {
            store: "posts",
            key: "id",
            fields: { id: "String", tags: "Json" },
            indexes: { byTags: { keyPath: "tags", multiEntry: true } },
          },
        },
      })
    ).not.toThrow();
  });
});

describe("defineContract — compound primary keys and indexes", () => {
  it("accepts a compound key as an ordered array", () => {
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        Membership: {
          store: "memberships",
          key: ["orgId", "userId"],
          fields: { orgId: "String", userId: "String", role: "String" },
        },
      },
    });
    expect(contract.storage.stores["memberships"]).toMatchObject({ keyPath: ["orgId", "userId"] });
  });

  it("preserves declaration order for a compound key (order-sensitive)", () => {
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        Membership: {
          store: "memberships",
          key: ["userId", "orgId"],
          fields: { orgId: "String", userId: "String" },
        },
      },
    });
    expect(contract.storage.stores["memberships"]).toMatchObject({ keyPath: ["userId", "orgId"] });
  });

  it("throws when a compound key names a field not declared in fields", () => {
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          Membership: {
            store: "memberships",
            key: ["orgId", "userId"],
            fields: { orgId: "String" },
          },
        },
      })
    ).toThrow(/not declared in "fields"/);
  });

  it("throws when a compound key repeats a field", () => {
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          Membership: {
            store: "memberships",
            key: ["orgId", "orgId"],
            fields: { orgId: "String" },
          },
        },
      })
    ).toThrow(/repeats a field name/);
  });

  it("throws when a compound key member is nullable", () => {
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          Membership: {
            store: "memberships",
            key: ["orgId", "userId"],
            fields: { orgId: "String", userId: "String?" },
          },
        },
      })
    ).toThrow(/nullable/);
  });

  it("throws when a compound key member has an IDB-invalid key type", () => {
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          Membership: {
            store: "memberships",
            key: ["orgId", "active"],
            fields: { orgId: "String", active: "Boolean" },
          },
        },
      })
    ).toThrow(/cannot use as a key/);
  });

  it("accepts a compound (multi-field) index", () => {
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        Membership: {
          store: "memberships",
          key: "id",
          fields: { id: "String", userId: "String", effectiveFrom: "DateTime" },
          indexes: { byUserEffective: { keyPath: ["userId", "effectiveFrom"], unique: true } },
        },
      },
    });
    expect(contract.storage.stores["memberships"]!.indexes!["byUserEffective"]).toMatchObject({
      keyPath: ["userId", "effectiveFrom"],
      unique: true,
    });
  });

  it("throws when a compound index names a field not declared in fields", () => {
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          Membership: {
            store: "memberships",
            key: "id",
            fields: { id: "String", userId: "String" },
            indexes: { byUserEffective: { keyPath: ["userId", "effectiveFrom"] } },
          },
        },
      })
    ).toThrow(/not declared in "fields"/);
  });

  it("throws when a compound index repeats a field", () => {
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          Membership: {
            store: "memberships",
            key: "id",
            fields: { id: "String", userId: "String" },
            indexes: { dup: { keyPath: ["userId", "userId"] } },
          },
        },
      })
    ).toThrow(/repeats a field name/);
  });

  it("throws when a compound index member has an IDB-invalid key type", () => {
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          Membership: {
            store: "memberships",
            key: "id",
            fields: { id: "String", userId: "String", active: "Boolean" },
            indexes: { byUserActive: { keyPath: ["userId", "active"] } },
          },
        },
      })
    ).toThrow(/cannot use as an index key/);
  });

  it("throws when multiEntry is combined with a compound keyPath (InvalidAccessError per spec)", () => {
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          Post: {
            store: "posts",
            key: "id",
            fields: { id: "String", a: "String", b: "String" },
            indexes: { bad: { keyPath: ["a", "b"], multiEntry: true } },
          },
        },
      })
    ).toThrow(/multiEntry.*compound|compound.*multiEntry/);
  });

  it("throws when excluding a member field of a compound key", () => {
    expect(() =>
      defineContract(
        {
          family: idbFamilyPack,
          target: idbTargetPack,
          models: {
            Membership: {
              store: "memberships",
              key: ["orgId", "userId"],
              fields: { orgId: "String", userId: "String" },
              excludeFields: ["userId"],
            },
          },
        },
        { projection: "client" }
      )
    ).toThrow(/excludes its own key field "userId"/);
  });
});

describe("defineContract — onUpdate and fieldDefaults storage", () => {
  it("writes onUpdate into IdbModelStorage.relations alongside onDelete", () => {
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: {
          store: "users",
          key: "id",
          fields: { id: "String", name: "String" },
          relations: {
            posts: {
              to: "Post",
              cardinality: "1:N",
              on: { local: ["id"], target: ["authorId"] },
              onDelete: "cascade",
              onUpdate: "restrict",
            },
          },
        },
        Post: {
          store: "posts",
          key: "id",
          fields: { id: "String", authorId: "String" },
        },
      },
    });

    const userStorage = domainModelsAtDefaultNamespace(contract.domain)["User"]?.storage as {
      relations?: Record<string, { onDelete?: string; onUpdate?: string }>;
    };
    expect(userStorage.relations?.["posts"]).toEqual({ onDelete: "cascade", onUpdate: "restrict" });
  });

  it("writes fieldDefaults into IdbModelStorage", () => {
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        Post: {
          store: "posts",
          key: "id",
          fields: { id: "String", authorId: "String" },
          fieldDefaults: { authorId: "system" },
        },
      },
    });

    const postStorage = domainModelsAtDefaultNamespace(contract.domain)["Post"]?.storage as {
      fieldDefaults?: Record<string, unknown>;
    };
    expect(postStorage.fieldDefaults).toEqual({ authorId: "system" });
  });

  it("throws when fieldDefaults references an undeclared field", () => {
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          Post: {
            store: "posts",
            key: "id",
            fields: { id: "String", authorId: "String" },
            fieldDefaults: { typoField: "system" },
          },
        },
      })
    ).toThrow(/not declared in "fields"/);
  });

  it("throws when a fieldDefaults value's JS type doesn't match the field's declared type", () => {
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          Post: {
            store: "posts",
            key: "id",
            fields: { id: "String", authorId: "String", priority: "Int" },
            fieldDefaults: { priority: "high" as unknown as number },
          },
        },
      })
    ).toThrow(/JS type must match/);
  });
});

describe("defineContract — conflicting reciprocal relation actions", () => {
  it("throws when both sides of a relation declare onDelete", () => {
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          User: {
            store: "users",
            key: "id",
            fields: { id: "String", name: "String" },
            relations: {
              posts: {
                to: "Post",
                cardinality: "1:N",
                on: { local: ["id"], target: ["authorId"] },
                onDelete: "cascade",
              },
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
                onDelete: "restrict",
              },
            },
          },
        },
      })
    ).toThrow(/both declare "onDelete"/);
  });

  it("throws when both sides declare onUpdate", () => {
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          User: {
            store: "users",
            key: "id",
            fields: { id: "String" },
            relations: {
              posts: {
                to: "Post",
                cardinality: "1:N",
                on: { local: ["id"], target: ["authorId"] },
                onUpdate: "cascade",
              },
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
                onUpdate: "setNull",
              },
            },
          },
        },
      })
    ).toThrow(/both declare "onUpdate"/);
  });

  it("does not throw when only one side declares an action", () => {
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          User: {
            store: "users",
            key: "id",
            fields: { id: "String" },
            relations: {
              posts: {
                to: "Post",
                cardinality: "1:N",
                on: { local: ["id"], target: ["authorId"] },
                onDelete: "cascade",
              },
            },
          },
          Post: {
            store: "posts",
            key: "id",
            fields: { id: "String", authorId: "String" },
            relations: {
              author: { to: "User", cardinality: "N:1", on: { local: ["authorId"], target: ["id"] } },
            },
          },
        },
      })
    ).not.toThrow();
  });

  it("does not throw when the two sides declare different kinds (onDelete vs onUpdate)", () => {
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          User: {
            store: "users",
            key: "id",
            fields: { id: "String" },
            relations: {
              posts: {
                to: "Post",
                cardinality: "1:N",
                on: { local: ["id"], target: ["authorId"] },
                onDelete: "cascade",
              },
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
                onUpdate: "restrict",
              },
            },
          },
        },
      })
    ).not.toThrow();
  });

  it.each([
    [
      "required",
      "String?",
      false,
      "is required but a foreign-key field it joins on is optional. Make the relation optional or make every foreign-key field required",
    ],
    ["optional", "String", true, "is optional but every foreign-key field is required"],
  ] as const)(
    "rejects %s nullability on an owning one-to-one relation when its foreign key disagrees",
    (_, userId, nullable, message) => {
      expect(() =>
        defineContract({
          family: idbFamilyPack,
          target: idbTargetPack,
          models: {
            User: { store: "users", key: "id", fields: { id: "String" } },
            Profile: {
              store: "profiles",
              key: "id",
              fields: { id: "String", userId },
              indexes: { userId: { keyPath: "userId", unique: true } },
              relations: {
                user: { to: "User", cardinality: "1:1", on: { local: ["userId"], target: ["id"] }, nullable },
              },
            },
          },
        })
      ).toThrow(`IDB_INVALID_RELATION: Relation "Profile.user" ${message}.`);
    }
  );

  it("does not false-positive on two distinct relations to the same model", () => {
    // Message.sender and Message.recipient both point at User, but neither is the
    // other's reciprocal (different local fields) — matching on `to` alone would
    // wrongly flag this pair.
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          User: { store: "users", key: "id", fields: { id: "String" } },
          Message: {
            store: "messages",
            key: "id",
            fields: { id: "String", senderId: "String", recipientId: "String?" },
            relations: {
              sender: {
                to: "User",
                cardinality: "N:1",
                on: { local: ["senderId"], target: ["id"] },
                onDelete: "cascade",
              },
              recipient: {
                to: "User",
                cardinality: "N:1",
                on: { local: ["recipientId"], target: ["id"] },
                onDelete: "setNull",
              },
            },
          },
        },
      })
    ).not.toThrow();
  });

  it("accepts actions on both sides when both relations of a shared join are N:1", () => {
    // Both relations own the join: User.lead carries leadId and Team.leadUser carries
    // the same pair in the other direction. Neither is a 1:N inverse of the other,
    // so each side's action applies to its own foreign key and declaring both is fine.
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          User: {
            store: "users",
            key: "id",
            fields: { id: "String", leadId: "String?" },
            relations: {
              lead: {
                to: "Team",
                cardinality: "N:1",
                on: { local: ["leadId"], target: ["id"] },
                onDelete: "cascade",
              },
            },
          },
          Team: {
            store: "teams",
            key: "id",
            fields: { id: "String", leadId: "String?" },
            relations: {
              leadUser: {
                to: "User",
                cardinality: "N:1",
                on: { local: ["id"], target: ["leadId"] },
                onDelete: "restrict",
              },
            },
          },
        },
      })
    ).not.toThrow();
  });

  it("throws when a compound inverse lists the same field pairs in a different order", () => {
    // User.posts joins email↔authorEmail and tenant↔tenant. Post.author lists the
    // same pairs reordered, so it is still the reciprocal and the actions conflict.
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          User: {
            store: "users",
            key: ["tenant", "email"],
            fields: { tenant: "String", email: "String" },
            relations: {
              posts: {
                to: "Post",
                cardinality: "1:N",
                on: { local: ["email", "tenant"], target: ["authorEmail", "tenant"] },
                onDelete: "cascade",
              },
            },
          },
          Post: {
            store: "posts",
            key: "id",
            fields: { id: "String", tenant: "String", authorEmail: "String" },
            relations: {
              author: {
                to: "User",
                cardinality: "N:1",
                on: { local: ["tenant", "authorEmail"], target: ["tenant", "email"] },
                onDelete: "restrict",
              },
            },
          },
        },
      })
    ).toThrow(/both declare "onDelete"/);
  });
});

describe.each(["full", "client"] as const)("defineContract — %s projection", (projection) => {
  describe.each([
    ["__proto__", "JavaScript reads it as an object's prototype rather than as a key"],
    ["_generated", "contract emission drops every key with that name"],
  ])("defineContract — the reserved name %s", (name, reason) => {
    const define = (models: Record<string, ModelDef<string>>, enums?: Record<string, readonly string[]>) =>
      defineContract({ family: idbFamilyPack, target: idbTargetPack, models, ...(enums ? { enums } : {}) } as never, {
        projection,
      });
    const user = (overrides: Partial<ModelDef<string>> = {}): ModelDef<string> => ({
      store: "users",
      key: "id",
      fields: { id: "String", email: "String" },
      ...overrides,
    });

    it.each([
      [
        "an index",
        () => define({ User: user({ indexes: { [name]: { keyPath: "email", unique: true } } }) }),
        `Model "User" index name`,
      ],
      [
        "a field",
        () => define({ User: user({ fields: { id: "String", [name]: "String" } }) }),
        `Model "User" field name`,
      ],
      ["a store", () => define({ User: user({ store: name }) }), `Model "User" store name`],
      ["a model", () => define({ [name]: user() }), "Model name"],
      [
        "a relation",
        () =>
          define({
            User: user(),
            Post: {
              store: "posts",
              key: "id",
              fields: { id: "String", authorId: "String" },
              relations: { [name]: { to: "User", cardinality: "N:1", on: { local: ["authorId"], target: ["id"] } } },
            },
          }),
        `Model "Post" relation name`,
      ],
      ["an enum", () => define({ User: user() }, { [name]: ["A"] }), "Enum name"],
      ["an enum member", () => define({ User: user() }, { Role: [name] }), `Enum "Role" member name`],
    ])("refuses %s with that name", (_, build, label) => {
      expect(build).toThrow(`IDB_RESERVED_NAME: ${label} "${name}" can't be used: ${reason}. Rename it.`);
    });
  });
});

describe("defineContract — the contract marker store", () => {
  it.each(["full", "client"] as const)("refuses a model that uses its name (%s projection)", (projection) => {
    expect(() =>
      defineContract(
        {
          family: idbFamilyPack,
          target: idbTargetPack,
          models: { User: { store: "_prisma_next_marker", key: "id", fields: { id: "String" } } },
        },
        { projection }
      )
    ).toThrow(
      `IDB_RESERVED_NAME: Model "User" store name "_prisma_next_marker" can't be used: the client keeps its contract marker in a store with that name. Rename it.`
    );
  });
});

describe("defineContract — literal defaults range and form", () => {
  const define = (type: "Decimal" | "Int", value: unknown) =>
    defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: { Row: { store: "rows", key: "id", fields: { id: "String", v: type }, defaults: { v: value as never } } },
    });

  it.each([
    ["Decimal", "abc"],
    ["Decimal", Number.POSITIVE_INFINITY],
    ["Decimal", Number.NaN],
    ["Int", 1.5],
    ["Int", 2_147_483_648],
    ["Int", -2_147_483_649],
    ["Int", Number.NaN],
    ["Int", "1"],
  ] as const)("rejects a %s default of %s, which no write of that type would accept", (type, value) => {
    expect(() => define(type, value)).toThrow(/IDB_INVALID_DEFAULT_VALUE/);
  });

  it.each([
    [Number.POSITIVE_INFINITY, "Infinity"],
    ["abc", '"abc"'],
  ] as const)("says a Decimal default of %s must be finite decimal text", (value, written) => {
    expect(() => define("Decimal", value)).toThrow(
      `Field "Row.v" default ${written} is not a Decimal. Write finite decimal text, such as "12.50".`
    );
  });

  it("names the Int range when it refuses an Int default", () => {
    expect(() => define("Int", 2_147_483_648)).toThrow(
      'Field "Row.v" default 2147483648 is not an Int. Write a whole number from -2147483648 to 2147483647.'
    );
  });

  it.each([-2_147_483_648, 0, 2_147_483_647])("accepts an Int default of %s", (value) => {
    const contract = define("Int", value);
    expect(contract.execution?.mutations.defaults).toEqual([
      {
        ref: { namespace: "__unbound__", entry: "rows", field: "v" },
        onCreate: { kind: "generator", id: "literal", params: { value } },
      },
    ]);
  });

  it.each([
    ["-0.10", "-0.10"],
    [1.5, "1.5"],
  ])("stores a Decimal default of %s in its string form", (value, stored) => {
    const contract = define("Decimal", value);
    expect(contract.execution?.mutations.defaults).toEqual([
      {
        ref: { namespace: "__unbound__", entry: "rows", field: "v" },
        onCreate: { kind: "generator", id: "literal", params: { value: stored } },
      },
    ]);
    const withFieldDefault = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        Row: {
          store: "rows",
          key: "id",
          fields: { id: "String", v: "Decimal" },
          fieldDefaults: { v: value as never },
        },
      },
    });
    const row = domainModelsAtDefaultNamespace(withFieldDefault.domain) as Record<
      string,
      { storage: { fieldDefaults?: unknown } }
    >;
    expect(row["Row"]!.storage.fieldDefaults).toEqual({ v: stored });
  });
});

describe("defineContract — SetNull on a 1:1 relation", () => {
  const define = (userId: "String" | "String?", owner: "profile" | "user") =>
    defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: {
          store: "users",
          key: "id",
          fields: { id: "String" },
          relations:
            owner === "user"
              ? {
                  profile: {
                    to: "Profile",
                    cardinality: "1:1",
                    on: { local: ["id"], target: ["userId"] },
                    onDelete: "setNull",
                  },
                }
              : {},
        },
        Profile: {
          store: "profiles",
          key: "id",
          fields: { id: "String", userId },
          indexes: { userId: { keyPath: "userId", unique: true } },
          relations:
            owner === "profile"
              ? {
                  user: {
                    to: "User",
                    cardinality: "1:1",
                    on: { local: ["userId"], target: ["id"] },
                    onDelete: "setNull",
                    ...(userId === "String?" ? {} : { nullable: false }),
                  },
                }
              : {},
        },
      },
    });

  it.each(["profile", "user"] as const)("rejects a required foreign key declared from the %s side", (owner) => {
    expect(() => define("String", owner)).toThrow(/SetNull, but its foreign key has a required field/);
  });

  it.each(["profile", "user"] as const)("accepts an optional foreign key declared from the %s side", (owner) => {
    expect(() => define("String?", owner)).not.toThrow();
  });

  const defineOnEmail = (userEmail: "String" | "String?", declareOwner = true) =>
    defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: {
          store: "users",
          key: "id",
          fields: { id: "String", email: "String" },
          indexes: { email: { keyPath: "email", unique: true } },
          relations: {
            profile: {
              to: "Profile",
              cardinality: "1:1",
              on: { local: ["email"], target: ["userEmail"] },
              nullable: true,
              onUpdate: "setNull",
            },
          },
        },
        Profile: {
          store: "profiles",
          key: "id",
          fields: { id: "String", userEmail },
          indexes: { userEmail: { keyPath: "userEmail", unique: true } },
          relations: declareOwner
            ? { user: { to: "User", cardinality: "N:1", on: { local: ["userEmail"], target: ["email"] } } }
            : {},
        },
      },
    });

  it("accepts SetNull on the inverse when the actual foreign key is optional", () => {
    expect(() => defineOnEmail("String?")).not.toThrow();
  });

  it("rejects SetNull on the inverse when the actual foreign key is required", () => {
    expect(() => defineOnEmail("String")).toThrow(/SetNull, but its foreign key has a required field/);
  });

  it("asks for an owning relation when the foreign-key side is ambiguous", () => {
    expect(() => defineOnEmail("String?", false)).toThrow(
      'IDB_INVALID_RELATION: Relation "User.profile" declares onUpdate, but its 1:1 join doesn\'t identify the model that holds the foreign key, so the action would never run.'
    );
  });
});

describe("defineContract — SetNull on a 1:N relation", () => {
  const define = (authorId: "String" | "String?") =>
    defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: {
          store: "users",
          key: "id",
          fields: { id: "String" },
          relations: {
            posts: {
              to: "Post",
              cardinality: "1:N",
              on: { local: ["id"], target: ["authorId"] },
              onDelete: "setNull",
            },
          },
        },
        Post: {
          store: "posts",
          key: "id",
          fields: { id: "String", authorId },
          relations: {
            author: { to: "User", cardinality: "N:1", on: { local: ["authorId"], target: ["id"] } },
          },
        },
      },
    });

  it("rejects SetNull when the child's foreign key is required", () => {
    expect(() => define("String")).toThrow(
      'IDB_INVALID_RELATION: Relation "User.posts" declares onDelete: SetNull, but its foreign key has a required field, which can\'t be set to null. Make the foreign key optional or choose another action.'
    );
  });

  it("accepts SetNull when the child's foreign key is optional", () => {
    expect(() => define("String?")).not.toThrow();
  });
});

describe("defineContract — the owning side of a one-to-one", () => {
  function define(unique: boolean) {
    return defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: { store: "users", key: ["tenant", "id"], fields: { tenant: "String", id: "String" } },
        Profile: {
          store: "profiles",
          key: "id",
          fields: { id: "String", userTenant: "String", userId: "String" },
          indexes: { user: { keyPath: ["userTenant", "userId"], unique } },
          relations: {
            user: {
              to: "User",
              cardinality: "1:1",
              nullable: false,
              onDelete: "cascade",
              on: { local: ["userId", "userTenant"], target: ["id", "tenant"] },
            },
          },
        },
      },
    });
  }

  it("recognizes a compound primary key referenced in a different field order", () => {
    expect(() => define(true)).not.toThrow();
  });

  it("requires the owning foreign key to be unique even if no inverse is declared", () => {
    expect(() => define(false)).toThrow(/Relation "Profile.user".*foreign key.*isn't unique/);
  });

  it("uses the explicit backrelation to resolve a shared primary key", () => {
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: {
          store: "users",
          key: "id",
          fields: { id: "String" },
          relations: { profiles: { to: "Profile", cardinality: "1:N", on: { local: ["id"], target: ["id"] } } },
        },
        Profile: {
          store: "profiles",
          key: "id",
          fields: { id: "String" },
          relations: {
            user: { to: "User", cardinality: "1:1", nullable: false, on: { local: ["id"], target: ["id"] } },
          },
        },
      },
    });
    const profile = Object.values(contract.domain.namespaces)[0]!.models["Profile"]!;
    expect(profile.relations["user"]).toMatchObject({ nullable: false });
  });

  it.each(["1:1", "N:1"] as const)("requires a unique referenced tuple for a reciprocal %s", (owner) => {
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          User: {
            store: "users",
            key: "id",
            fields: { id: "String", email: "String" },
            relations: {
              profile: {
                to: "Profile",
                cardinality: owner === "1:1" ? "1:N" : "1:1",
                on: { local: ["email"], target: ["userEmail"] },
              },
            },
          },
          Profile: {
            store: "profiles",
            key: "id",
            fields: { id: "String", userEmail: "String" },
            indexes: { userEmail: { keyPath: "userEmail", unique: true } },
            relations: {
              user: { to: "User", cardinality: owner, on: { local: ["userEmail"], target: ["email"] } },
            },
          },
        },
      })
    ).toThrow(/referenced fields.*aren't unique/);
  });
});

describe("defineContract — the referenced side of a one-to-one", () => {
  const define = (profile: Partial<RelationDef> = {}, declareOwner = true, uniqueUserEmail = true) =>
    defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: {
          store: "users",
          key: "id",
          fields: { id: "String", email: "String" },
          indexes: { email: { keyPath: "email", unique: true } },
          relations: {
            profile: { to: "Profile", cardinality: "1:1", on: { local: ["email"], target: ["userEmail"] }, ...profile },
          },
        },
        Profile: {
          store: "profiles",
          key: "id",
          fields: { id: "String", userEmail: "String" },
          indexes: { userEmail: { keyPath: "userEmail", unique: uniqueUserEmail } },
          relations: declareOwner
            ? { user: { to: "User", cardinality: "N:1", on: { local: ["userEmail"], target: ["email"] } } }
            : {},
        },
      },
    });
  const relations = (contract: ReturnType<typeof define>, model: string) =>
    (
      Object.values(contract.domain.namespaces)[0]!.models as unknown as Record<
        string,
        { relations: Record<string, { nullable?: boolean }> }
      >
    )[model]!.relations;

  it("defaults to optional even when the joined key is required", () => {
    const contract = define();
    expect(relations(contract, "User")["profile"]!.nullable).toBe(true);
    expect(relations(contract, "Profile")["user"]!.nullable).toBe(false);
  });

  it("refuses a required declaration", () => {
    expect(() => define({ nullable: false })).toThrow(
      'IDB_INVALID_RELATION: Relation "User.profile" is required, but "Profile" holds the foreign key, so nothing in storage guarantees a "Profile" row exists. Make the relation optional.'
    );
  });

  it("refuses a required 1:1 that no foreign key backs", () => {
    expect(() => define({ nullable: false }, false)).toThrow(
      'IDB_INVALID_RELATION: Relation "User.profile" is required, but no foreign key backs it'
    );
  });

  it("accepts a 1:1 that no foreign key backs when the fields it joins to are unique", () => {
    expect(relations(define({}, false), "User")["profile"]!.nullable).toBe(true);
  });

  it("refuses a 1:1 that no foreign key backs when the fields it joins to aren't unique", () => {
    expect(() => define({}, false, false)).toThrow(
      'IDB_INVALID_RELATION: Relation "User.profile" is one-to-one, but the fields "userEmail" of model "Profile" are not unique, so several "Profile" rows could match one "User". Add a unique index over exactly those fields, or make "profile" a 1:N relation.'
    );
  });

  it("refuses any action on a 1:1 that no foreign key backs", () => {
    expect(() => define({ onDelete: "cascade" }, false)).toThrow(
      'IDB_INVALID_RELATION: Relation "User.profile" declares onDelete, but its 1:1 join doesn\'t identify the model that holds the foreign key'
    );
  });
});

describe("defineContract — literal defaults", () => {
  it("ignores Object.prototype members when a field shares their name", () => {
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        Thing: {
          store: "things",
          key: "id",
          // Built with `fromEntries` because an object literal types `toString` as a method.
          fields: Object.fromEntries([
            ["id", "String"],
            ["toString", "String"],
            ["constructor", "String"],
          ] as const),
          fieldDefaults: {},
        },
      },
    });

    const models = domainModelsAtDefaultNamespace(contract.domain) as Record<string, { storage: object }>;
    expect(models["Thing"]!.storage).not.toHaveProperty("fieldDefaults");
  });
});

describe("defineContract — structured diagnostics", () => {
  it("exposes every semantic error through the public error type", async () => {
    const { IdbContractError } = await import("../src/exports/contract-ts");
    try {
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        enums: { Role: ["A", "A"] },
        models: {
          User: {
            store: "user",
            key: "id",
            fields: { id: "Boolean?", roles: "Role[]?" as never },
            indexes: { missing: { keyPath: "unknown" } },
          },
        },
      });
      expect.fail("expected invalid contract");
    } catch (error) {
      expect(error).toBeInstanceOf(IdbContractError);
      if (!(error instanceof IdbContractError)) throw error;
      expect(error.name).toBe("IdbContractError");
      expect(error.diagnostics.map(({ code }) => code)).toEqual([
        "IDB_ENUM_DUPLICATE_VALUE",
        "IDB_NULLABLE_ID",
        "IDB_INVALID_KEY_TYPE",
        "IDB_INVALID_INDEX",
        "IDB_OPTIONAL_LIST",
      ]);
      for (const diagnostic of error.diagnostics) {
        expect(error.message).toContain(`${diagnostic.code}: ${diagnostic.message}`);
        expect(diagnostic.at.length).toBeGreaterThan(0);
      }
    }
  });
});

describe("defineContract — foreign-key indexes", () => {
  /** A `Post` store whose `author` relation takes the given overrides. */
  function postStoreIndexes(
    relation: Partial<RelationDef> = {},
    postIndexes: Record<string, IndexDef> = {},
    cardinality: RelationDef["cardinality"] = "N:1"
  ) {
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: {
          store: "users",
          key: "id",
          fields: { id: "String" },
          relations: { posts: { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["authorId"] } } },
        },
        Post: {
          store: "posts",
          key: "id",
          fields: { id: "String", authorId: "String" },
          indexes: postIndexes,
          relations: {
            author: { to: "User", cardinality, on: { local: ["authorId"], target: ["id"] }, ...relation },
          },
        },
      },
    });
    return {
      posts: contract.storage.stores["posts"]?.indexes,
      users: contract.storage.stores["users"]?.indexes,
      storageHash: contract.storage.storageHash,
    };
  }

  it("indexes the foreign key of a to-one relation and not the 1:N side", () => {
    const { posts, users } = postStoreIndexes();
    expect(posts).toEqual({ authorId: { keyPath: "authorId", unique: false } });
    expect(users).toBeUndefined();
  });

  it("keeps the explicit unique index for the foreign key of a 1:1 relation", () => {
    const uniqueIndex = { authorId: { keyPath: "authorId", unique: true } } as const;
    expect(postStoreIndexes({}, uniqueIndex, "1:1").posts).toEqual(uniqueIndex);
  });

  it("skips the index when the relation sets index: false, and changes the storage hash back", () => {
    const optedOut = postStoreIndexes({ index: false });
    expect(optedOut.posts).toBeUndefined();
    expect(optedOut.storageHash).not.toBe(postStoreIndexes().storageHash);
  });

  it("lets a declared index named like the foreign key replace the implicit one", () => {
    const { posts } = postStoreIndexes({}, { authorId: { keyPath: "authorId", unique: true } });
    expect(posts).toEqual({ authorId: { keyPath: "authorId", unique: true } });
  });

  it.each([{ keyPath: "id" }, { keyPath: ["id"] }, { keyPath: ["authorId", "id"] }])(
    "rejects a foreign-key index name taken by an incompatible keyPath: $keyPath",
    ({ keyPath }) => {
      expect(() => postStoreIndexes({}, { authorId: { keyPath } })).toThrow(/IDB_INVALID_INDEX/);
      expect(() => postStoreIndexes({ index: false }, { authorId: { keyPath } })).not.toThrow();
    }
  );

  it("reuses a declared foreign-key index with a single-element array keyPath", () => {
    expect(postStoreIndexes({}, { authorId: { keyPath: ["authorId"], unique: true } }).posts).toEqual({
      authorId: { keyPath: ["authorId"], unique: true },
    });
  });

  it("adds the foreign-key index beside a declared index with another name", () => {
    const { posts } = postStoreIndexes({}, { byAuthor: { keyPath: "authorId", unique: true } });
    expect(posts).toEqual({
      byAuthor: { keyPath: "authorId", unique: true },
      authorId: { keyPath: "authorId", unique: false },
    });
  });

  it("rejects a foreign key whose type IndexedDB cannot index, unless the relation opts out", () => {
    /** Builds the contract with the relation's `index` option set to `index`. */
    const build = (index?: boolean) =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          User: { store: "users", key: "id", fields: { id: "String" } },
          Post: {
            store: "posts",
            key: "id",
            fields: { id: "String", authorId: "Boolean" },
            relations: {
              author: {
                to: "User",
                cardinality: "N:1",
                on: { local: ["authorId"], target: ["id"] },
                ...(index === undefined ? {} : { index }),
              },
            },
          },
        },
      });
    expect(() => build()).toThrow(/IDB_INVALID_INDEX_KEY_TYPE/);
    expect(() => build(false)).not.toThrow();
  });
});

describe("defineContract — execution defaults", () => {
  /** A `Row` model with the given defaults on top of `id: Int`, `s: String`, `t: DateTime` fields. */
  function rowContract(defaults: ModelDef["defaults"], overrides: Partial<ModelDef> = {}) {
    return defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        Row: {
          store: "rows",
          key: "id",
          fields: { id: "Int", s: "String", t: "DateTime" },
          ...(defaults ? { defaults } : {}),
          ...overrides,
        },
      },
    });
  }

  const ref = { namespace: "__unbound__", entry: "rows" } as const;

  it("lowers now() and gen calls to their generators and emits an executionHash", () => {
    const contract = rowContract({ s: { onCreate: gen.uuid(7) }, t: now() });
    expect(contract.execution?.mutations.defaults).toEqual([
      { ref: { ...ref, field: "s" }, onCreate: { kind: "generator", id: "uuidv7" } },
      { ref: { ...ref, field: "t" }, onCreate: { kind: "generator", id: "timestampNow" } },
    ]);
    expect(contract.execution?.executionHash).toEqual(expect.any(String));
  });

  it.each([
    ["gen.uuid()", gen.uuid(), { kind: "generator", id: "uuidv4" }],
    ["gen.uuid(4)", gen.uuid(4), { kind: "generator", id: "uuidv4" }],
    ["gen.cuid(2)", gen.cuid(2), { kind: "generator", id: "cuid2" }],
    ["gen.ulid()", gen.ulid(), { kind: "generator", id: "ulid" }],
    ["gen.nanoid(10)", gen.nanoid(10), { kind: "generator", id: "nanoid", params: { size: 10 } }],
    ["gen.ksuid()", gen.ksuid(), { kind: "generator", id: "ksuid" }],
  ] as const)("resolves { onCreate: %s } as PSL resolves the same call", (_name, call, onCreate) => {
    expect(rowContract({ s: { onCreate: call } }).execution?.mutations.defaults).toEqual([
      { ref: { ...ref, field: "s" }, onCreate },
    ]);
  });

  it("fills { onCreate: gen.now(), onUpdate: gen.now() } on create and on update", () => {
    const [entry] =
      rowContract({ t: { onCreate: gen.now(), onUpdate: gen.now() } }).execution?.mutations.defaults ?? [];
    expect(entry?.onCreate?.id).toBe("timestampNow");
    expect(entry?.onUpdate?.id).toBe("timestampNow");
  });

  it("types each gen helper by its function's arguments", () => {
    expectTypechecks({
      "gen-consumer.ts": `
        import { gen } from "../../src/exports/contract-ts";
        gen.now();
        gen.uuid();
        gen.uuid(7);
        gen.cuid(2);
        gen.ulid();
        gen.nanoid();
        gen.nanoid(10);
        gen.ksuid();
        // @ts-expect-error cuid() takes its version.
        gen.cuid();
        // @ts-expect-error uuid() takes version 4 or 7.
        gen.uuid(5);
        // @ts-expect-error ulid() takes no arguments.
        gen.ulid(1);
        import type { GeneratedDefault } from "../../src/exports/contract-ts";
        const both: GeneratedDefault = { onCreate: gen.now(), onUpdate: gen.now() };
        const updateOnly: GeneratedDefault = { onUpdate: gen.now() };
        // @ts-expect-error A generated default names at least one phase.
        const neither: GeneratedDefault = {};
      `,
    });
  });

  it.each([
    [{ s: { onCreate: gen.now() } }, 'Field "Row.s": now() does not apply to codec "idb/string@1".'],
    [{ t: { onCreate: gen.uuid() } }, 'Field "Row.t": uuid() does not apply to codec "idb/date@1".'],
    [{ s: { onCreate: gen.uuid(5 as 4) } }, 'Field "Row.s": uuid: version must be 4 or 7, got 5'],
    [
      { s: { onCreate: { name: "snowflake", args: {} } } },
      'no pack in the contract declares the generator function "snowflake"',
    ],
  ] as const)("refuses %j with upstream's message", (defaults, message) => {
    expect(() => rowContract(defaults)).toThrow(IdbContractError);
    expect(() => rowContract(defaults)).toThrow(message);
  });

  it.each([
    { helper: "now()", value: now(), spec: "String" },
    { helper: "now()", value: now(), spec: "Int" },
    ...(["Int", "DateTime", "Role", "Role[]"] as const).map((spec) => ({
      helper: "gen.uuid()",
      value: { onCreate: gen.uuid() },
      spec,
    })),
  ] as const)("rejects $helper on a $spec field", ({ value, spec }) => {
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        enums: { Role: ["USER", "ADMIN"] },
        models: {
          Row: {
            store: "rows",
            key: "id",
            fields: { id: "Int", value: spec },
            defaults: { value },
          },
        },
      })
    ).toThrow(/IDB_INVALID_DEFAULT_VALUE/);
  });

  it("turns autoincrement() into the store's key generator and no execution default", () => {
    const contract = rowContract({ id: autoincrement() });
    expect(contract.storage.stores["rows"]?.autoIncrement).toBe(true);
    expect(contract.execution).toBeUndefined();
  });

  it("keeps a literal in defaults as both a create default and the setDefault literal", () => {
    const contract = rowContract({ s: "x" });
    expect(contract.execution?.mutations.defaults).toEqual([
      { ref: { ...ref, field: "s" }, onCreate: { kind: "generator", id: "literal", params: { value: "x" } } },
    ]);
    const rowStorage = domainModelsAtDefaultNamespace(contract.domain)["Row"]?.storage as {
      fieldDefaults?: Record<string, unknown>;
    };
    expect(rowStorage.fieldDefaults).toEqual({ s: "x" });
  });

  it("keeps a fieldDefaults literal out of the execution defaults", () => {
    expect(rowContract(undefined, { fieldDefaults: { s: "x" } }).execution).toBeUndefined();
  });

  it("reports autoincrement() off the key and on a non-Int key with shared codes", () => {
    expect(() => rowContract({ s: autoincrement() })).toThrow(/IDB_AUTOINCREMENT_NOT_ON_KEY_FIELD/);
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: { Row: { store: "rows", key: "id", fields: { id: "String" }, defaults: { id: autoincrement() } } },
      })
    ).toThrow(/IDB_AUTOINCREMENT_NOT_INT/);
  });

  it("rejects a default on an undeclared field and a field listed in both default maps", () => {
    expect(() => rowContract({ missing: "x" })).toThrow(/defaults references field "missing"/);
    expect(() => rowContract({ s: "x" }, { fieldDefaults: { s: "y" } })).toThrow(/both "defaults" and "fieldDefaults"/);
  });

  it.each(
    [
      null,
      undefined,
      {},
      [],
      { kind: "unknown" },
      { kind: "execution" },
      { kind: "execution", execution: null },
      { kind: "execution", execution: {} },
      { kind: "execution", execution: { onCreate: null } },
      { kind: "execution", execution: { onCreate: { id: "unknown" } } },
      { kind: "execution", execution: { onCreate: { id: "uuidv4" } } },
      { kind: "execution", execution: { onCreate: { id: "timestampNow" }, onUpdate: { id: "timestampNow" } } },
      { onCreate: "uuid" },
      { onCreate: { name: "uuid" } },
      { onCreate: gen.uuid(), extra: gen.uuid() },
      1n,
      Symbol("invalid"),
      () => now(),
    ].map((value) => ({ value }))
  )("reports invalid defaults as contract diagnostics: $value", ({ value }) => {
    expect(() => rowContract({ s: value as never })).toThrow(IdbContractError);
    expect(() => rowContract({ s: value as never })).toThrow(/IDB_INVALID_DEFAULT_VALUE/);
  });

  it("validates defaults on fields removed by client projection", () => {
    expect(() =>
      defineContract(
        {
          family: idbFamilyPack,
          target: idbTargetPack,
          models: {
            Row: {
              store: "rows",
              key: "id",
              fields: { id: "Int", s: "String" },
              excludeFields: ["s"],
              defaults: { s: {} as never },
            },
          },
        },
        { projection: "client" }
      )
    ).toThrow(/IDB_INVALID_DEFAULT_VALUE/);
  });

  it.each([null, undefined, {}, now()])("requires fieldDefaults entries to be scalar literals: %j", (value) => {
    expect(() => rowContract(undefined, { fieldDefaults: { s: value as never } })).toThrow(/IDB_INVALID_DEFAULT_VALUE/);
  });
});

describe("defineContract — store names", () => {
  it.each(["full", "client"] as const)("refuses two models that share a store (%s projection)", (projection) => {
    expect(() =>
      defineContract(
        {
          family: idbFamilyPack,
          target: idbTargetPack,
          models: {
            Todo: { store: "todo", key: "id", fields: { id: "String" } },
            Task: { store: "todo", key: "id", fields: { id: "String" } },
          },
        },
        { projection }
      )
    ).toThrow(
      'IDB_DUPLICATE_STORE_NAME: Models "Todo" and "Task" both use store "todo". Give one of them another store name.'
    );
  });
});
