import { UNBOUND_NAMESPACE_ID, domainModelsAtDefaultNamespace } from "@prisma/orm-framework/contract/types";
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
import type { IdbModelStorage } from "@prisma-idb/target-idb/pack";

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

    const ns = contract.domain.namespaces[UNBOUND_NAMESPACE_ID]!;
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
        namespaceId: UNBOUND_NAMESPACE_ID,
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
  it("derives nullable from the local FK fields, and defaults a 1:1 to nullable", () => {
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
            profile: { to: "Profile", cardinality: "1:1", on: { local: ["id"], target: ["userId"] } },
          },
        },
        Post: {
          store: "posts",
          key: "id",
          fields: { id: "String", authorId: "String", editorId: "String?" },
          relations: {
            author: { to: "User", cardinality: "N:1", on: { local: ["authorId"], target: ["id"] } },
            editor: { to: "User", cardinality: "N:1", on: { local: ["editorId"], target: ["id"] } },
          },
        },
        Profile: {
          store: "profiles",
          key: "id",
          fields: { id: "String", userId: "String" },
          indexes: { byUser: { keyPath: "userId", unique: true } },
          relations: { user: { to: "User", cardinality: "N:1", on: { local: ["userId"], target: ["id"] } } },
        },
      },
    });

    const models = domainModelsAtDefaultNamespace(contract.domain) as Record<
      string,
      { relations: Record<string, object> }
    >;
    expect(models["Post"]!.relations["author"]).toMatchObject({ nullable: false });
    expect(models["Post"]!.relations["editor"]).toMatchObject({ nullable: true });
    expect(models["Profile"]!.relations["user"]).toMatchObject({ nullable: false });
    // The user's profile row may not exist, though the profile's foreign key is required.
    expect(models["User"]!.relations["profile"]).toMatchObject({ nullable: true });
    expect(models["User"]!.relations["posts"]).not.toHaveProperty("nullable");
  });

  describe("rejects nullability and SetNull that contradict the foreign key", () => {
    const define = (post: Record<string, unknown>, profile: Record<string, unknown> = {}) =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          User: {
            store: "users",
            key: "id",
            fields: { id: "String" },
            relations: {
              profile: {
                to: "Profile",
                cardinality: "1:1",
                on: { local: ["id"], target: ["userId"] },
                ...profile,
              } as RelationDef,
            },
          },
          Post: {
            store: "posts",
            key: "id",
            fields: { id: "String", authorId: "String", editorId: "String?" },
            relations: {
              author: {
                to: "User",
                cardinality: "N:1",
                on: { local: ["authorId"], target: ["id"] },
                ...post,
              } as RelationDef,
            },
          },
          Profile: {
            store: "profiles",
            key: "id",
            fields: { id: "String", userId: "String" },
            indexes: { byUser: { keyPath: "userId", unique: true } },
            relations: { user: { to: "User", cardinality: "N:1", on: { local: ["userId"], target: ["id"] } } },
          },
        },
      });

    describe("a compound foreign key with one required and one optional field", () => {
      const defineCompound = (author: Record<string, unknown>) =>
        defineContract({
          family: idbFamilyPack,
          target: idbTargetPack,
          models: {
            User: {
              store: "users",
              key: ["orgId", "id"],
              fields: { orgId: "String", id: "String" },
            },
            Post: {
              store: "posts",
              key: "id",
              fields: { id: "String", authorOrg: "String", authorId: "String?" },
              relations: {
                author: {
                  to: "User",
                  cardinality: "N:1",
                  on: { local: ["authorOrg", "authorId"], target: ["orgId", "id"] },
                  ...author,
                } as RelationDef,
              },
            },
          },
        });

      it("is optional, and refuses nullable: false", () => {
        expect(() => defineCompound({ nullable: true })).not.toThrow();
        expect(() => defineCompound({ nullable: false })).toThrow(
          /Relation "Post.author" is required, but a foreign-key field it joins on is optional/
        );
      });

      it("refuses SetNull, which would write null into the required field", () => {
        expect(() => defineCompound({ onDelete: "setNull" })).toThrow(
          /Relation "Post.author" declares onDelete: SetNull, but its foreign key has a required field/
        );
      });
    });

    it("an optional N:1 whose foreign-key fields are all required", () => {
      expect(() => define({ nullable: true })).toThrow(
        /IDB_INVALID_RELATION: Relation "Post.author" is optional, but every foreign-key field is required/
      );
    });

    it("a required N:1 with an optional foreign-key field", () => {
      expect(() => define({ on: { local: ["editorId"], target: ["id"] }, nullable: false })).toThrow(
        /IDB_INVALID_RELATION: Relation "Post.author" is required, but a foreign-key field it joins on is optional/
      );
    });

    it.each(["onDelete", "onUpdate"] as const)("%s: SetNull on a required foreign-key field", (kind) => {
      expect(() => define({ [kind]: "setNull" })).toThrow(
        new RegExp(`Relation "Post.author" declares ${kind}: SetNull, but its foreign key has a required field`)
      );
      expect(() => define({ on: { local: ["editorId"], target: ["id"] }, [kind]: "setNull" })).not.toThrow();
    });

    it.each(["onDelete", "onUpdate"] as const)("%s: SetDefault on a required field without a default", (kind) => {
      const defineOrder = (order: Record<string, unknown>) =>
        defineContract({
          family: idbFamilyPack,
          target: idbTargetPack,
          models: {
            User: { store: "users", key: ["orgId", "id"], fields: { orgId: "String", id: "String" } },
            Order: {
              store: "orders",
              key: "id",
              fields: { id: "String", userOrg: "String", userId: "String" },
              relations: {
                user: {
                  to: "User",
                  cardinality: "N:1",
                  on: { local: ["userOrg", "userId"], target: ["orgId", "id"] },
                  [kind]: "setDefault",
                },
              },
              ...order,
            },
          },
        } as never);

      const refusal = (names: string) =>
        `Relation "Order.user" declares ${kind}: SetDefault, but its foreign key has a required field without a literal default to reset to (${names})`;
      expect(() => defineOrder({})).toThrow(refusal('"userOrg", "userId"'));
      expect(() => defineOrder({ defaults: { userOrg: "o1" } })).toThrow(refusal('"userId"'));
      expect(() => defineOrder({ defaults: { userOrg: "o1" }, fieldDefaults: { userId: "u1" } })).not.toThrow();
      expect(() => defineOrder({ fields: { id: "String", userOrg: "String?", userId: "String?" } })).not.toThrow();
    });

    it("a required 1:1", () => {
      expect(() => define({}, { nullable: false })).toThrow(
        /IDB_INVALID_RELATION: Relation "User.profile" is required, but it is the side of a one-to-one without the foreign key, so nothing in storage guarantees that a "Profile" row exists\. Make the relation optional\.$/
      );
    });

    it("refuses a 1:1 that no N:1 on the other model pairs with, such as one written on the foreign-key side", () => {
      expect(() =>
        defineContract({
          family: idbFamilyPack,
          target: idbTargetPack,
          models: {
            User: { store: "users", key: "id", fields: { id: "String" } },
            Profile: {
              store: "profiles",
              key: "id",
              fields: { id: "String", userId: "String" },
              relations: { user: { to: "User", cardinality: "1:1", on: { local: ["userId"], target: ["id"] } } },
            },
          },
        })
      ).toThrow(
        'IDB_UNRESOLVED_BACKRELATION: Backrelation field "Profile.user" (User) has no matching foreign key in "User" pointing to "Profile". ' +
          'Declare the foreign key on one side, with cardinality "N:1" in TypeScript or @relation(fields: [...], references: [...]) in PSL: ' +
          'on "User", pointing to "Profile", or on "Profile" in place of this field.'
      );
    });

    it("refuses a 1:N and a 1:1 that point at each other without an N:1", () => {
      expect(() =>
        defineContract({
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
              key: "authorId",
              fields: { authorId: "String" },
              relations: { author: { to: "User", cardinality: "1:1", on: { local: ["authorId"], target: ["id"] } } },
            },
          },
        })
      ).toThrow(
        expect.objectContaining({
          diagnostics: [
            expect.objectContaining({ code: "IDB_UNRESOLVED_BACKRELATION", at: ["models", "User", "fields", "posts"] }),
            expect.objectContaining({
              code: "IDB_UNRESOLVED_BACKRELATION",
              at: ["models", "Post", "fields", "author"],
            }),
          ],
        })
      );
    });

    it("refuses a 1:1 whose only N:1 on the other model joins a different field", () => {
      expect(() =>
        defineContract({
          family: idbFamilyPack,
          target: idbTargetPack,
          models: {
            User: {
              store: "users",
              key: "id",
              fields: { id: "String" },
              relations: { profile: { to: "Profile", cardinality: "1:1", on: { local: ["id"], target: ["userId"] } } },
            },
            Profile: {
              store: "profiles",
              key: "id",
              fields: { id: "String", userId: "String", editorId: "String" },
              indexes: {
                byUser: { keyPath: "userId", unique: true },
                byEditor: { keyPath: "editorId", unique: true },
              },
              relations: { editor: { to: "User", cardinality: "N:1", on: { local: ["editorId"], target: ["id"] } } },
            },
          },
        })
      ).toThrow(
        /IDB_UNRESOLVED_BACKRELATION: Backrelation field "User.profile" \(Profile\) has no matching foreign key/
      );
    });

    it("refuses two 1:1 relations that point at each other without an N:1", () => {
      const run = () =>
        defineContract({
          family: idbFamilyPack,
          target: idbTargetPack,
          models: {
            User: {
              store: "users",
              key: "id",
              fields: { id: "String" },
              relations: { profile: { to: "Profile", cardinality: "1:1", on: { local: ["id"], target: ["userId"] } } },
            },
            Profile: {
              store: "profiles",
              key: "id",
              fields: { id: "String", userId: "String" },
              indexes: { byUser: { keyPath: "userId", unique: true } },
              relations: { user: { to: "User", cardinality: "1:1", on: { local: ["userId"], target: ["id"] } } },
            },
          },
        });
      expect(run).toThrow(
        expect.objectContaining({
          diagnostics: [
            expect.objectContaining({
              code: "IDB_UNRESOLVED_BACKRELATION",
              at: ["models", "User", "fields", "profile"],
            }),
            expect.objectContaining({
              code: "IDB_UNRESOLVED_BACKRELATION",
              at: ["models", "Profile", "fields", "user"],
            }),
          ],
        })
      );
    });

    it("names an undeclared field a 1:1 pairs with instead of calling it non-unique", () => {
      expect(() => define({}, { on: { local: ["id"], target: ["typoId"] } })).toThrow(
        /IDB_INVALID_RELATION: Relation "User.profile" pairs with field "typoId" on "Profile", which is not declared/
      );
      expect(() => define({}, { on: { local: ["id"], target: ["typoId"] } })).not.toThrow(/isn't unique/);
    });

    it("leaves an empty 1:1 join to the join check", () => {
      expect(() => define({}, { on: { local: [], target: [] } })).toThrow(/same non-zero number/);
      expect(() => define({}, { on: { local: [], target: [] } })).not.toThrow(/isn't unique/);
    });

    it("types nullable on a 1:1 as true only", () => {
      // @ts-expect-error A 1:1 relation is always optional.
      const relation: RelationDef = {
        to: "Profile",
        cardinality: "1:1",
        on: { local: ["id"], target: [] },
        nullable: false,
      };
      expect(relation.nullable).toBe(false);
    });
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
    Object.keys(c.domain.namespaces[UNBOUND_NAMESPACE_ID]?.enum ?? {}).sort();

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
  it("lists every foreign key in declaration order, with or without actions", () => {
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: { store: "users", key: "id", fields: { id: "String" } },
        Post: {
          store: "posts",
          key: "id",
          fields: { id: "String", editorId: "String", authorId: "String" },
          relations: {
            editor: { to: "User", cardinality: "N:1", on: { local: ["editorId"], target: ["id"] } },
            author: {
              to: "User",
              cardinality: "N:1",
              on: { local: ["authorId"], target: ["id"] },
              onDelete: "cascade",
            },
          },
        },
      },
    });

    const postStorage = domainModelsAtDefaultNamespace(contract.domain)["Post"]?.storage as IdbModelStorage;
    expect(postStorage.foreignKeys).toEqual([{ relation: "editor" }, { relation: "author", onDelete: "cascade" }]);
  });

  it("writes onUpdate into the model's foreign keys alongside onDelete", () => {
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: {
          store: "users",
          key: "id",
          fields: { id: "String", name: "String" },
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
              onUpdate: "restrict",
            },
          },
        },
      },
    });

    const postStorage = domainModelsAtDefaultNamespace(contract.domain)["Post"]?.storage as IdbModelStorage;
    expect(postStorage.foreignKeys).toEqual([{ relation: "author", onDelete: "cascade", onUpdate: "restrict" }]);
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

