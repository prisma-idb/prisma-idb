---
"@prisma-idb/family-idb": patch
"@prisma-idb/client-idb": patch
---

Contract validation refuses a `"1:1"` or `"1:N"` relation that no `"N:1"` relation pairs with, so every relation has a foreign key that the client checks.

- **Breaking: unpaired relations.** In TypeScript, a `"1:1"` or `"1:N"` relation must pair with an `"N:1"` relation on the other model that points back over the same fields, as a backrelation must in PSL. Without one it fails with `IDB_UNRESOLVED_BACKRELATION`. This includes a `"1:1"` written on the side that holds the foreign key, and two relations that point at each other without an `"N:1"`. Before, such a contract built, but the client checked no writes to the foreign key. Declare the foreign key on one side with cardinality `"N:1"`.
- **Breaking: undeclared fields.** A `"1:N"` relation whose `on.target` names a field the other model doesn't declare now fails with `IDB_INVALID_RELATION`, as a `"1:1"` does.
- **Breaking: one code for PSL and TypeScript.** A PSL singular backrelation without `@relation` that no relation points back at now reports `IDB_UNRESOLVED_BACKRELATION`, as a list backrelation does. Before, it reported `IDB_MISSING_RELATION_ATTRIBUTE`, which is removed.
- **Messages.** The `IDB_UNRESOLVED_BACKRELATION` message now shows the fix in both PSL and TypeScript. The messages for a required `"1:1"`, for a non-unique reference and for `onDelete` or `onUpdate` on a `"1:1"` no longer suggest turning the `"1:1"` into the side that holds the foreign key, since a `"1:1"` now always pairs with one.
- **Client.** The client no longer runs default `NoAction` checks for an unpaired relation, since authoring no longer emits one. A contract emitted before this release still loads without those checks, so deleting a parent, or changing a field its children point at, leaves the children unchanged. Emit the contract again to see the error, and declare the `"N:1"` side.
