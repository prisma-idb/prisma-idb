import type { IdbFilterExpr } from "@prisma-idb/adapter-idb/runtime";
import { hasOrderBy, type IdbAccessorState } from "./store-state";

/** The bulk writes that change every row matching the filter. */
export type IdbBulkWriteMethod = "updateAll" | "updateAndCount" | "deleteAll" | "deleteAndCount";

/**
 * A bulk write was called on a collection with `offset()` or `limit()`.
 *
 * A bulk write changes every row that matches the filter, so it can't apply an offset or a limit. Without this
 * error it would change more rows than the chain asks for.
 */
export class IdbBulkWriteError extends Error {
  constructor(
    readonly modelName: string,
    readonly method: IdbBulkWriteMethod,
    readonly offset: number | undefined,
    readonly limit: number | undefined
  ) {
    const parts = [
      offset === undefined ? [] : [["an offset", "offset()"]],
      limit === undefined ? [] : [["a limit", "limit()"]],
    ]
      .flat()
      .map(([noun, call]) => ({ noun: noun!, call: call! }));
    const nouns = parts.map((p) => p.noun).join(" and ");
    const calls = parts.map((p) => p.call).join(" and ");
    super(
      `Cannot ${method} ${modelName}: the collection has ${nouns}. ${method} changes every row that matches the filter, so it would change more rows than the chain asks for. Remove ${calls} before ${method}, or read the rows first and change them by their ids.`
    );
    this.name = "IdbBulkWriteError";
  }
}

/** Reject a bulk write on a collection whose `offset()` or `limit()` it would ignore. */
export function assertBulkWriteIgnoresNothing(
  state: IdbAccessorState,
  modelName: string,
  method: IdbBulkWriteMethod
): void {
  if (state.offset === undefined && state.limit === undefined) return;
  throw new IdbBulkWriteError(modelName, method, state.offset, state.limit);
}

/**
 * An update with a relation callback was called on a collection with `orderBy()`, `offset()` or `limit()`.
 *
 * An update that changes a relation finds its row by the filter alone. Without this error it would ignore the
 * order and window, and could change another row than `first()` returns.
 */
export class IdbRelationUpdateError extends Error {
  constructor(
    readonly modelName: string,
    readonly ordered: boolean,
    readonly offset: number | undefined,
    readonly limit: number | undefined
  ) {
    const parts = [
      ordered ? [["an order", "orderBy()"]] : [],
      offset === undefined ? [] : [["an offset", "offset()"]],
      limit === undefined ? [] : [["a limit", "limit()"]],
    ]
      .flat()
      .map(([noun, call]) => ({ noun: noun!, call: call! }));
    const nouns = parts.map((p) => p.noun).join(" and ");
    const calls = parts.map((p) => p.call).join(" and ");
    super(
      `Cannot update ${modelName} with a relation mutation: the collection has ${nouns}. An update that changes a relation finds its row by the filter alone, so it could change another row than first() returns. Remove ${calls} before updateFirst. To change a specific row, filter to it instead, such as by its id.`
    );
    this.name = "IdbRelationUpdateError";
  }
}

/** Reject a relation-mutating update on a collection whose order or window it would ignore. */
export function assertRelationUpdateIgnoresNothing(state: IdbAccessorState, modelName: string): void {
  const ordered = hasOrderBy(state.orderBy);
  if (!ordered && state.offset === undefined && state.limit === undefined) return;
  throw new IdbRelationUpdateError(modelName, ordered, state.offset, state.limit);
}

/** The writes that change the rows a filter matches. */
export type IdbFilteredWriteMethod = IdbBulkWriteMethod | "updateFirst";

/**
 * A write was called on a collection whose filter has no condition, such as after `where({})`.
 *
 * Without this error, a filter object that came out empty would change every row.
 */
export class IdbMissingFilterError extends Error {
  constructor(
    readonly modelName: string,
    readonly method: IdbFilteredWriteMethod
  ) {
    const [effect, choice] =
      method === "updateFirst"
        ? ["the first row", "choose from"]
        : ["every row", method.startsWith("delete") ? "delete" : "change"];
    super(
      `Cannot ${method} ${modelName}: its filter has no condition. ${method} changes ${effect} that matches the filter. Add a where() with at least one condition. To ${choice} every row on purpose, call where(all()) before ${method}.`
    );
    this.name = "IdbMissingFilterError";
  }
}

/** An `and` of no conditions, which every row matches. */
function isTriviallyTrue(expr: IdbFilterExpr): boolean {
  return expr.kind === "and" && expr.exprs.every(isTriviallyTrue);
}

/** Reject a write whose filter has no condition, unless `where(all())` asked for every row. */
export function assertWriteHasCondition(
  state: IdbAccessorState,
  modelName: string,
  method: IdbFilteredWriteMethod
): void {
  if (state.allRows === true || state.filters.some((expr) => !isTriviallyTrue(expr))) return;
  throw new IdbMissingFilterError(modelName, method);
}
