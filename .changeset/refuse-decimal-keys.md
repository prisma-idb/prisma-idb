---
"@prisma-idb/family-idb": patch
---

Contract emission now refuses a `Decimal` field in a primary key, a unique constraint or a relation, in both PSL and TypeScript.

- Before, IndexedDB stored such a key as text, so matching `"1.0"` with `"1.00"` took a scan of the store on lookups and unique checks.
- **Breaking.** Emission fails with `IDB_DECIMAL_KEY` for `Decimal` in `@id`, `@@id`, `@unique`, `@@unique`, or a relation's `fields` or `references`. This includes schemas you share with Postgres, which allows Decimal keys.
- **What to do.** Change the field to `String` or `Int`, such as an amount in cents. Other `Decimal` fields work as before, including non-unique indexes, filters and sorting. A primary key can't be changed in place, so recreate the database or copy the rows to a new model.
