---
"@prisma-idb/client-idb": minor
---

`createAutoMigratingIdbClient` now chooses each contract space's migration path by the invariants the head requires, and records the invariants it provided on the marker. Before, it compared hashes only, ignored a head's required invariants, and took an arbitrary migration when two ended at the same contract.

- It takes the shortest path from the marker to the head whose migrations provide every required invariant the marker lacks. The marker keeps the invariants it already had and adds the new ones, including for a path that has no operations.
- A database already at the head hash runs a path when the head requires an invariant its marker lacks, for example a data fix from the head to itself. A space whose head requires invariants refuses a database at the head hash whose marker doesn't record them, unless a migration from the head provides them. The error says how to fix that without deleting data, and names deleting the local database as a last resort.
- If no path reaches the head or provides a required invariant, the client throws before it applies anything. The error names the space and the missing invariant, and names the cycle when the migrations form one.
- A bundle that has two migration packages with the same name is refused, for every space, including one already at its head. The client applies the exact package chosen for each step, even when two packages store the same hash.
- Migrations planned by `prisma-idb` record no invariants unless an operation in `migration.ts` carries an `invariantId`.
