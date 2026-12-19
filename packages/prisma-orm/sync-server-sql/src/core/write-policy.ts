import type { SyncFieldName, SyncModelName, SyncServerContract } from "@prisma-idb/sync-server";
import type { SqlPushEvent } from "./push";

/** Limits client writes to a model's listed operations and fields. */
export interface ModelWritePolicy<TField extends string = string> {
  /** Permitted sync operations. An empty list forbids all writes. */
  readonly operations: readonly ("create" | "update" | "delete")[];
  /** Create payload fields and update patch fields. Delete keys are not writes. */
  readonly writableFields: readonly TField[];
}

/**
 * Policies keyed by client-contract model name, because writes come from
 * clients. Each policy lists fields of its model in the client contract.
 * Omitted models retain ordinary write access. An untyped contract accepts
 * any model and field name.
 */
export type ModelWritePolicies<TClientContract extends SyncServerContract = SyncServerContract> = Readonly<{
  [M in SyncModelName<TClientContract>]?: ModelWritePolicy<SyncFieldName<TClientContract, M>> | undefined;
}>;

/** Recognizes a field map without treating null or arrays as records. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Returns true when a policy forbids the event, checking raw fields before decoding discards them. */
export function violatesWritePolicy(policies: ModelWritePolicies, model: string, event: SqlPushEvent): boolean {
  const policy = Object.hasOwn(policies, model) ? policies[model] : undefined;
  if (!policy) return false;
  if (!policy.operations.includes(event.operation)) return true;
  if (event.operation === "delete") return false;
  // Leave malformed payloads to the adapter's ordinary validation responses.
  if (!isRecord(event.payload)) return false;
  const fields = event.operation === "update" ? event.payload["patch"] : event.payload;
  return isRecord(fields) && Object.keys(fields).some((field) => !policy.writableFields.includes(field));
}
