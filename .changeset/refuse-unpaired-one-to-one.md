---
"@prisma-idb/family-idb": patch
"@prisma-idb/client-idb": patch
---

Only an `"N:1"` relation gives a contract a foreign key: a `"1:1"` relation without one is refused, and a `"1:N"` relation without one is no longer enforced.

- **Breaking: unpaired `"1:1"` relations.** A TypeScript `"1:1"` relation must pair with an `"N:1"` relation on the other model that points back over the same fields. Without one it fails with `IDB_UNRESOLVED_BACKRELATION`. This includes a `"1:1"` written on the side that holds the foreign key, and two `"1:1"` relations that point at each other. Before, such a contract built. The client checked no writes to the foreign key, and checked deletes only when the `"1:1"` joined on its own model's primary key. Declare the foreign key on one side with cardinality `"N:1"`.
- **Breaking: one code for PSL and TypeScript.** A PSL singular backrelation without `@relation` that no relation points back at now reports `IDB_UNRESOLVED_BACKRELATION`, as a list backrelation does. Before, it reported `IDB_MISSING_RELATION_ATTRIBUTE`, which is removed.
- **Messages.** The `IDB_UNRESOLVED_BACKRELATION` message now shows the fix in both PSL and TypeScript. The messages for a required `"1:1"`, for a non-unique reference and for `onDelete` or `onUpdate` on a `"1:1"` no longer suggest turning the `"1:1"` into the side that holds the foreign key, since a `"1:1"` now always pairs with one.
- **Breaking: unpaired `"1:N"` relations.** A TypeScript `"1:N"` relation with no `"N:1"` relation on the other model still builds, but has no foreign key, as with `hasMany` in upstream Prisma. Before, the client refused to delete a parent, or change a field its children point at, while children existed. Now both succeed and leave the children unchanged. Declare the `"N:1"` side to keep the check.
- **Client.** The client no longer runs the default `NoAction` delete check of an unpaired `"1:1"` that joins on its model's primary key, since authoring no longer emits one. A contract emitted before this release still loads without that check, so deleting the parent row leaves the other row behind. Emit the contract again to see the error, and declare the `"N:1"` side.
