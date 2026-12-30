/**
 * Reconciles a local write the server rejected for good with the server's
 * state, so client and server never keep diverging copies of one row.
 *
 * One rule covers create, update and delete: the local row becomes the
 * server's row from the push result's `record`, and `null` deletes it. A
 * rejected create is thereby undone, a rejected update is replaced by the
 * server's row, and a rejected delete is restored (or is a no-op if the row
 * is already gone).
 *
 * The write is raw: it adds no outbox event, so it cannot loop back to the
 * server, and it runs no referential actions. Any local child of a rejected
 * create is itself unsynced, so its own event is rejected next and reconciled
 * the same way.
 */

import type { IdbTransactionScope } from "@prisma-idb/driver-idb/runtime";
import type { IdbContract } from "@prisma-idb/client-idb/orm";
import { getKeyPath, getStoreName, extractKeyFromRow, keyToken } from "@prisma-idb/client-idb/orm";
import { decodePullLog } from "./apply-pull";
import { isValidIdbKey } from "@prisma-idb/target-idb/runtime";
import { deleteRecord, getIndexedKey, getRecord, putRecord } from "./raw-store";
import { VERSION_META_STORE, versionMetaMatches, nativeVersionMetaKey, resolveVersionMeta } from "./version-meta";
import { preserveDecimalKeySpelling } from "@prisma-idb/client-idb/internal";
import type { OutboxEvent, PushResult, VersionMetaRecord } from "../types";

/** A rejected event's server row, decoded and validated, ready to write. */
export interface Reconciliation {
  readonly storeName: string;
  /** The rejected event's version-meta id; it holds the native key a deletion needs. */
  readonly versionMetaId: string;
  /** The server's row, or `null` if the local row must be deleted. */
  readonly record: Record<string, unknown> | null;
  /** The server's version of `record`, if it sent one. */
  readonly version: string | undefined;
  /** Contract and model used to retain the local Decimal key spelling on restoration. */
  readonly identity: { contract: IdbContract; model: string };
}

/**
 * Decodes and validates a rejected event's `record`, before any transaction
 * opens. Returns `null` if there is nothing safe to write: the server sent no
 * `record` (an old server, or it could not read the key), the event's key is
 * unknown (`versionMetaId` is `null`), or the `record` fails the client
 * contract or is not the row the event was about. The caller then leaves the
 * row for the next pull.
 */
export function planReconciliation<TContract extends IdbContract>(
  contract: TContract,
  event: OutboxEvent,
  result: PushResult
): Reconciliation | null {
  const { record, version } = result;
  const { versionMetaId } = event;
  if (record === undefined || versionMetaId === null) return null;
  try {
    const storeName = getStoreName(contract, event.entityType);
    if (record === null)
      return { storeName, versionMetaId, record: null, version, identity: { contract, model: event.entityType } };

    const decoded = decodePullLog(
      contract,
      {
        changelogId: event.id,
        model: event.entityType,
        operation: "update",
        keyPath: wireKeyOf(getKeyPath(contract, event.entityType), record),
        record,
      },
      false
    );
    if (!decoded?.record || !versionMetaMatches(contract, event.entityType, versionMetaId, decoded.key)) return null;
    return {
      storeName,
      versionMetaId,
      record: decoded.record,
      version,
      identity: { contract, model: event.entityType },
    };
  } catch {
    return null;
  }
}

/**
 * Read the wire key from the record's key fields. Older metadata IDs can
 * contain flattened byte arrays that the wire decoder rejects.
 */
function wireKeyOf(keyPath: string | readonly string[], record: Record<string, unknown>): unknown {
  return typeof keyPath === "string" ? record[keyPath] : keyPath.map((field) => record[field]);
}

/** The server's state for one local row: the record to write, or `null` to delete it. */
export interface RowRestore {
  readonly storeName: string;
  readonly key: IDBValidKey;
  readonly record: Record<string, unknown> | null;
  /** The version-meta record that takes the restored row's version. Absent if either is unknown. */
  readonly version?: { readonly metaId: string; readonly id: string };
  /** Contract whose unique indexes `restoreRows` checks. */
  readonly contract: IdbContract;
}

/**
 * Works out how to restore the local row of a rejected event. `scope` must
 * span the version-meta store. A deletion takes its native key from the
 * version-meta record, and there is nothing to restore if that record is gone.
 *
 * There is also nothing to restore while the row still has a queued local
 * change. The server read its row before that change, so writing it would undo
 * the newer local write until the next pull. The queued change's own result,
 * or that pull, settles the row. Call this right after `markFailed` for the
 * rejected event, which clears the flag unless another change is queued.
 */
