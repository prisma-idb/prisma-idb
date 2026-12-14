---
"@prisma-idb/family-idb": patch
---

Breaking: PSL and TypeScript authoring now report `IDB_INVALID_RELATION` for a to-one relation or `SetNull` action that contradicts its foreign-key fields.

- A to-one relation on the foreign-key side must be optional when any foreign-key field is optional, and required when every foreign-key field is required.
- `onDelete: SetNull` or `onUpdate: SetNull` fails when a foreign-key field is required. Make every foreign-key field and the relation optional, or choose another action such as `Restrict`.
- In TypeScript, declare a one-to-one on a non-primary unique key as `N:1` on the model that holds the foreign key and a reciprocal `1:1` on the referenced model. Either side of the pair can declare the referential actions, which apply to the foreign-key fields.
