/**
 * Unit tests for `orderDeleteSteps`: required delete/patch edges, preferred
 * patch-before-parent ordering, queue-order tie-breaking, `skip` promotion,
 * dropped patches for cascade-deleted rows, and SCC-ordered cycle breaking.
 */
import { describe, expect, it } from "vitest";
import { DeletedRows, orderDeleteSteps, type DeleteStep, type PendingPatch } from "../src/core/delete-plan";

function stepKeys(steps: readonly DeleteStep[]): string[] {
  return steps.map((step) => `${step.storeName}:${step.kind}:${String(step.key)}`);
}

describe("orderDeleteSteps", () => {
  it("runs a deferred patch after the deleted holder and before the parent that queued it", () => {
    const deleted = new DeletedRows();
    const holder = deleted.add("nodes", "0", { id: "0" }).index;
    const parent = deleted.add("nodes", "a", { id: "a" }).index;
    const patch: PendingPatch = {
      storeName: "nodes",
      key: "c",
      patch: { parentId: "system" },
      afterDeleted: [holder],
      afterPatches: [],
      beforeDeleted: parent,
      afterPatch: undefined,
    };

    expect(stepKeys(orderDeleteSteps({ deleted, pendingPatches: [patch] }))).toEqual([
      "nodes:delete:0",
      "nodes:update:c",
      "nodes:delete:a",
    ]);
  });

  it("drops the preferred beforeDeleted edge when the parent itself holds the unique entry", () => {
    const deleted = new DeletedRows();
    const parent = deleted.add("nodes", "a", { id: "a" }).index;
    const patch: PendingPatch = {
      storeName: "nodes",
      key: "c",
      patch: { parentId: "system" },
      afterDeleted: [parent],
      afterPatches: [],
      beforeDeleted: parent,
      afterPatch: undefined,
    };

    // With skip = 1, the skipped parent is still deleted here because the patch needs its slot.
    expect(stepKeys(orderDeleteSteps({ deleted, pendingPatches: [patch] }, 1))).toEqual([
      "nodes:delete:a",
      "nodes:update:c",
    ]);
  });

  it("deletes children of a promoted skipped row before the skipped row itself", () => {
    const deleted = new DeletedRows();
    const root = deleted.add("parents", "p1", { id: "p1" }).index;
    const child = deleted.add("children", "c1", { id: "c1" }).index;
    deleted.link(root, child);
    const patch: PendingPatch = {
      storeName: "parents",
      key: "p2",
      patch: { code: "sys" },
      afterDeleted: [root],
      afterPatches: [],
      beforeDeleted: root,
      afterPatch: undefined,
    };

    expect(stepKeys(orderDeleteSteps({ deleted, pendingPatches: [patch] }, 1))).toEqual([
      "children:delete:c1",
      "parents:delete:p1",
      "parents:update:p2",
    ]);
  });

  it("runs ready deferred patches in queue order and respects same-row and releasing-patch edges", () => {
    const deleted = new DeletedRows();
    const holder = deleted.add("nodes", "0", { id: "0" }).index;
    const p1 = deleted.add("nodes", "p1", { id: "p1" }).index;
    const p2 = deleted.add("nodes", "p2", { id: "p2" }).index;
    const patches: PendingPatch[] = [
      {
        storeName: "nodes",
        key: "c1",
        patch: { tag: "t_sys" },
        afterDeleted: [holder],
        afterPatches: [],
        beforeDeleted: p1,
        afterPatch: undefined,
      },
      {
        storeName: "nodes",
        key: "c2",
        patch: { tag: "t_old" },
        afterDeleted: [],
        afterPatches: [0],
        beforeDeleted: p2,
        afterPatch: undefined,
      },
      {
        storeName: "nodes",
        key: "c1",
        patch: { note: "second" },
        afterDeleted: [],
        afterPatches: [],
        beforeDeleted: p1,
        afterPatch: 0,
      },
    ];

    const steps = stepKeys(orderDeleteSteps({ deleted, pendingPatches: patches }));
    expect(steps.indexOf("nodes:delete:0")).toBeLessThan(steps.indexOf("nodes:update:c1"));
    expect(steps.indexOf("nodes:update:c1")).toBeLessThan(steps.indexOf("nodes:update:c2"));
    expect(steps.indexOf("nodes:update:c2")).toBeLessThan(steps.lastIndexOf("nodes:update:c1"));
  });

  it("drops a patch for a row deleted later, keeps its parent link, and redirects downstream waiters to its delete", () => {
    const deleted = new DeletedRows();
    const holder = deleted.add("nodes", "0", { id: "0" }).index;
    const a = deleted.add("nodes", "a", { id: "a" }).index;
    const b = deleted.add("nodes", "b", { id: "b" }).index;
    const c = deleted.add("nodes", "c", { id: "c" }).index;
    deleted.link(b, c);
    const patches: PendingPatch[] = [
      {
        storeName: "nodes",
        key: "c",
        patch: { tag: "t_sys" },
        afterDeleted: [holder],
        afterPatches: [],
        beforeDeleted: a,
        afterPatch: undefined,
      },
      {
        storeName: "nodes",
        key: "d",
        patch: { tag: "t_old" },
        afterDeleted: [],
        afterPatches: [0],
        beforeDeleted: b,
        afterPatch: undefined,
      },
    ];

    const steps = stepKeys(orderDeleteSteps({ deleted, pendingPatches: patches }));
    expect(steps).not.toContain("nodes:update:c");
    expect(steps.indexOf("nodes:delete:c")).toBeLessThan(steps.indexOf("nodes:delete:a"));
    expect(steps.indexOf("nodes:delete:c")).toBeLessThan(steps.indexOf("nodes:delete:b"));
    expect(steps.indexOf("nodes:delete:c")).toBeLessThan(steps.indexOf("nodes:update:d"));
  });

  it("breaks cycles in component order so a referenced cycle or row is deleted after the cycle referencing it", () => {
    const deleted = new DeletedRows();
    const holder = deleted.add("nodes", "0", { id: "0" }).index;
    const x = deleted.add("nodes", "X", { id: "X" }).index;
    const a2 = deleted.add("nodes", "a2", { id: "a2" }).index;
    const y = deleted.add("nodes", "Y", { id: "Y" }).index;
    const b = deleted.add("nodes", "b", { id: "b" }).index;
    const p = deleted.add("nodes", "p", { id: "p" }).index;
    // Cycle 1: X <-> a2. Cycle 2: Y <-> b. Y also references X, so Y's cycle must go first.
    deleted.link(x, a2);
    deleted.link(a2, x);
    deleted.link(y, b);
    deleted.link(b, y);
    deleted.link(x, y);
    const patch: PendingPatch = {
      storeName: "nodes",
      key: "c",
      patch: { parentId: "system" },
      afterDeleted: [holder],
      afterPatches: [],
      beforeDeleted: p,
      afterPatch: undefined,
    };

    const steps = stepKeys(orderDeleteSteps({ deleted, pendingPatches: [patch] }));
    expect(steps.indexOf("nodes:delete:Y")).toBeGreaterThanOrEqual(0);
    expect(steps.indexOf("nodes:delete:Y")).toBeLessThan(steps.indexOf("nodes:delete:X"));
  });
});
