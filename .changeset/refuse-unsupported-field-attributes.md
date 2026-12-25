---
"@prisma-idb/family-idb": patch
---

PSL attributes that IDB would drop are now refused instead of ignored:

- A field attribute IDB doesn't support, such as `@madeUp`, fails with `PSL_UNSUPPORTED_FIELD_ATTRIBUTE`. A model attribute IDB doesn't support, such as `@@fulltext`, fails with `PSL_UNSUPPORTED_MODEL_ATTRIBUTE`. `@map` is still accepted, so one schema can serve IndexedDB and SQL.
- `@db.*` and `@@schema` are refused with the same two codes. Before, IDB ignored them. Prisma 8 refuses both for SQL too, so remove them from the schema.
- An enum attribute other than `@@type`, such as `@@schema`, fails with `PSL_EXTENSION_UNKNOWN_BLOCK_ATTRIBUTE`. IDB ignores `@@type`, because it stores every enum as a string.
- A repeated `@default`, `@id`, `@unique`, `@relation`, `@onCreate`, `@onUpdate`, `@idb.exclude`, `@@map`, `@@id` or `@@idb.exclude` fails with `PSL_DUPLICATE_ATTRIBUTE`. Before, the first one won silently. A repeated `@onCreate` or `@onUpdate` is reported even when the first one fails to bind.
- `@relation` on a field whose type isn't a model fails with `IDB_INVALID_RELATION`.
- `@id`, `@unique`, `@default`, `@onCreate` or `@onUpdate` on a relation field fails with `PSL_UNSUPPORTED_FIELD_ATTRIBUTE`. Relation-field `@id`, `@unique` and `@default` previously had no effect. A generator on a relation field now reports the placement error.

These checks, and the refusal of `@updatedAt`, also cover fields and models marked `@idb.exclude` or `@@idb.exclude`, so a schema fails the same way when you emit the client contract and the full one.

This narrows the PSL that compiles: a schema that compiled before can now fail. Remove the attribute IDB reports.
