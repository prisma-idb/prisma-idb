---
"@prisma-idb/target-idb": patch
"@prisma-idb/client-idb": patch
"@prisma-idb/sync-extension-idb": patch
---

IndexedDB writes and sync now reject non-JSON values in `Json` fields, including `Json[]` elements.

- **Object properties.** Omit properties with `undefined` values. Use plain objects with enumerable string-keyed data properties.
- **Arrays.** Supply a JSON value at every index. Remove extra properties, including `toJSON`.
- **Other JavaScript types.** Convert values such as `Date`, `bigint`, and `Uint8Array` to your application's JSON representation before writing them.
- **Depth and shared references.** Keep nesting within 1,000 arrays or objects. Shared references can add up to 1,000,000 units of repeated JSON data, counting values, object properties, and UTF-16 code units in strings and property names.
- **Existing `Json[]` data.** If a stored list has invalid elements, replace the whole list with valid JSON values before calling `push()`, `addToSet()`, or `pull()`.
- **Pending writes.** The ORM captures JSON input when it prepares the write. Later edits to your input object leave the captured value intact.
