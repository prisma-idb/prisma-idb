---
"@prisma-idb/client-idb": patch
"@prisma-idb/family-idb": patch
"@prisma-idb/target-idb": patch
---

The client applies referential actions to many-to-one foreign keys even when the parent model omits the inverse relation. Before, a delete or update succeeded when the parent declared no inverse, even if children referenced the row; now it throws under the default `Restrict` action when matching children exist. Remove or update those children first, or declare `onDelete`/`onUpdate` as `Cascade`, `SetNull`, or `SetDefault`.

- **Relation names.** If you declare only `Post.author`, errors name `Post.author`. A one-to-one relation declared only on its child in a TypeScript contract still lacks the ownership information needed for enforcement.
- **Non-unique references.** With matching children and no declared inverse, `Cascade`, `SetNull` and `SetDefault` require the parent's primary key or a matching unique index. A declared inverse over non-unique fields applies the action to every matching child.
- **Legacy Decimal keys.** Without a declared inverse, a mutating action rejects an ambiguous Decimal parent key if matching children exist.
- **Compound inverses and aliases.** The client and TypeScript validation recognize compound inverses with reordered field pairs. Parent-side aliases keep their declared actions, ordered inverses take precedence over reordered inverses, and foreign keys in opposite directions keep their own actions. If both sides declare the same action option, TypeScript validation reports `IDB_CONFLICTING_RELATION_ACTIONS`; declare each action on one side only.
- **Self-references.** A restricting delete can proceed if its only referencing child is the row being deleted. A restricting update of the referenced fields also proceeds when the patch moves the row's own foreign key off the old value; if the foreign key still references the old value, the update is rejected.
- **Contract helpers.** The target package exports comparisons for field sets and for joins whose field pairs appear in a different order.
