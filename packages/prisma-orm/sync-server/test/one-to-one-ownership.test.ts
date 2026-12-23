import { describe, expect, it } from "vitest";
import { defineContract } from "@prisma-idb/family-idb/contract-ts";
import idbFamilyPack from "@prisma-idb/family-idb/pack";
import idbTargetPack from "@prisma-idb/target-idb/pack";
import {
  buildOwnershipDag,
  buildPullQueries,
  createSyncServer,
  defaultGetKeyField,
  resolveAuthorizationPaths,
  validatePush,
} from "../src/exports/server";
import type { SyncServerContract } from "../src/core/ownership-dag";

/**
 * `Profile.user` is a 1:1 that owns the foreign key `userId`, recorded the way
 * a Prisma 8 SQL contract records it: a table foreign key on `user_id`. The
 * IndexedDB builder only accepts a foreign key on an `N:1`, so the relation is
 * built as one and then given the SQL contract's `1:1`.
 */
function contract(withForeignKey: boolean, targetNamespace: string | null = "public"): SyncServerContract {
  const built = structuredClone(
    defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: { store: "users", key: "id", fields: { id: "String" } },
        Profile: {
          store: "profiles",
          key: "id",
          fields: { id: "String", userId: "String" },
          indexes: { byUser: { keyPath: "userId", unique: true } },
          relations: { user: { to: "User", cardinality: "N:1", on: { local: ["userId"], target: ["id"] } } },
        },
      },
    })
  ) as unknown as {
    domain: {
      namespaces: Record<
        string,
        {
          models: Record<
            string,
            { storage: Record<string, unknown>; relations: Record<string, { cardinality: string }> }
          >;
        }
      >;
    };
    storage: { namespaces: Record<string, unknown> };
  };
  const models = built.domain.namespaces["unbound"]!.models;
  models["Profile"]!.relations["user"]!.cardinality = "1:1";
  models["User"]!.storage = { ...models["User"]!.storage, namespaceId: "public", table: "user", fields: {} };
  models["Profile"]!.storage = {
    ...models["Profile"]!.storage,
    namespaceId: "public",
    table: "profile",
    fields: { userId: { column: "user_id" } },
  };
  built.storage.namespaces["public"] = {
    entries: {
      table: {
        user: { foreignKeys: [] },
        profile: {
          foreignKeys: withForeignKey
            ? [
                {
                  source: { columns: ["user_id"] },
                  target: {
                    ...(targetNamespace === null ? {} : { namespaceId: targetNamespace }),
                    tableName: "user",
                    columns: ["id"],
                  },
                },
              ]
            : [],
        },
      },
    },
  };
  return built as unknown as SyncServerContract;
}

describe("a one-to-one foreign key", () => {
  it("carries ownership from the side whose table holds the foreign key", () => {
    const owned = contract(true);
    expect(resolveAuthorizationPaths(owned, "User", "Profile")).toEqual([["user"]]);
    expect(() => createSyncServer({ contract: owned, clientContract: owned, rootModel: "User" })).not.toThrow();
  });

  it("follows shared primary keys without treating the inverse as an owner", () => {
    // Construct the storage facts directly because the SQL emitter checks
    // inverse nullability against any foreign key on the same columns.
    const shared = structuredClone(contract(true)) as unknown as {
      domain: { namespaces: Record<string, { models: Record<string, unknown> }> };
      storage: { namespaces: Record<string, unknown> };
    };
    const relation = (model: string) => ({
      cardinality: "1:1",
      to: { model },
      on: { localFields: ["id"], targetFields: ["id"] },
    });
    const model = (table: string, relations: Record<string, unknown>) => ({
      storage: { namespaceId: "public", table },
      relations,
    });
    shared.domain.namespaces["unbound"]!.models = {
      A: model("A", { b: relation("B") }),
      B: model("B", { a: relation("A"), c: relation("C") }),
      C: model("C", { b: relation("B") }),
    };
    const fk = (tableName: string) => ({
      source: { columns: ["id"] },
      target: { namespaceId: "public", tableName, columns: ["id"] },
    });
    shared.storage.namespaces["public"] = {
      entries: { table: { A: { foreignKeys: [] }, B: { foreignKeys: [fk("A")] }, C: { foreignKeys: [fk("B")] } } },
    };
    const chain = shared as unknown as SyncServerContract;
    expect(buildOwnershipDag(chain, chain, "A").edges.get("B")).toEqual(new Set(["A"]));
    expect(resolveAuthorizationPaths(chain, "A", "C")).toEqual([["b", "a"]]);
    expect(resolveAuthorizationPaths(chain, "C", "B")).toEqual([]);
  });

  it.each(["auth", null])("requires the target namespace to match (%s)", (namespace) => {
    expect(resolveAuthorizationPaths(contract(true, namespace), "User", "Profile")).toEqual([]);
  });

  it("carries nothing from a 1:1 whose table declares no foreign key", () => {
    const unowned = contract(false);
    expect(resolveAuthorizationPaths(unowned, "User", "Profile")).toEqual([]);
    expect(() => createSyncServer({ contract: unowned, clientContract: unowned, rootModel: "User" })).toThrow(
      /Profile.*no path/s
    );
  });
});

