---
"@prisma-idb/client-idb": patch
---

Reject a deferred delete-side child patch immediately when another live row holds one of its unique-index entries, including Decimal entries matched by numeric value.

- **Eager conflict check.** A later cascade in the same delete statement can no longer hide a `ConstraintError` from an earlier deferred `SetNull` or `SetDefault` patch.
- **Single store read for Decimal unique indexes.** Checking Decimal unique-index holders reads a store at most once per delete statement.
