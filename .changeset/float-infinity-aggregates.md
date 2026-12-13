---
"@prisma-idb/client-idb": minor
---

`Float` aggregates accept infinite operands.

- **`sum` and `avg`.** One infinity sign propagates to the result. Mixed signs return `NaN`.
- **`min` and `max`.** The infinities sort at the extremes.
- **PostgreSQL.** It returns the same results when no finite input overflows its accumulator first.
- **`NaN` and overflow.** A stored `NaN` throws a `TypeError`. A total of finite values that overflows throws a `RangeError`.
