import type { GetKeyField, OwnershipCheck, SyncServer, SyncServerContract } from "@prisma-idb/sync-server";
import { canonicalizeRecordFloat4Keys, decodeStoredNumericKey, reviveWireKey } from "./wire-values";
import { ormRootFor } from "./orm-root";
import { assertParentJoinsTargetKeys, checkAuthorization, plainRowReader } from "./authorization";

/**
 * Authorizes a pulled changelog row, then returns the record's *current*
 * state projected to client-contract fields if allowed. Returns `null` for
 * unauthorized or deleted records; `applyPull` treats it as a local delete.
 * It also returns `null` for an unknown model. `pull` sends that change with
 * an `UNKNOWN_MODEL` marker instead, so the client keeps its row.
 *
 * A `"scoped"` check already fetches the row (`startRow`) to walk its
 * ownership path — that row is reused as the result instead of re-querying,
 * as long as `check.key` and `keyPath` agree on which row that is (true for
 * every caller today, since both trace back to the same changelog row's
 * `keyPath`; a hypothetical caller passing a different `keyPath` falls back
 * to a fresh fetch).
 */
export async function resolvePullRecord(
  db: unknown,
  syncServer: SyncServer,
  contract: SyncServerContract,
  getKeyField: GetKeyField,
  model: string,
  check: OwnershipCheck,
  keyPath: unknown,
  operation: "create" | "update" | "delete"
): Promise<Record<string, unknown> | null> {
  if (check.kind === "unknown-model") return null;
  // A wrapped `SyncServer` can return any check, and the walk below reads each parent by its key.
  if (check.kind === "scoped") assertParentJoinsTargetKeys(contract, getKeyField, model, check);

  const keyField = getKeyField(contract, model);
  const nativeKey = (key: unknown) =>
    reviveWireKey(contract, model, keyField, decodeStoredNumericKey(contract, model, keyField, key));
  const startRow =
    check.kind === "scoped" ? await ormRootFor(db, model).first({ [keyField]: nativeKey(check.key) }) : null;

  const authorized = await checkAuthorization(
    plainRowReader(db, contract, getKeyField),
    contract,
    model,
    check,
    startRow
  );
  if (!authorized || operation === "delete") return null;

  // Authorization needs the full row, including server-only ownership fields.
  const row =
    startRow && check.key === keyPath
      ? startRow
      : await ormRootFor(db, model).first({ [keyField]: nativeKey(keyPath) });
  if (row === null) return null;
  return canonicalizeRecordFloat4Keys(contract, getKeyField, model, keyField, syncServer.projectRecord(model, row));
}
