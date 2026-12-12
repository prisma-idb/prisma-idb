---
"@prisma-idb/target-idb": minor
---

Wire encoding of `Json` values refuses the values that `Json` writes refuse, and the runtime exports `encodeJsonRecord` and `encodeJsonFieldValue` next to `decodeJsonRecord`.

- **Negative zero.** The wire encoder writes negative zero as zero, as JSON serialization does.
- **Arrays.** The wire encoder handles dense JSON arrays and scalar lists with a custom or missing prototype.
- **Own fields only.** The record codecs read only the fields a record holds itself. A sparse patch that omits a field named `toString` or `constructor` no longer picks one up from `Object.prototype`.
- **Partial validation.** A supplied `undefined` is invalid even when the declared field is non-enumerable.
- **Supplied nulls.** The record encoder writes a supplied null, non-enumerable included, as an own field, so a sparse patch keeps an explicit clear. Absent fields stay absent.
