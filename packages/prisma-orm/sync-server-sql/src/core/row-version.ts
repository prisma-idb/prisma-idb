/**
 * The current version of every synced row, in the synthetic `SyncRowVersion`
 * table: the id of the row's last changelog entry, and the device that wrote
 * it. A deleted row keeps its version, so a stale create can't bring it back.
 *
 * Versions are kept per scope. Changelog ids only increase within a scope, and
 * a scope never learns that another one has a row with the same key.
 */

import type { GetKeyField, SyncServerContract } from "@prisma-idb/sync-server";
import { domainModelsAtDefaultNamespace } from "@prisma/orm-framework/contract/types";
import { ormRootFor } from "./orm-root";
import { encodeWireKey, reviveWireKey } from "./wire-values";

/** Who sent a push: the authenticated scope, and the browser database, if the client named it. */
export interface PushOrigin {
  readonly scopeKey: string;
  readonly deviceId: string | undefined;
}

/** The row version a scope last wrote, and the device that wrote it. */
interface RowVersion {
  readonly version: string;
  readonly deviceId: string | null;
  /** The last version that a device other than `deviceId` wrote, or `null` if there is none. */
  readonly otherVersion: string | null;
}

/** The ORM operation needed to replace a row's version. */
interface VersionWriter {
  upsert(input: {
    create: Record<string, unknown>;
    update: Record<string, unknown>;
    conflictOn: readonly string[];
  }): Promise<unknown>;
}

/**
 * The one spelling under which a row's version is kept. A client can write the same `DateTime`, `Bytes`,
 * `BigInt` or `Uuid` key in several ways, and all of them reach the same row.
 */
export function canonicalKey(
  contract: SyncServerContract,
  getKeyField: GetKeyField,
  model: string,
  wireKey: unknown
): string {
  const keyField = getKeyField(contract, model);
  const key = String(encodeWireKey(contract, model, keyField, reviveWireKey(contract, model, keyField, wireKey)));
  const type = domainModelsAtDefaultNamespace(contract.domain)[model]?.fields[keyField]?.type;
  // PostgreSQL ignores the case, the hyphens and any braces of a UUID.
  const isUuid = type?.kind === "scalar" && type.codecId === "pg/uuid@1";
  return isUuid ? key.toLowerCase().replace(/[^0-9a-f]/g, "") : key;
}

/** Identifies a row's version by its `canonicalKey`. */
const versionKey = (scopeKey: string, model: string, key: string) => ({ scopeKey, model, keyPath: key });

/** The version of the row `model` stores under the `canonicalKey` `key`, or `null` if this scope never pushed a write to it. */
export async function readRowVersion(
  tx: unknown,
  scopeKey: string,
  model: string,
  key: string
): Promise<RowVersion | null> {
  return (await ormRootFor(tx, "SyncRowVersion").first(versionKey(scopeKey, model, key))) as RowVersion | null;
}

/** Makes `version` the row's version. Call it after `appendChangelogRow`, whose scope lock keeps versions in order. */
export async function writeRowVersion(
  tx: unknown,
  { scopeKey, deviceId = null }: { scopeKey: string; deviceId?: string | null | undefined },
  row: { readonly model: string; readonly key: string; readonly version: string }
): Promise<void> {
  const id = versionKey(scopeKey, row.model, row.key);
  const current = await readRowVersion(tx, scopeKey, row.model, row.key);
  const sameDevice = deviceId !== null && current?.deviceId === deviceId;
  const otherVersion = (sameDevice ? current.otherVersion : current?.version) ?? null;
  const state = { version: row.version, deviceId, otherVersion };
  await (ormRootFor(tx, "SyncRowVersion").select("version") as unknown as VersionWriter).upsert({
    create: { ...id, ...state },
    update: state,
    conflictOn: ["scopeKey", "model", "keyPath"],
  });
}

/**
 * Whether another device wrote the row after `baseVersion`, the version the
 * pushed edit was made on.
 *
 * A device's own writes don't count. Otherwise the second of two offline edits
 * to one row would conflict with the first. The edit is still compared with the
 * last write of any other device: a rejected request can arrive a second time,
 * after the device took the other write and made a new edit on top of it.
 *
 * An event without a base version, or a request without a device id, comes from
 * an older client and is not checked.
 */
export async function isStale(
  tx: unknown,
  { scopeKey, deviceId }: PushOrigin,
  model: string,
  key: string,
  baseVersion: string | null | undefined
): Promise<boolean> {
  if (baseVersion === undefined || deviceId === undefined) return false;
  const current = await readRowVersion(tx, scopeKey, model, key);
  const latest = current?.deviceId === deviceId ? current.otherVersion : current?.version;
  if (latest == null) return false;
  // A later base also passes: the changelog can hold an entry for a row that a push skipped, which wrote no version.
  return baseVersion === null || baseVersion < latest;
}
