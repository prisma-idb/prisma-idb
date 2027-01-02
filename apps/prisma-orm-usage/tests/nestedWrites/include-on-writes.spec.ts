/**
 * A write with `include()` keeps its transaction open while it reads the relations it returns.
 * These fail if a browser commits that transaction before the last read or after a stray `await`.
 */
import { expect, test } from "../helpers";

const user = `{ id: "u1", name: "U", email: "u@x.com", bio: null, score: 0, active: true, joinedAt: new Date() }`;
const post = (id: string) =>
  `{ id: "${id}", title: "${id}", content: null, views: 0, published: false, createdAt: new Date(), authorId: "u1" }`;

test.describe("include() on writes", () => {
  test("returns the relations of created, updated and deleted rows", async ({ runner }) => {
    await runner.run(`orm.users.create(${user})`);

    expect(await runner.run(`orm.posts.include("author").create(${post("p1")})`)).toMatchObject({
      id: "p1",
      author: { id: "u1" },
    });
    expect(await runner.run(`orm.posts.include("author").createAll([${post("p2")}, ${post("p3")}])`)).toMatchObject([
      { id: "p2", author: { id: "u1" } },
      { id: "p3", author: { id: "u1" } },
    ]);
    expect(
      await runner.run(`orm.users.where({ id: "u1" }).select("name").include("posts").updateFirst({ name: "New" })`)
    ).toEqual({ name: "New", posts: ["p1", "p2", "p3"].map((id) => expect.objectContaining({ id })) });
    expect(await runner.run(`orm.users.include("posts").delete("u1")`)).toMatchObject({
      id: "u1",
      posts: [{ id: "p1" }, { id: "p2" }, { id: "p3" }],
    });
    expect(await runner.run(`orm.posts.all()`)).toEqual([]);
  });
});