export async function planRestore(
  scope: IdbTransactionScope,
  reconciliation: Reconciliation
): Promise<RowRestore | undefined> {
  const { storeName, versionMetaId, record, version } = reconciliation;
  const own = await getRecord<VersionMetaRecord>(scope, VERSION_META_STORE, versionMetaId);
  let meta = own;
  const { contract, model } = reconciliation.identity;
  const keyPath = getKeyPath(contract, model);
  const recordKey = record && extractKeyFromRow(record, keyPath);
  const key = meta ? nativeVersionMetaKey(contract, model, meta.key) : recordKey;
  if (key !== undefined && key !== null) {
    // An event queued before `Bytes` keys were written as base64 has its metadata only under its own id.
    meta = (await resolveVersionMeta(scope, contract, model, key as IDBValidKey)) ?? meta;
  }
  // The two ids of a `Bytes` row have separate flags, and a queued edit sets only the flag of the id it carries.
  if (own?.localChangePending || meta?.localChangePending) return undefined;
  const restoredVersion = meta && version !== undefined ? { version: { metaId: meta.id, id: version } } : {};
  if (record !== null) {
    const restored = meta ? preserveDecimalKeySpelling(contract, model, record, meta.key) : record;
    return {
      storeName,
      key: extractKeyFromRow(restored, keyPath) as IDBValidKey,
      record: restored,
      contract,
      ...restoredVersion,
    };
  }
  if (!meta) return undefined;
  return {
    storeName,
    key: nativeVersionMetaKey(contract, model, meta.key) as IDBValidKey,
    record: null,
    contract,
    ...restoredVersion,
  };
}

/**
 * Writes the server's state over the local rows, in one transaction with the
 * rejections. `scope` must span every restored row's store.
 *
 * Every row is removed before any is written back. A rejected transaction can
 * have deleted one row and given its unique value to another, so restoring the
 * first row while the second is still there would break the unique index.
 *
 * A row outside `restores` can hold such a value too, when it has a newer
 * queued change. The row that needs the value then stays as it is, because a
 * failed write would undo the recorded push results and send the same events
 * again. Returns how many rows were left that way.
 *
 * A restored row also takes the server's version, so the next local edit is based on it. A row that
 * stays as it was keeps its old version: an edit of it is still an edit of the old row.
 */
export async function restoreRows(scope: IdbTransactionScope, restores: readonly RowRestore[]): Promise<number> {
  const active = await withoutConflicts(scope, restores);
  for (const { storeName, key } of active) await deleteRecord(scope, storeName, key);
  for (const { storeName, key, record, version } of active) {
    // Two events of one row can carry different states, and the later one is current.
    if (record === null) await deleteRecord(scope, storeName, key);
    else await putRecord(scope, storeName, record);
    if (version) await setRowVersion(scope, version.metaId, version.id);
  }
  return restores.length - active.length;
}

/** Records that this database now holds `version` of the row. */
async function setRowVersion(scope: IdbTransactionScope, metaId: string, version: string): Promise<void> {
  const meta = await getRecord<VersionMetaRecord>(scope, VERSION_META_STORE, metaId);
  if (meta) await putRecord(scope, VERSION_META_STORE, { ...meta, rowVersion: version });
}

/** The restores whose unique values no other local row holds. Leaving one out can block another, so this repeats. */
async function withoutConflicts(
  scope: IdbTransactionScope,
  restores: readonly RowRestore[]
): Promise<readonly RowRestore[]> {
  const token = ({ storeName, key }: { storeName: string; key: IDBValidKey }) => `${storeName}:${keyToken(key)}`;
  const holders = new Map<RowRestore, string[]>();
  for (const restore of restores) holders.set(restore, (await uniqueValueHolders(scope, restore)).map(token));
  let active = restores;
  for (;;) {
    const freed = new Set(active.map(token));
    const next = active.filter((restore) => holders.get(restore)!.every((holder) => freed.has(holder)));
    if (next.length === active.length) return active;
    active = next;
  }
}

/** The local rows that hold a unique-index entry `restore` needs, which can include the restored row itself. */
async function uniqueValueHolders(
  scope: IdbTransactionScope,
  { storeName, record, contract }: RowRestore
): Promise<{ storeName: string; key: IDBValidKey }[]> {
  const found: { storeName: string; key: IDBValidKey }[] = [];
  if (record === null) return found;
  for (const [indexName, index] of Object.entries(contract.storage.stores[storeName]?.indexes ?? {})) {
    if (!index.unique) continue;
    const { keyPath } = index;
    const value: unknown = typeof keyPath === "string" ? record[keyPath] : keyPath.map((field) => record[field]);
    for (const entry of index.multiEntry && Array.isArray(value) ? (value as unknown[]) : [value]) {
      // IndexedDB leaves a value that isn't a key, such as null, out of the index.
      if (!isValidIdbKey(entry)) continue;
      const key = await getIndexedKey(scope, storeName, indexName, entry);
      if (key !== undefined) found.push({ storeName, key });
    }
  }
  return found;
}
