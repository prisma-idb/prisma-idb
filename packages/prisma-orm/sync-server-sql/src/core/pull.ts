import type { GetKeyField, SyncServer, SyncServerContract } from "@prisma-idb/sync-server";
import type { LogWithRecordBody } from "@prisma-idb/sync-extension-idb/schemas";
import type { ContractMismatchOutcome } from "./contract-check-gate";
import { parseChangelogCursor, readChangelogPage } from "./changelog";
import { resolvePullRecord } from "./resolve-pull-record";
import { decodeStoredNumericKey, WireValidationError } from "./wire-values";
import { inReadSnapshot } from "./read-snapshot";
import { canonicalKey, readRowVersion } from "./row-version";

export const DEFAULT_PULL_LIMIT = 50;

/** An authenticated scope and exclusive cursor for one bounded changelog page. */
export interface PullInput {
  /** The authenticated caller's scope (e.g. the session's user id) — never taken from the request. */
  readonly scopeKey: string;
  /**
   * Exclusive cursor: only changelog rows with a greater id are returned.
   * The changelog id is a UUID v7 string, so pass back the last
   * `changelogId` the client received, unchanged (a query param works as
   * is). `null` / `undefined` pulls from the start.
   */
  readonly lastChangelogId?: string | null;
  /** Positive, finite integer. Invalid values throw `RangeError`. @default DEFAULT_PULL_LIMIT */
  readonly limit?: number;
  /** The client's storage hash, as it sent it. Checked against the server's before anything is read. */
  readonly clientStorageHash?: string | null;
}

/**
 * One pulled change — the wire shape `applyPull` (sync-extension-idb)
 * consumes. `record` is the row's *current* state, or `null` when it was
 * deleted or is no longer the caller's, which the client applies as a local
 * delete. Malformed keys instead carry `validationError` and omit `record`.
 */
export type SqlPullLog = Readonly<LogWithRecordBody>;

/** The `reason` union may gain new values in future releases; handle each known reason explicitly. */
export type PullOutcome =
  | {
      readonly ok: true;
      readonly logs: readonly SqlPullLog[];
      /** True if more changes follow this page. Pull again from the last `changelogId` without waiting. */
      readonly hasMore: boolean;
    }
  | { readonly ok: false; readonly reason: "invalid-cursor" }
  | ContractMismatchOutcome;

/**
 * Pulls the next page of changes for `scopeKey`: a cheap changelog pre-filter
 * (`scopeKey`, id cursor, oldest first), then a live ownership re-check of
 * every row via `buildPullQueries` and a re-fetch of its current state.
 *
 * Rows come back in changelog-id order; the client's next cursor is the last
 * `changelogId`. `hasMore` is false once the page reaches the end of the
 * changelog, so the client is caught up.
 * @throws {RangeError} If `limit` is not a positive, finite integer.
 */
export async function pull(
  db: unknown,
  syncServer: SyncServer,
  contract: SyncServerContract,
  getKeyField: GetKeyField,
  input: PullInput
): Promise<PullOutcome> {
  const { scopeKey, limit = DEFAULT_PULL_LIMIT } = input;
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new RangeError("limit must be a positive, finite integer");
  }
  const cursor = parseChangelogCursor(input.lastChangelogId);
  if (cursor === undefined) return { ok: false, reason: "invalid-cursor" };

  // The page, each row and each ownership hop come from one snapshot.
  return inReadSnapshot(db, contract.target, (tx) =>
    readPage(tx, syncServer, contract, getKeyField, scopeKey, cursor, limit)
  );
}

/** Reads one page through `tx`, one row at a time, since a transaction runs one statement at a time. */
async function readPage(
  tx: unknown,
  syncServer: SyncServer,
  contract: SyncServerContract,
  getKeyField: GetKeyField,
  scopeKey: string,
  cursor: Parameters<typeof readChangelogPage>[2],
  limit: number
): Promise<PullOutcome> {
  // One row past the page tells whether more follow, without a separate count query.
  const fetched = await readChangelogPage(tx, scopeKey, cursor, limit + 1);
  const hasMore = fetched.length > limit;
  const rows = hasMore ? fetched.slice(0, limit) : fetched;

  const checksById = new Map(
    syncServer
      .buildPullQueries(
        rows.map((row) => ({ changelogId: row.id, model: row.model, key: row.keyPath })),
        { scopeKey }
      )
      .map((result) => [result.changelogId, result])
  );

  const logs: SqlPullLog[] = [];
  for (const { id: changelogId, keyPath: storedKey, operation } of rows) {
    const { model, check } = checksById.get(changelogId)!;
    const op = operation as SqlPullLog["operation"];
    let keyPath = storedKey;
    try {
      let resolvedCheck = check;
      if (check.kind !== "unknown-model") {
        keyPath = decodeStoredNumericKey(contract, model, check.keyField, storedKey);
        if (keyPath !== storedKey) resolvedCheck = { ...check, key: keyPath };
      }
      const record = await resolvePullRecord(tx, syncServer, contract, getKeyField, model, resolvedCheck, keyPath, op);
      // The record can be newer than this entry. Its version lets the client base an edit on what it received.
      // A delete carries no record, so it says nothing about a row that was created again later.
      const current =
        op === "delete" || check.kind === "unknown-model"
          ? null
          : await readRowVersion(tx, scopeKey, model, canonicalKey(contract, getKeyField, model, keyPath));
      logs.push({
        changelogId,
        model,
        operation: op,
        keyPath,
        record,
        ...(current && current.version > changelogId ? { version: current.version } : {}),
      });
    } catch (error) {
      if (!(error instanceof WireValidationError) || error.code !== "KEYPATH_VALIDATION_FAILURE") throw error;
      // Preserve identity/cursor, but never signal a revoked-ownership delete.
      logs.push({ changelogId, model, operation: op, keyPath, validationError: error.code });
    }
  }

  return { ok: true, logs, hasMore };
}