describe("defineContract — referential actions belong to the foreign-key side", () => {
  it("types actions as allowed only on an N:1 relation", () => {
    expectTypechecks({
      "relation-actions-consumer.ts": `
        import type { RelationDef } from "../../src/exports/contract-ts";
        const on = { local: ["userId"], target: ["id"] };
        const owner: RelationDef = { to: "User", cardinality: "N:1", on, onDelete: "cascade", onUpdate: "setNull" };
        const list: RelationDef = { to: "Post", cardinality: "1:N", on };
        // @ts-expect-error A one-to-many relation holds no foreign key, so it declares no actions.
        const listAction: RelationDef = { to: "Post", cardinality: "1:N", on, onDelete: "cascade" };
        // @ts-expect-error Declare a one-to-one foreign key as "N:1" to give it actions.
        const oneToOneAction: RelationDef = { to: "User", cardinality: "1:1", on, onUpdate: "cascade" };
      `,
    });
  });

  const user = (relations: Record<string, RelationDef>, key = "id"): ModelDef => ({
    store: "users",
    key,
    fields: { id: "String", profileId: "String" },
    indexes: { byProfileId: { keyPath: "profileId", unique: true } },
    relations,
  });
  const post = (relations: Record<string, RelationDef> = {}): ModelDef => ({
    store: "posts",
    key: "id",
    fields: { id: "String", authorId: "String" },
    relations,
  });
  const posts: RelationDef = { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["authorId"] } };
  const author: RelationDef = { to: "User", cardinality: "N:1", on: { local: ["authorId"], target: ["id"] } };
  /** A relation the types refuse, to test the validation that also guards untyped contracts. */
  const untyped = (relation: object) => relation as RelationDef;
  const build = (models: Record<string, ModelDef>) => () =>
    defineContract({ family: idbFamilyPack, target: idbTargetPack, models });

  it.each(["onDelete", "onUpdate"] as const)("accepts %s on a N:1 relation", (kind) => {
    expect(build({ User: user({ posts }), Post: post({ author: { ...author, [kind]: "cascade" } }) })).not.toThrow();
  });

  it.each(["onDelete", "onUpdate"] as const)("refuses %s on a 1:N relation and names the fix", (kind) => {
    expect(build({ User: user({ posts: untyped({ ...posts, [kind]: "cascade" }) }), Post: post({ author }) })).toThrow(
      new RegExp(
        `IDB_RELATION_ACTION_NOT_ON_FOREIGN_KEY: Relation "User.posts" declares "${kind}".*on the "N:1" relation from "Post" to "User"`
      )
    );
  });

  it("refuses an action on a 1:N relation whose child declares no N:1 relation", () => {
    expect(build({ User: user({ posts: untyped({ ...posts, onDelete: "cascade" }) }), Post: post() })).toThrow(
      /IDB_RELATION_ACTION_NOT_ON_FOREIGN_KEY: Relation "User.posts".*add that relation if it is missing/
    );
  });

  it.each(["onDelete", "onUpdate"] as const)(
    "refuses %s on a 1:N relation targeting an excluded model in client projection",
    (kind) => {
      const models = {
        User: user({ posts: untyped({ ...posts, [kind]: "cascade" }) }),
        Post: { ...post(), exclude: true },
      };
      expect(() =>
        defineContract({ family: idbFamilyPack, target: idbTargetPack, models }, { projection: "client" })
      ).toThrow(new RegExp(`IDB_RELATION_ACTION_NOT_ON_FOREIGN_KEY: Relation "User\\.posts" declares "${kind}"`));
    }
  );

  it("refuses an action on a 1:N relation whose child excludes the foreign-key field in client projection", () => {
    const models = {
      User: user({ posts: untyped({ ...posts, onDelete: "cascade" }) }),
      Post: { ...post({ author }), excludeFields: ["authorId"] },
    };
    expect(() =>
      defineContract({ family: idbFamilyPack, target: idbTargetPack, models }, { projection: "client" })
    ).toThrow(/IDB_RELATION_ACTION_NOT_ON_FOREIGN_KEY: Relation "User\.posts" declares "onDelete"/);
  });

  describe("one-to-one relations", () => {
    const profile = (relations: Record<string, RelationDef> = {}): ModelDef => ({
      store: "profiles",
      key: "id",
      fields: { id: "String" },
      relations,
    });
    const oneToOne = (local: string, target: string): RelationDef =>
      untyped({ to: "", cardinality: "1:1", on: { local: [local], target: [target] }, onDelete: "cascade" });

    it.each([
      [
        "the parent side",
        "Profile.user",
        { User: user({}), Profile: profile({ user: { ...oneToOne("id", "profileId"), to: "User" } }) },
      ],
      [
        "the side that holds the foreign key",
        "User.profile",
        { User: user({ profile: { ...oneToOne("profileId", "id"), to: "Profile" } }), Profile: profile() },
      ],
      [
        "a shared primary key",
        "Profile.user",
        { User: user({}), Profile: profile({ user: { ...oneToOne("id", "id"), to: "User" } }) },
      ],
    ] as const)("refuses an action on %s and points to the N:1 that holds the foreign key", (_, name, models) => {
      expect(build(models)).toThrow(
        new RegExp(
          `IDB_RELATION_ACTION_NOT_ON_FOREIGN_KEY: Relation "${name}".*Declare "onDelete" on the "N:1" relation that holds this one-to-one's foreign key instead\\.`
        )
      );
    });

    it("refuses an action on a paired 1:1 without telling it to become the N:1", () => {
      const owner = profile({ user: { to: "User", cardinality: "N:1", on: { local: ["id"], target: ["id"] } } });
      const parent = user({ profile: { ...oneToOne("id", "id"), to: "Profile" } });
      expect(build({ User: parent, Profile: owner })).toThrow(
        'IDB_RELATION_ACTION_NOT_ON_FOREIGN_KEY: Relation "User.profile" declares "onDelete", but only a "N:1" relation, which holds the foreign key, can declare referential actions. ' +
          `Declare "onDelete" on the "N:1" relation that holds this one-to-one's foreign key instead.`
      );
    });

    it("accepts the action once the side that holds a shared primary key is declared N:1", () => {
      const owner = profile({
        user: { to: "User", cardinality: "N:1", on: { local: ["id"], target: ["id"] }, onDelete: "cascade" },
      });
      const parent = user({ profile: { to: "Profile", cardinality: "1:1", on: { local: ["id"], target: ["id"] } } });
      expect(build({ User: parent, Profile: owner })).not.toThrow();
    });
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

describe("defineContract — referenced fields must be unique", () => {
  /** Where `IDB_NON_UNIQUE_RELATION_REFERENCE` is reported. Any other failure is rethrown, so `[]` means the contract built. */
  const diagnostics = (models: Record<string, ModelDef>) => {
    try {
      defineContract({ family: idbFamilyPack, target: idbTargetPack, models });
      return [];
    } catch (error) {
      if (!(error instanceof IdbContractError)) throw error;
      if (error.diagnostics.some(({ code }) => code !== "IDB_NON_UNIQUE_RELATION_REFERENCE")) throw error;
      return error.diagnostics.map(({ at }) => at);
    }
  };
  const user = (extra: Partial<ModelDef> = {}): ModelDef => ({
    store: "users",
    key: "id",
    fields: { id: "String", email: "String", tenant: "String" },
    ...extra,
  });
  const author: RelationDef = { to: "User", cardinality: "N:1", on: { local: ["authorEmail"], target: ["email"] } };
  const post = (relations: Record<string, RelationDef> = { author }): ModelDef => ({
    store: "posts",
    key: "id",
    fields: { id: "String", authorEmail: "String", authorTenant: "String" },
    relations,
  });
  const posts: RelationDef = { to: "Post", cardinality: "1:N", on: { local: ["email"], target: ["authorEmail"] } };

  it("refuses a foreign key that references a non-unique field", () => {
    expect(diagnostics({ User: user(), Post: post() })).toEqual([["models", "Post", "fields", "author"]]);
  });

  it("reports a 1:N relation that names an undeclared field of the child", () => {
    const typo: RelationDef = { to: "Post", cardinality: "1:N", on: { local: ["id"], target: ["authorIdd"] } };
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: { User: user({ relations: { posts: typo } }), Post: post({}) },
      })
    ).toThrow(
      'IDB_INVALID_RELATION: Relation "User.posts" pairs with field "authorIdd" on "Post", which is not declared.'
    );
  });

  it.each(["1:N", "1:1"] as const)("names an undeclared local field of a paired %s relation", (cardinality) => {
    const relations = { rel: { to: "Post", cardinality, on: { local: ["idd"], target: ["authorId"] } } };
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: {
          User: { store: "users", key: "id", fields: { id: "String" }, relations },
          Post: {
            store: "posts",
            key: "id",
            fields: { id: "String", authorId: "String" },
            indexes: { byAuthor: { keyPath: "authorId", unique: true } },
            relations: { author: { to: "User", cardinality: "N:1", on: { local: ["authorId"], target: ["id"] } } },
          },
        },
      })
    ).toThrow('IDB_INVALID_RELATION: Relation "User.rel" references field "idd", which is not declared on "User".');
  });

  it("reports a pair declared on both sides once, on the foreign-key side", () => {
    expect(diagnostics({ User: user({ relations: { posts } }), Post: post() })).toEqual([
      ["models", "Post", "fields", "author"],
    ]);
  });

  it("reports a reordered compound pair once, on the foreign-key side", () => {
    const parentPosts: RelationDef = {
      to: "Post",
      cardinality: "1:N",
      on: { local: ["tenant", "email"], target: ["authorTenant", "authorEmail"] },
    };
    const childAuthor: RelationDef = {
      to: "User",
      cardinality: "N:1",
      on: { local: ["authorEmail", "authorTenant"], target: ["email", "tenant"] },
    };
    expect(
      diagnostics({ User: user({ relations: { posts: parentPosts } }), Post: post({ author: childAuthor }) })
    ).toEqual([["models", "Post", "fields", "author"]]);
  });

  it("does not pair compound relations whose field pairs are swapped", () => {
    const parentPosts: RelationDef = {
      to: "Post",
      cardinality: "1:N",
      on: { local: ["tenant", "email"], target: ["authorTenant", "authorEmail"] },
    };
    const childAuthor: RelationDef = {
      to: "User",
      cardinality: "N:1",
      on: { local: ["authorTenant", "authorEmail"], target: ["email", "tenant"] },
    };
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: { User: user({ relations: { posts: parentPosts } }), Post: post({ author: childAuthor }) },
      })
    ).toThrow(
      expect.objectContaining({
        diagnostics: [
          expect.objectContaining({
            code: "IDB_NON_UNIQUE_RELATION_REFERENCE",
            at: ["models", "Post", "fields", "author"],
          }),
          expect.objectContaining({
            code: "IDB_UNRESOLVED_BACKRELATION",
            at: ["models", "User", "fields", "posts"],
          }),
        ],
      })
    );
  });

  it.each([
    ["a single-field primary key", "id", ["authorEmail"], ["id"]],
    ["a compound primary key", ["tenant", "email"], ["authorTenant", "authorEmail"], ["tenant", "email"]],
    [
      "a compound primary key in another order",
      ["tenant", "email"],
      ["authorEmail", "authorTenant"],
      ["email", "tenant"],
    ],
  ] as const)("accepts references covered by %s", (_, key, local, target) => {
    const relation: RelationDef = { to: "User", cardinality: "N:1", on: { local, target } };
    expect(diagnostics({ User: user({ key }), Post: post({ author: relation }) })).toEqual([]);
  });

  it("reports IDB_INVALID_RELATION instead of IDB_NON_UNIQUE_RELATION_REFERENCE when a referenced field is undeclared", () => {
    const missing: RelationDef = {
      to: "User",
      cardinality: "N:1",
      on: { local: ["authorEmail"], target: ["doesNotExist"] },
    };
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: { User: user(), Post: post({ author: missing }) },
      })
    ).toThrow(
      'IDB_INVALID_RELATION: Relation "Post.author" references field "doesNotExist", which is not declared on "User".'
    );
  });

  it("reports IDB_INVALID_RELATION once when a relation pair references multiple undeclared fields", () => {
    const parentPosts: RelationDef = {
      to: "Post",
      cardinality: "1:N",
      on: { local: ["missingA", "missingB"], target: ["authorEmail", "authorTenant"] },
    };
    const childAuthor: RelationDef = {
      to: "User",
      cardinality: "N:1",
      on: { local: ["authorEmail", "authorTenant"], target: ["missingA", "missingB"] },
    };
    let caught: IdbContractError | undefined;
    try {
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: { User: user({ relations: { posts: parentPosts } }), Post: post({ author: childAuthor }) },
      });
    } catch (error) {
      if (error instanceof IdbContractError) caught = error;
      else throw error;
    }
    expect(caught?.diagnostics).toEqual([
      {
        code: "IDB_INVALID_RELATION",
        message: 'Relation "Post.author" references fields (missingA, missingB), which are not declared on "User".',
        at: ["models", "Post", "fields", "author"],
      },
    ]);
  });

  it("does not emit IDB_NON_UNIQUE_RELATION_REFERENCE when a referenced field is excluded in client projection", () => {
    let caught: IdbContractError | undefined;
    try {
      defineContract(
        {
          family: idbFamilyPack,
          target: idbTargetPack,
          models: { User: user({ excludeFields: ["email"] }), Post: post() },
        },
        { projection: "client" }
      );
    } catch (error) {
      if (error instanceof IdbContractError) caught = error;
      else throw error;
    }
    expect(caught?.diagnostics.map(({ code }) => code)).toEqual(["IDB_CANNOT_EXCLUDE_RELATION_FIELD"]);
  });

  it.each([
    ["a single-field unique index", { byEmail: { keyPath: "email", unique: true } }, ["authorEmail"], ["email"]],
    [
      "a compound unique index in another order",
      { byTenantEmail: { keyPath: ["tenant", "email"], unique: true } },
      ["authorEmail", "authorTenant"],
      ["email", "tenant"],
    ],
  ] as const)("accepts references covered by %s", (_, indexes, local, target) => {
    const relation: RelationDef = { to: "User", cardinality: "N:1", on: { local, target } };
    expect(diagnostics({ User: user({ indexes }), Post: post({ author: relation }) })).toEqual([]);
  });

  it.each([
    ["a non-unique index", { byEmail: { keyPath: "email" } }],
    ["a multiEntry unique index", { byEmail: { keyPath: "email", unique: true, multiEntry: true } }],
    ["a wider unique index", { byTenantEmail: { keyPath: ["tenant", "email"], unique: true } }],
  ] as const)("refuses references covered only by %s", (_, indexes) => {
    expect(diagnostics({ User: user({ indexes }), Post: post() })).toEqual([["models", "Post", "fields", "author"]]);
  });

  it("refuses a reference to one field of a compound primary key", () => {
    expect(diagnostics({ User: user({ key: ["tenant", "email"] }), Post: post() })).toEqual([
      ["models", "Post", "fields", "author"],
    ]);
  });

  it("reports a non-unique self-relation once, on its foreign-key side", () => {
    const node: ModelDef = {
      store: "nodes",
      key: "id",
      fields: { id: "String", code: "String", parentCode: "String?" },
      relations: {
        parent: { to: "Node", cardinality: "N:1", on: { local: ["parentCode"], target: ["code"] } },
        kids: { to: "Node", cardinality: "1:N", on: { local: ["code"], target: ["parentCode"] } },
      },
    };
    expect(diagnostics({ Node: node })).toEqual([["models", "Node", "fields", "parent"]]);
  });

  it("checks a one-to-one: the N:1 side's reference, and the 1:1 side's foreign key", () => {
    const profile = (target: string, unique = true): ModelDef => ({
      store: "profiles",
      key: "id",
      fields: { id: "String", userKey: "String" },
      ...(unique ? { indexes: { byUserKey: { keyPath: "userKey", unique: true } } } : {}),
      relations: { user: { to: "User", cardinality: "N:1", on: { local: ["userKey"], target: [target] } } },
    });
    const parent: Record<string, RelationDef> = {
      profile: { to: "Profile", cardinality: "1:1", on: { local: ["id"], target: ["userKey"] } },
    };
    expect(diagnostics({ User: user({ relations: parent }), Profile: profile("id") })).toEqual([]);
    expect(diagnostics({ User: user(), Profile: profile("email") })).toEqual([["models", "Profile", "fields", "user"]]);
    // Several profiles could point at one user, so the 1:1 side is no one-to-one.
    expect(() =>
      defineContract({
        family: idbFamilyPack,
        target: idbTargetPack,
        models: { User: user({ relations: parent }), Profile: profile("id", false) },
      })
    ).toThrow(
      /IDB_INVALID_RELATION: Relation "User.profile" is one-to-one, but the foreign key on "Profile" \("userKey"\) isn't unique/
    );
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
        ref: { namespace: "unbound", entry: "rows", field: "v" },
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
        ref: { namespace: "unbound", entry: "rows", field: "v" },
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
    relation: Pick<RelationDef, "index" | "nullable"> = {},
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
            author: {
              to: "User",
              cardinality,
              on: { local: ["authorId"], target: ["id"] },
              ...relation,
            } as RelationDef,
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

  it("indexes only the foreign key of a one-to-one, not the referenced side", () => {
    const contract = defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: {
          store: "users",
          key: "id",
          fields: { id: "String", email: "String" },
          indexes: { byEmail: { keyPath: "email", unique: true } },
          relations: {
            profile: { to: "Profile", cardinality: "1:1", on: { local: ["email"], target: ["userEmail"] } },
          },
        },
        Profile: {
          store: "profiles",
          key: "id",
          fields: { id: "String", userEmail: "String" },
          indexes: { byUserEmail: { keyPath: "userEmail", unique: true } },
          relations: { user: { to: "User", cardinality: "N:1", on: { local: ["userEmail"], target: ["email"] } } },
        },
      },
    });
    expect(contract.storage.stores["users"]?.indexes).toEqual({ byEmail: { keyPath: "email", unique: true } });
    expect(contract.storage.stores["profiles"]?.indexes).toEqual({
      byUserEmail: { keyPath: "userEmail", unique: true },
      userEmail: { keyPath: "userEmail", unique: false },
    });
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

  const ref = { namespace: "unbound", entry: "rows" } as const;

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
