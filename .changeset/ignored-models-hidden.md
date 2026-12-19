---
"@prisma-idb/target-idb": minor
"@prisma-idb/client-idb": minor
---

IndexedDB keeps ignored models and relations in the contract so their data and referential actions still work.

- **Contract metadata.** Model and relation storage expose an `ignored` flag.
- **Client access.** Ignored models have no accessor. The client omits hidden relations from `include()` and nested-write types and rejects attempts to use them at runtime.
- **Referential actions.** Foreign-key checks and cascades still reach ignored rows.
