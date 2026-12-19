---
"@prisma-idb/client-idb": patch
"@prisma-idb/family-idb": patch
"@prisma-idb/target-idb": patch
---

The client applies referential actions to many-to-one foreign keys even when the parent model omits the inverse relation. Before, a delete or update succeeded when the parent declared no inverse, even if children referenced the row. Now, under the default `Restrict` action, deleting the row or changing a field the children reference throws when matching children exist. An update that changes only other fields still succeeds. Remove or update those children first, or declare `onDelete`/`onUpdate` as `Cascade`, `SetNull`, or `SetDefault`.

- **Relation names.** If you declare only `Post.author`, errors name `Post.author`. A one-to-one relation declared only on its child in a TypeScript contract still lacks the ownership information needed for enforcement.
- **Non-unique references.** With matching children and no declared inverse, `Cascade`, `SetNull` and `SetDefault` require the parent's primary key or a matching unique index that isn't `multiEntry`. A declared inverse over non-unique fields applies the action to every matching child.
- **Legacy Decimal keys.** Without a declared inverse, a mutating action rejects an ambiguous Decimal parent key if matching children exist.
- **Compound inverses and aliases.** The client and TypeScript validation recognize compound inverses with reordered field pairs. Parent-side aliases keep their declared actions, ordered inverses take precedence over reordered inverses, and foreign keys in opposite directions keep their own actions. If both sides declare the same action option, TypeScript validation reports `IDB_CONFLICTING_RELATION_ACTIONS`; declare each action on one side only.
- **Self-references.** A restricting delete can proceed if its only referencing child is the row being deleted. A restricting update of the referenced fields proceeds when the patch moves the row's own foreign key off the old value and no other row references that value. It is rejected if the row's foreign key still references the old value, or if another row does.
- **Contract helpers.** The target package exports comparisons for field sets and for joins whose field pairs appear in a different order.
