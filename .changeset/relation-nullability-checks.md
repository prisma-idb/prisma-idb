---
"@prisma-idb/family-idb": patch
---

Breaking: PSL and TypeScript authoring now refuse a to-one relation, `SetNull` or `SetDefault` action that contradicts its foreign key, as upstream Prisma does. Most cases report `IDB_INVALID_RELATION`. Before, such a contract built, and the client could return `null` for a required relation or fail at runtime when an action had no valid value to write.

- **Nullability.** A relation that holds the foreign key must be optional when any foreign-key field is optional, and required when every foreign-key field is required. In TypeScript, an explicit `nullable` on an `"N:1"` must agree.
- **`SetNull`.** `onDelete: SetNull` or `onUpdate: SetNull` fails when a foreign-key field is required. Make the foreign-key fields and the relation optional, or choose another action.
- **`SetDefault`.** `onDelete: SetDefault` or `onUpdate: SetDefault` fails when a required foreign-key field has no literal default. A generated default, such as `autoincrement()`, doesn't count. Add a literal default, or choose another action.
- **One-to-one.** In TypeScript, a `"1:1"` relation is the referenced side and now defaults to optional. `nullable: false` on it fails. The foreign key it pairs with, on the other model, needs a primary key or a unique, non-`multiEntry` index over exactly its fields. A `"1:1"` written on the side that holds the foreign key is refused when it is required, or when its own fields aren't unique (`IDB_NON_UNIQUE_RELATION_REFERENCE`). Both errors say to declare that side as `"N:1"`.
- **Indexes.** A `"1:1"` relation no longer gets a foreign-key index over its own fields, since it holds no foreign key. A contract whose `"1:1"` relation added that index gets a new storage hash, and its next migration drops the index.
