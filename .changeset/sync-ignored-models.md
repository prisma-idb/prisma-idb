---
"@prisma-idb/sync-extension-idb": patch
---

Pulls now apply changes to `@@ignore` models, so their rows sync like any other model's.

- **Pull.** Before, `applyPull` skipped every change to an `@@ignore` model. A leftover row could then block the pulled delete of its parent and stop all later pulls.
- **Models that shouldn't sync.** Add `@@idb.exclude` to keep a model off the browser. `@@ignore` only hides it from the client API.
