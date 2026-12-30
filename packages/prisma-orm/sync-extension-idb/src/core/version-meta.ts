/**
 * Identity of a `_idb_sync_version_meta` record. The sync executor writes it
 * when a local mutation is tracked, `applyPull` looks it up when a server
 * change arrives, and `markSynced` reads it back from `OutboxEvent.versionMetaId`
 * — all three must resolve the same metadata record for numerically equal Decimal keys.
 */

import type { IdbContract } from "@prisma-idb/client-idb/orm";
import { getKeyPath, extractKeyFromRow } from "@prisma-idb/client-idb/orm";
import {
  decimalKeysEqual,
  hasDecimalPrimaryKey,
  preserveDecimalKeySpelling,
  IdbDecimalIdentityConflictError,
} from "@prisma-idb/client-idb/internal";
import type { IdbTransactionScope } from "@prisma-idb/driver-idb/runtime";
import type { VersionMetaRecord } from "../types";
import { codecValueToJson, decodeJsonRecord, idbCodecLookup, validateKeyPath } from "@prisma-idb/target-idb/runtime";
import { getRecord, scanStore } from "./raw-store";

export const VERSION_META_STORE = "_idb_sync_version_meta";

const bytesCodec = idbCodecLookup.get("idb/bytes@1")!;

/** Writes one key part in its wire form where `JSON.stringify` would lose or change it. */
function wireKeyPart(part: unknown): unknown {
  if (typeof part === "number" && !Number.isFinite(part)) return String(part);
  // IndexedDB takes any buffer or view as a binary key, and compares only the bytes.
  if (part instanceof ArrayBuffer) return codecValueToJson(bytesCodec, new Uint8Array(part));
  if (ArrayBuffer.isView(part)) {
    return codecValueToJson(bytesCodec, new Uint8Array(part.buffer, part.byteOffset, part.byteLength));
  }
  return part;
}

/**
 * The `_idb_sync_version_meta` id for the record of `modelName` stored under `key`.
 * A local write passes a native key and a pull passes a wire key, so both must give
 * the same id:
 *
 * - `Bytes` parts are written as base64, not as an object of numbered bytes.
 * - `Infinity` and `-Infinity` are written as text, not as `null`. A model's key
 *   fields have one type each, so the text can't collide with a string key.
 * - `Date` parts already serialize to their wire form.
 */
export function versionMetaKey(modelName: string, key: unknown): string {
  return `${modelName}::${JSON.stringify(Array.isArray(key) ? key.map(wireKeyPart) : wireKeyPart(key))}`;
}

/**
 * Whether `id` was built from `key`. An event queued before `Bytes` keys were
 * written as base64 keeps the id it was queued with, which holds the bytes as a
 * numbered object. It must still match, or a rejected edit could not be undone.
 */
function isIdOf(modelName: string, key: unknown, id: string): boolean {
  if (versionMetaKey(modelName, key) === id) return true;
  const parts: unknown[] = Array.isArray(key) ? key : [key];
  if (!parts.some((part) => part instanceof Uint8Array)) return false;
  const oldKey = parts.map((part) => (typeof part === "number" ? wireKeyPart(part) : part));
  return `${modelName}::${JSON.stringify(Array.isArray(key) ? oldKey : oldKey[0])}` === id;
}

/** Find metadata aliases even after a local delete removed the application row. */
export async function resolveVersionMeta(
  scope: IdbTransactionScope,
  contract: IdbContract,
  model: string,
  key: IDBValidKey,
  wireKey: unknown = key,
  snapshot?: ReadonlyMap<string, VersionMetaRecord>
): Promise<VersionMetaRecord | undefined> {
  const id = versionMetaKey(model, wireKey);
  const exact = snapshot ? snapshot.get(id) : await getRecord<VersionMetaRecord>(scope, VERSION_META_STORE, id);
  if (!hasDecimalPrimaryKey(contract, model)) return exact;
  const rows = snapshot ? [...snapshot.values()] : await scanStore<VersionMetaRecord>(scope, VERSION_META_STORE);
  const matches = rows.filter(
    (meta) =>
      meta.model === model && decimalKeysEqual(contract, model, nativeVersionMetaKey(contract, model, meta.key), key)
  );
  if (matches.length > 1) throw new IdbDecimalIdentityConflictError(model);
  return matches[0];
}

/** Older pull metadata can hold wire-form Date/Bytes parts beside native local keys. */
export function nativeVersionMetaKey(contract: IdbContract, model: string, key: unknown): unknown {
  if (validateKeyPath(contract, model, key).ok) return key;
  const path = getKeyPath(contract, model);
  const fields = typeof path === "string" ? [path] : path;
  const parts = typeof path === "string" ? [key] : key;
  if (!Array.isArray(parts) || parts.length !== fields.length) return undefined;
  const record = Object.fromEntries(fields.map((field, i) => [field, parts[i]]));
  return extractKeyFromRow(decodeJsonRecord(contract, model, record), path);
}

/** Compare an event's persisted id without reviving JSON-flattened non-Decimal key parts. */
export function versionMetaMatches(contract: IdbContract, model: string, id: string, key: IDBValidKey): boolean {
  if (isIdOf(model, key, id)) return true;
  if (!hasDecimalPrimaryKey(contract, model) || !id.startsWith(`${model}::`)) return false;
  const storedKey: unknown = JSON.parse(id.slice(model.length + 2));
  const path = getKeyPath(contract, model);
  const fields = typeof path === "string" ? [path] : path;
  const parts = typeof path === "string" ? [key] : key;
  if (!Array.isArray(parts)) return false;
  const record = Object.fromEntries(fields.map((field, i) => [field, parts[i]]));
  const retained = preserveDecimalKeySpelling(contract, model, record, storedKey);
  return isIdOf(model, extractKeyFromRow(retained, path), id);
}
