---
"@prisma-idb/family-idb": patch
"@prisma-idb/target-idb": patch
---

`prisma-idb migration new --name <slug>` creates an empty migration for you to write by hand, for changes `migration plan` refuses.

- The migration starts at the newest one on disk and ends at the emitted contract. The command fills in both hashes and saves the contract snapshot.
- It doesn't update the generated contract-space module, so the app can't apply the migration before you write it. The command prints the remaining steps.
- It writes nothing if there are no migrations yet, or if the newest migration already ends at the emitted contract.
- `migration plan` and `migration new` refuse to overwrite a migration created in the same minute with the same name. Pass a different `--name`.
- With `--space`, `migration plan` now refuses a contract that returns to an earlier one. Before, it wrote a migration that broke the chain.
- The empty `migration.ts` now has a comment that says where to add operations, also when `prisma migration new` creates it.
