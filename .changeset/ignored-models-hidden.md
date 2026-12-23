---
"@prisma-idb/target-idb": minor
"@prisma-idb/family-idb": minor
"@prisma-idb/client-idb": minor
---

TypeScript contracts can hide a model or relation from the client with `ignored: true` and keep its data and referential actions.

- **TypeScript.** Set `ignored: true` on a model or relation to hide it from the client. A relation flag hides only that direction.
- **PSL.** `@@ignore` and `@ignore` work as before: `@@ignore` removes the model and its store from the contract.
- **Contract metadata.** An ignored model's storage has `ignored: true`. Each model's storage lists its hidden relations in `ignoredRelations`.
- **Client access.** Ignored models have no accessor. The client omits hidden relations from `include()` and nested-write types and rejects attempts to use them at runtime.
- **Referential actions.** Foreign-key checks and cascades still reach ignored rows.
