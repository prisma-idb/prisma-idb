/**
 * User-facing logical combinators for the IDB ORM.
 *
 * `and(a, b, ...)`, `or(a, b, ...)`, `not(e)` — thin wrappers over the
 * frozen factory helpers in `adapter-idb` that exist so callers don't
 * have to import from the adapter package directly. Mirrors the
 * `where { AND, OR, NOT }` shape Prisma users are already familiar with,
 * exposed as plain functions to keep the AST construction explicit.
 */

import {
  andExpr,
  notExpr,
  orExpr,
  type IdbAndExpr,
  type IdbFilterExpr,
  type IdbNotExpr,
  type IdbOrExpr,
} from "@prisma-idb/adapter-idb/runtime";

/** Variadic AND. `and()` (no args) is vacuously true. */
export function and(...exprs: ReadonlyArray<IdbFilterExpr>): IdbAndExpr {
  return andExpr(exprs);
}

/** Variadic OR. `or()` (no args) is vacuously false. */
export function or(...exprs: ReadonlyArray<IdbFilterExpr>): IdbOrExpr {
  return orExpr(exprs);
}

/** Logical NOT. */
export function not(expr: IdbFilterExpr): IdbNotExpr {
  return notExpr(expr);
}

/**
 * Marks the filter `all()` returns. The key is registered globally, so two
 * copies of the package recognize each other's `all()`.
 */
const allRowsMark = Symbol.for("@prisma-idb/client-idb/all");

/** The filter returned by {@link all}, for `where(all())`. */
export type IdbAllRowsFilter = { readonly [allRows]: true };
declare const allRows: unique symbol;

/**
 * Matches every row. `where(all())` says that a write changes every row on
 * purpose; a write whose filter has no condition is refused otherwise.
 */
export function all(): IdbAllRowsFilter {
  return Object.freeze({ [allRowsMark]: true }) as unknown as IdbAllRowsFilter;
}

/** Whether a filter is the result of `all()`. */
export function isAllRowsFilter(filter: unknown): filter is IdbAllRowsFilter {
  return typeof filter === "object" && filter !== null && allRowsMark in filter;
}