/**
 * `Profile.user` joins `User` on `userId` (the key) or on `userEmail` (a unique column that isn't
 * the key), as a SQL contract records either one. The ownership walk reads each parent by its key.
 * The relation is built as an `N:1`, which the IndexedDB builder requires, then given `cardinality`.
 */
function contractJoiningOn(cardinality: "1:1" | "N:1", targetField: "id" | "email"): SyncServerContract {
  const local = targetField === "id" ? "userId" : "userEmail";
  const built = structuredClone(
    defineContract({
      family: idbFamilyPack,
      target: idbTargetPack,
      models: {
        User: {
          store: "users",
          key: "id",
          fields: { id: "String", email: "String" },
          indexes: { byEmail: { keyPath: "email", unique: true } },
        },
        Profile: {
          store: "profiles",
          key: "id",
          fields: { id: "String", userId: "String", userEmail: "String" },
          indexes: {
            byUser: { keyPath: "userId", unique: true },
            byUserEmail: { keyPath: "userEmail", unique: true },
          },
          relations: { user: { to: "User", cardinality: "N:1", on: { local: [local], target: [targetField] } } },
        },
      },
    })
  ) as unknown as {
    domain: {
      namespaces: Record<
        string,
        {
          models: Record<
            string,
            { storage: Record<string, unknown>; relations: Record<string, { cardinality: string }> }
          >;
        }
      >;
    };
    storage: { namespaces: Record<string, unknown> };
  };
  const models = built.domain.namespaces["unbound"]!.models;
  models["Profile"]!.relations["user"]!.cardinality = cardinality;
  models["User"]!.storage = { ...models["User"]!.storage, namespaceId: "public", table: "user", fields: {} };
  models["Profile"]!.storage = {
    ...models["Profile"]!.storage,
    namespaceId: "public",
    table: "profile",
    fields: { userId: { column: "user_id" }, userEmail: { column: "user_email" } },
  };
  built.storage.namespaces["public"] = {
    entries: {
      table: {
        user: { foreignKeys: [] },
        profile: {
          foreignKeys: [
            {
              source: { columns: [local === "userId" ? "user_id" : "user_email"] },
              target: { namespaceId: "public", tableName: "user", columns: [targetField] },
            },
          ],
        },
      },
    },
  };
  return built as unknown as SyncServerContract;
}

describe("an owning relation that joins a parent on a column other than its key", () => {
  const deleteProfile = [
    { id: "e1", model: "Profile", operation: "delete" as const, payload: { id: "p1" }, wireKey: "p1" },
  ];

  it.each(["1:1", "N:1"] as const)("refuses a %s join when validating a delete", (cardinality) => {
    const joined = contractJoiningOn(cardinality, "email");
    const dag = buildOwnershipDag(joined, joined, "User");
    expect(() => validatePush(dag, joined, joined, defaultGetKeyField, deleteProfile, { scopeKey: "bob" })).toThrow(
      /Unsupported tenant parent join "Profile\.user"/
    );
  });

  it.each(["1:1", "N:1"] as const)("refuses a %s join when building a pull check", (cardinality) => {
    const joined = contractJoiningOn(cardinality, "email");
    const dag = buildOwnershipDag(joined, joined, "User");
    expect(() =>
      buildPullQueries(dag, joined, defaultGetKeyField, [{ changelogId: "1", model: "Profile", key: "p1" }], {
        scopeKey: "bob",
      })
    ).toThrow(/Unsupported tenant parent join "Profile\.user"/);
  });

  it.each(["1:1", "N:1"] as const)("still authorizes a %s join on the parent's key", (cardinality) => {
    const keyed = contractJoiningOn(cardinality, "id");
    const dag = buildOwnershipDag(keyed, keyed, "User");
    expect(validatePush(dag, keyed, keyed, defaultGetKeyField, deleteProfile, { scopeKey: "bob" })).toMatchObject([
      { check: { kind: "scoped", paths: [["user"]] } },
    ]);
    expect(
      buildPullQueries(dag, keyed, defaultGetKeyField, [{ changelogId: "1", model: "Profile", key: "p1" }], {
        scopeKey: "bob",
      })
    ).toMatchObject([{ check: { kind: "scoped", paths: [["user"]] } }]);
  });
});
