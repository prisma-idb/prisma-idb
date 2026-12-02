---
"@prisma-idb/family-idb": patch
---

Breaking: TypeScript one-to-one relations now validate the direction and uniqueness of their joins.

- The referenced side of a one-to-one defaults to optional, and `nullable: false` on it fails with `IDB_INVALID_RELATION`. Before, its type could be non-null even when loading the relation returned `null`.
- A reciprocal `N:1` or `1:N` declares which side holds the foreign key, even when the local fields are also a primary key. Without one, a join on the local primary key identifies the referenced side.
- A one-to-one foreign key and the tuple it references must each have a primary key or a unique index over their fields, or authoring fails with `IDB_INVALID_RELATION`. A compound join can list the same field pairs in any order.
- A `1:1` with no identifiable foreign-key owner fails with `IDB_INVALID_RELATION` when it declares `onDelete` or `onUpdate`. Declare `N:1` on the model that holds the foreign key instead.
- A `1:1` with no owner still needs a unique target tuple, so `include()` can return a single match.
