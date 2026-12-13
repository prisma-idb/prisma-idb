---
"@prisma-idb/sync-extension-idb": minor
"@prisma-idb/target-idb": minor
"@prisma-idb/family-idb": minor
"@prisma-idb/client-idb": patch
---

`prisma-idb migration plan --rename Old:New` now plans a model rename that keeps its object store, and the sync extension moves queued edits to the new model name.

- The migration records both names in `renameModel`. In the upgrade transaction, unsynced outbox events and their version metadata move to the new name, including on devices that skip releases.
- The upgrade stops if the new name already has outbox events or version metadata. Use a fresh model name, or recover pending edits and clear the retired model's sync history first.
- Planning refuses a model name change on an existing store without `--rename`, and refuses a rename that moves the model to a different store.
- Rename the model on the server in the same release. The server classifies earlier changelog rows under the old name as `unknown-model` during pulls, so devices behind on pulls can miss those changes.
- `openAndUpgrade` passes the operation's position in `ops` to `onTransformRecords` as a fourth argument, because the callback receives a copy of the operation.
