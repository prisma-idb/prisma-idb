import type { RuntimeAdapterDescriptor, ExecutionStack } from "@prisma/orm-framework/components/execution";
import { idbAdapterDescriptorMeta } from "../core/descriptor-meta";
import { IdbAdapter } from "../core/idb-adapter";
import type { IdbRuntimeAdapterInstance } from "../core/runtime-adapter-instance";

export type { IdbRuntimeAdapterInstance, IdbLowererContext } from "../core/runtime-adapter-instance";
export type { IdbQueryPlan, IdbLoweredPlan } from "../core/idb-query-plan";
export type {
  IdbQueryAst,
  IdbFindManyAst,
  IdbFindUniqueAst,
  IdbCreateAst,
  IdbDeleteAst,
  IdbUpdateAst,
  IdbUpdateAllAst,
  IdbUpdateCountAst,
  IdbCreateAllAst,
  IdbCreateCountAst,
  IdbDeleteAllAst,
  IdbDeleteCountAst,
  IdbCountAst,
  IdbAggregateAst,
  IdbGroupByAst,
  IdbAggregateRequest,
} from "../core/idb-query-ast";
export type {
  IdbFilterExpr,
  IdbFieldFilter,
  IdbAndExpr,
  IdbOrExpr,
  IdbNotExpr,
  IdbNullCheckExpr,
  IdbFilterOp,
} from "../core/idb-filter-expr";
export { fieldFilter, andExpr, orExpr, notExpr, nullCheckExpr, shorthandToFilterExpr } from "../core/idb-filter-expr";
export { evaluateFilter, assertValidDecimalFilter } from "../core/filter-eval";
export { IdbAdapter } from "../core/idb-adapter";

const idbRuntimeAdapterDescriptor: RuntimeAdapterDescriptor<"idb", "idb", IdbRuntimeAdapterInstance> = {
  ...idbAdapterDescriptorMeta,
  /** Build the IDB adapter. Lowering needs no codecs because every IDB codec stores values as they are. */
  create(_stack: ExecutionStack<"idb", "idb">): IdbRuntimeAdapterInstance {
    return new IdbAdapter();
  },
};

export default idbRuntimeAdapterDescriptor;
