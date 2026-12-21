import { describe, expect, it } from "vitest";
import { createSyncServer } from "../src/exports/server";
import {
  contractReferencingKeylessIgnored,
  contractWithUnexcludedIsland,
  cyclicContract,
  kanbanClientContract,
  kanbanContract,
  kanbanContractWithCleanAndIgnoredPaths,
  kanbanContractWithIgnored,
  kanbanContractWithIgnoredPath,
} from "./helpers";

describe("createSyncServer ownership graph", () => {
  it("accepts server-only islands but refuses their events", () => {
    const server = createSyncServer({
      contract: kanbanContract(),
      clientContract: kanbanClientContract(),
      rootModel: "User",
    });
    const [result] = server.validatePush(
      [{ id: "hidden", model: "AuditLog", operation: "delete", payload: { id: "a1" }, wireKey: "a1" }],
      { scopeKey: "u1" }
    );
    expect(result?.check).toEqual({ kind: "unknown-model" });
  });

  it("throws when a client model has no path back to root", () => {
    const { contract, clientContract } = contractWithUnexcludedIsland();

    expect(() => createSyncServer({ contract, clientContract, rootModel: "User" })).toThrow(/Tag.*no path/s);
  });

  it("throws when the ownership graph has a cycle", () => {
    const contract = cyclicContract();

    expect(() => createSyncServer({ contract, clientContract: contract, rootModel: "A" })).toThrow(/Cycle detected/);
  });

  it("reports only client models that aren't @@ignore as synced", () => {
    const server = createSyncServer({ ...kanbanContractWithIgnored(), rootModel: "User" });
    expect(["User", "Legacy", "Orphan", "Missing", "toString"].map((model) => server.isSyncedModel(model))).toEqual([
      true,
      false,
      false,
      false,
      false,
    ]);
  });

  it("starts with an @@ignore model that has no path to the root, and refuses events for @@ignore models", () => {
    const server = createSyncServer({ ...kanbanContractWithIgnored(), rootModel: "User" });
    const results = server.validatePush(
      [
        { id: "e1", model: "Legacy", operation: "delete", payload: { id: "l1" }, wireKey: "l1" },
        { id: "e2", model: "Orphan", operation: "delete", payload: { id: "o1" }, wireKey: "o1" },
      ],
      { scopeKey: "u1" }
    );
    expect(results.map((result) => result.check)).toEqual([{ kind: "unknown-model" }, { kind: "unknown-model" }]);
  });

  it("starts with an @@ignore model that has no key and refuses its events", () => {
    const server = createSyncServer({ ...kanbanContractWithIgnored(), rootModel: "User" });
    const [result] = server.validatePush(
      [{ id: "e1", model: "Trail", operation: "create", payload: { note: "n", boardId: "b1" }, wireKey: 1 }],
      { scopeKey: "u1" }
    );
    expect(result?.check).toEqual({ kind: "unknown-model" });
  });

  it("refuses a push for a model whose ownership path runs through an @@ignore model with no key, naming the reason", () => {
    const server = createSyncServer({ ...contractReferencingKeylessIgnored(), rootModel: "User" });
    expect(() =>
      server.validatePush(
        [
          {
            id: "e1",
            model: "Item",
            operation: "create",
            payload: { id: "i1", userId: "u1", tagCode: "red" },
            wireKey: "i1",
          },
        ],
        { scopeKey: "u1" }
      )
    ).toThrow(
      `Model "Tag" is marked @@ignore and has no primary key, so it can't be on a synced model's ownership path.`
    );
  });

  it("refuses a pulled change for a model whose ownership path runs through an @@ignore model with no key", () => {
    const server = createSyncServer({ ...contractReferencingKeylessIgnored(), rootModel: "User" });
    expect(() =>
      server.buildPullQueries([{ changelogId: "c1", model: "Item", key: "i1" }], { scopeKey: "u1" })
    ).toThrow(
      `Model "Tag" is marked @@ignore and has no primary key, so it can't be on a synced model's ownership path.`
    );
  });

  it("counts an @ignore owning relation as an ownership path", () => {
    const server = createSyncServer({ ...kanbanContractWithIgnored(), rootModel: "User" });
    const [result] = server.validatePush(
      [{ id: "e1", model: "Note", operation: "delete", payload: { id: "n1" }, wireKey: "n1" }],
      { scopeKey: "u1" }
    );
    expect(result?.check).toMatchObject({ kind: "scoped" });
  });

  it("throws when a client model can only reach the root through an ignored model's rows", () => {
    const { contract, clientContract } = kanbanContractWithIgnoredPath();
    expect(() => createSyncServer({ contract, clientContract, rootModel: "User" })).toThrow(
      /can only reach root model "User" through an ignored model/
    );
  });

  it("accepts a client model that has a clean path alongside one through an ignored model", () => {
    const server = createSyncServer({ ...kanbanContractWithCleanAndIgnoredPaths(), rootModel: "User" });
    const [result] = server.validatePush(
      [{ id: "e1", model: "Note", operation: "delete", payload: { id: "n1" }, wireKey: "n1" }],
      { scopeKey: "u1" }
    );
    expect(result?.check).toMatchObject({ kind: "scoped" });
  });

  it("throws when rootModel is @@ignore", () => {
    const { contract, clientContract } = kanbanContractWithIgnored();
    expect(() => createSyncServer({ contract, clientContract, rootModel: "Legacy" })).toThrow(
      'Root model "Legacy" is marked @@ignore, so it never syncs and can\'t own synced rows.'
    );
  });

  it("throws when rootModel is not in the contract", () => {
    expect(() =>
      createSyncServer({ contract: kanbanContract(), clientContract: kanbanClientContract(), rootModel: "Nope" })
    ).toThrow(/Root model "Nope" is not present in the contract/);
  });

  it("throws when rootModel was excluded from the client contract", () => {
    expect(() =>
      createSyncServer({ contract: kanbanContract(), clientContract: kanbanClientContract(), rootModel: "AuditLog" })
    ).toThrow(/Root model "AuditLog" is not present in the client contract/);
  });
});
