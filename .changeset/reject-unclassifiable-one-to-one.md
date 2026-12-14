---
"@prisma-idb/family-idb": patch
---

Contract authoring now rejects one-to-one relations the runtime cannot classify.

A `1:1` relation gets foreign-key enforcement only when a reciprocal `N:1` or `1:N` relation settles which side holds the key, or when the join is one side's primary key. Repeating a field in the join is rejected too. Before this, such schemas built a contract and the client silently enforced nothing.
