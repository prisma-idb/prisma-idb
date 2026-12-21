import { describe, expect, it } from "vitest";
import { defineContract } from "@prisma-idb/family-idb/contract-ts";
import idbFamilyPack from "@prisma-idb/family-idb/pack";
import idbTargetPack from "@prisma-idb/target-idb/pack";
import { OUT_OF_LINE_KEY } from "@prisma-idb/driver-idb/runtime";
import { extractKeyFromRow, getKeyPath } from "../src/exports/orm";

const contract = defineContract({
  family: idbFamilyPack,
  target: idbTargetPack,
  models: {
    User: { store: "users", key: "userId", fields: { userId: "String" } },
    Membership: {
      store: "memberships",
      key: ["orgId", "userId"],
      fields: { orgId: "String", userId: "String" },
    },
  },
});

describe("getKeyPath", () => {
  it("returns a single-field key as a string, even when it isn't named id", () => {
    expect(getKeyPath(contract, "User")).toBe("userId");
  });

  it("returns a compound key as an ordered array", () => {
    expect(getKeyPath(contract, "Membership")).toEqual(["orgId", "userId"]);
  });

  it("throws for an unknown model instead of guessing a key name", () => {
    expect(() => getKeyPath(contract, "Nope")).toThrow('Model "Nope" has no storage.keyPath');
  });

  it("returns undefined for an ignored model whose store has no key path, and reads its key from the row", () => {
    const keyless = structuredClone(contract) as typeof contract;
    const models = (keyless.domain as unknown as { namespaces: Record<string, { models: Record<string, unknown> }> })
      .namespaces;
    (Object.values(models)[0]!.models["User"] as { storage: Record<string, unknown> }).storage = {
      storeName: "users",
      ignored: true,
    };
    expect(getKeyPath(keyless, "User")).toBeUndefined();
    expect(extractKeyFromRow({ userId: "u1", [OUT_OF_LINE_KEY]: 7 }, undefined)).toBe(7);
    expect(() => extractKeyFromRow({ userId: "u1" }, undefined)).toThrow(
      "A row of a store without a key path was read without its primary key."
    );
  });

  it("throws when a model's storage has no keyPath", () => {
    const broken = structuredClone(contract) as typeof contract;
    const models = (broken.domain as unknown as { namespaces: Record<string, { models: Record<string, unknown> }> })
      .namespaces;
    const ns = Object.values(models)[0]!;
    (ns.models["User"] as { storage: Record<string, unknown> }).storage = {};
    expect(() => getKeyPath(broken, "User")).toThrow('Model "User" has no storage.keyPath');
  });
});
