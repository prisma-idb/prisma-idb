---
"@prisma-idb/family-idb": patch
---

PSL pairs backrelations with their foreign keys as upstream Prisma does, and refuses the backrelation declarations upstream refuses.

- A backrelation pairs with the foreign key that has the same `@relation("...")` name. Before, the name was ignored and every backrelation between two models joined through the last foreign key declared, so `written Post[] @relation("Written")` and `edited Post[] @relation("Edited")` both joined on `editorId`. An empty name, `@relation("")`, counts as no name.
- PSL accepts a singular backrelation as the other side of a one-to-one. `profile Profile?` on `User` pairs with `user User @relation(fields: [userId], references: [id])` on `Profile` and lowers to the same `1:1` relation as TypeScript. Before, it failed with `IDB_MISSING_RELATION_ATTRIBUTE`, or with `IDB_INVALID_RELATION` when it had `@relation("...")`.
- A singular backrelation must be optional, and its foreign key must be unique, or it fails with `IDB_INVALID_RELATION`. Several singular backrelations can point to the same unambiguous foreign key, as list backrelations already could.
- A named backrelation that matches no relation name reports `IDB_UNRESOLVED_BACKRELATION` with the names it found. If the owning relation omits `fields` or `references`, names an unknown referenced field, or references a navigation field, the diagnostic names the owning relation, without a second unresolved diagnostic for the first matching backrelation.
- Breaking: a backrelation that matches several foreign keys fails with `IDB_AMBIGUOUS_BACKRELATION`, for example an unnamed `posts Post[]` when `Post` has both an `author` and an `editor` relation to `User`. Name both sides with the same `@relation("...")`.
- Breaking: a backrelation that declares `onDelete` or `onUpdate` fails with `IDB_INVALID_RELATION`, and one with another attribute such as `@default` or `@unique` fails with `PSL_UNSUPPORTED_FIELD_ATTRIBUTE`. A list relation field that declares `fields` or `references` also fails with `IDB_INVALID_RELATION`. Before, the interpreter could accept these arguments when it found a matching foreign key on the other side.
