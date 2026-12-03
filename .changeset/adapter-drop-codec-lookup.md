---
"@prisma-idb/adapter-idb": minor
"@prisma-idb/client-idb": patch
"@prisma-idb/sync-extension-idb": patch
---

`new IdbAdapter()` no longer takes a codec lookup.

- The adapter never read the lookup, so query plans and results are the same as before.
- If you construct `IdbAdapter` yourself, remove the argument: `new IdbAdapter(idbCodecLookup)` becomes `new IdbAdapter()`. TypeScript reports the old call as an error.
