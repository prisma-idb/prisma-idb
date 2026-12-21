---
"@prisma-idb/target-idb": minor
"@prisma-idb/family-idb": minor
"@prisma-idb/client-idb": minor
---

IndexedDB keeps ignored models and relations in the contract so their data and referential actions still work.

- **TypeScript.** Set `ignored: true` on a model or relation to hide it from the client. A relation flag hides only that direction.
- **Contract metadata.** An ignored model's storage has `ignored: true`. Each model's storage lists its hidden relations in `ignoredRelations`.
- **Client access.** Ignored models have no accessor. The client omits hidden relations from `include()` and nested-write types and rejects attempts to use them at runtime.
- **Referential actions.** Foreign-key checks and cascades still reach ignored rows.
