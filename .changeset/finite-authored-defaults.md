---
"@prisma-idb/family-idb": patch
---

Schema authoring rejects a non-finite `Float` default before writing the contract. This applies to PSL and to TypeScript `defaults` and `fieldDefaults`. Use a finite number for the default.

A client build now checks the defaults of fields and models it excludes, so it refuses what a full build refuses:

- A non-finite `Float` default.
- An `Int` default outside the int32 range.
- A quoted `Decimal` default in PSL, or a non-finite `Decimal` default in TypeScript.
