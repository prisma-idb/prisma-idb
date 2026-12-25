import {
  andExpr,
  fieldFilter,
  notExpr,
  nullCheckExpr,
  orExpr,
  shorthandToFilterExpr,
  type IdbFieldFilter,
  type IdbFilterExpr,
} from "@prisma-idb/adapter-idb/runtime";
import { domainModelsAtDefaultNamespace } from "@prisma/orm-framework/contract/types";
import type { IdbContract } from "./types";

/**
 * A filter compares a field with `undefined`.
 *
 * Leaving the condition out would match more rows than the caller asked for: `where({ id }).deleteAll()` with an
 * unset `id` would delete every row.
 */
export class IdbUndefinedFilterValueError extends Error {
  constructor(
    readonly modelName: string,
    readonly field: string
  ) {
    super(
      `Cannot filter ${modelName}: the value for field "${field}" is undefined. If the filter is optional, leave the whole filter out when the value is not set. To match rows that have no value, pass null.`
    );
    this.name = "IdbUndefinedFilterValueError";
  }
}

/**
 * Throws when `expr` compares a field with `undefined`, or names a field `modelName` doesn't have, as Prisma 8 does.
 * A record has no value for an unknown field, so `where({ typo: null })` would otherwise match every row, and a write
 * would change every row.
 */
export function assertValidFilter(contract: IdbContract, modelName: string, expr: IdbFilterExpr | undefined): void {
  if (expr === undefined) return;
  const fields = domainModelsAtDefaultNamespace(contract.domain)[modelName]?.fields;
  const visit = (node: IdbFilterExpr): void => {
    switch (node.kind) {
      case "field":
      case "null-check":
        if (fields !== undefined && !Object.hasOwn(fields, node.field)) {
          throw new Error(`Model "${modelName}" has no field "${node.field}"`);
        }
        if (node.kind === "field" && hasUndefinedOperand(node)) {
          throw new IdbUndefinedFilterValueError(modelName, node.field);
        }
        return;
      case "and":
      case "or":
        for (const child of node.exprs) visit(child);
        return;
      case "not":
        visit(node.expr);
        return;
    }
  };
  visit(expr);
}

/**
 * Convert a filter object to an expression, or to `undefined` when it has no fields. Throws on anything that is not a
 * filter object: `false`, a list or a promise would otherwise count as a filter with no fields and match every row.
 */
export function filterFromObject(contract: IdbContract, modelName: string, filter: unknown): IdbFilterExpr | undefined {
  // The tag also tells a promise, `Map` or `Date` from a filter object. None of them has fields to read.
  const tag = Object.prototype.toString.call(filter).slice(8, -1);
  if (tag !== "Object") {
    const hint = tag === "Promise" ? ". Await it first" : "";
    throw new TypeError(`Cannot filter ${modelName}: expected an object of field values, got ${tag}${hint}`);
  }
  const expr = shorthandToFilterExpr(filter as Record<string, unknown>);
  assertValidFilter(contract, modelName, expr);
  return expr;
}

/** Whether a comparison has no value, or a list that is missing one. `includes` also finds the holes of a sparse list. */
function hasUndefinedOperand({ op, value }: IdbFieldFilter): boolean {
  if (value === undefined) return true;
  return (op === "in" || op === "notIn") && Array.isArray(value) && value.includes(undefined);
}

/** Copy callback-owned nodes so field names cannot change between validation and execution. */
export function snapshotFilterExpr(expr: IdbFilterExpr | undefined): IdbFilterExpr {
  // A callback can return `undefined` at runtime, such as from `(m) => id && m.id.eq(id)`.
  switch (expr?.kind) {
    case "field":
      return fieldFilter(expr.field, expr.op, expr.value);
    case "null-check":
      return nullCheckExpr(expr.field, expr.isNull);
    case "and":
      return andExpr(Array.from(expr.exprs, snapshotFilterExpr));
    case "or":
      return orExpr(Array.from(expr.exprs, snapshotFilterExpr));
    case "not":
      return notExpr(snapshotFilterExpr(expr.expr));
    default:
      throw new TypeError("where() callback must return a filter expression");
  }
}
