/**
 * Phase 6.2 — createAndCount()
 *
 * Inserts multiple records in a single atomic batch and returns only the count.
 */
import { expect, test } from "../helpers";

test.describe("createAndCount()", () => {
  test("returns count of inserted records", async ({ runner }) => {
    const n = await runner.run(`
      orm.users.createAndCount([
        { id: "u1", name: "Alice", email: "a@x.com", bio: null, score: 10, active: true, joinedAt: new Date() },
        { id: "u2", name: "Bob",   email: "b@x.com", bio: null, score: 20, active: true, joinedAt: new Date() },
      ])
    `);
    expect(n).toBe(2);
  });

  test("returns 0 for empty input", async ({ runner }) => {
    const n = await runner.run(`orm.users.createAndCount([])`);
    expect(n).toBe(0);
  });

  test("actually persists records even when using createAndCount", async ({ runner }) => {
    await runner.run(`
      orm.users.createAndCount([
        { id: "u1", name: "Alice", email: "a@x.com", bio: null, score: 10, active: true, joinedAt: new Date() },
      ])
    `);
    const row = (await runner.run(`orm.users.findUnique("u1")`)) as Record<string, unknown>;
    expect(row).toMatchObject({ id: "u1", name: "Alice" });
  });

  test("returns exact count for 3+ records", async ({ runner }) => {
    // Every post's author must exist: createAll checks foreign keys.
    await runner.run(`
      orm.users.createAll([
        { id: "u1", name: "Alice", email: "a@x.com", bio: null, score: 10, active: true,  joinedAt: new Date() },
        { id: "u2", name: "Bob",   email: "b@x.com", bio: null, score: 20, active: false, joinedAt: new Date() },
      ])
    `);
    const n = await runner.run(`
      orm.posts.createAndCount([
        { id: "p1", authorId: "u1", title: "A", content: null, views: 0, published: true,  createdAt: new Date() },
        { id: "p2", authorId: "u1", title: "B", content: null, views: 1, published: false, createdAt: new Date() },
        { id: "p3", authorId: "u2", title: "C", content: null, views: 2, published: true,  createdAt: new Date() },
      ])
    `);
    expect(n).toBe(3);
  });
});
