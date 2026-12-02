---
"@prisma-idb/client-idb": minor
---

`createAutoMigratingIdbClient` now chooses each contract space's migration path by the invariants the head requires, and records the invariants it provided on the marker. Before, it compared hashes only, ignored a head's required invariants, and took an arbitrary migration when two ended at the same contract.

- It takes the shortest path from the marker to the head whose migrations provide every required invariant the marker lacks. The marker keeps the invariants it already had and adds the new ones, including for a path that has no operations.
- A database already at the head hash runs a path when the head requires an invariant its marker lacks, for example a data fix from the head to itself.
- If no path reaches the head or provides a required invariant, the client throws before it applies anything. The error names the space and the missing invariant. For a generated app space that is already at its head, delete the local database or re-plan.
- A bundle that has two migration packages with the same name is refused. The client applies the exact package chosen for each step, even when two packages store the same hash.
- Migrations planned by `prisma-idb` derive no invariants, so existing chains migrate as before.
- The published client now bundles the toolchain's migration graph modules, so it needs no extra dependency for them.
