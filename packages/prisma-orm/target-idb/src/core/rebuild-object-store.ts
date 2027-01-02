import { INT32_RANGE, isIntegerIn } from "@prisma/orm-framework/components/codec";
import type { IdbKeyPath } from "./idb-contract-types";
import type { RebuildObjectStoreOp } from "./migration-factories";

/**
 * `lib.dom.d.ts` types `IDBObjectStoreParameters.keyPath` / `createIndex`'s
 * key-path parameter as `string | string[]` — a *mutable* array, whereas
 * {@link IdbKeyPath} is `string | readonly string[]`. A readonly array isn't
 * structurally assignable to a mutable one, so this materializes a fresh
 * mutable copy for the DOM call; the native engine only ever reads it.
 */
export function toDomKeyPath(keyPath: IdbKeyPath): string | string[] {
  return typeof keyPath === "string" ? keyPath : [...keyPath];
}

/** An error about one store's rebuild that keeps the IndexedDB error as its cause. */
function rebuildError(op: RebuildObjectStoreOp, problem: string, cause?: unknown): Error {
  return new Error(`IDB: cannot rebuild store "${op.storeName}": ${problem}`, { cause });
}

/**
 * Gives a store a new key path or auto-increment setting and keeps its rows and indexes.
 *
 * IndexedDB fixes both settings when it creates a store. This renames the old store, creates the
 * new one under the original name, copies the rows one at a time, and deletes the old store.
 *
 * Calls `onDone` after the last row is stored. Calls `onError` once if a row can't be copied, and
 * aborts the transaction, which restores the old store. Errors found before the first request throw.
 */
export function rebuildObjectStore(
  db: IDBDatabase,
  tx: IDBTransaction,
  op: RebuildObjectStoreOp,
  onDone: () => void,
  onError: (error: unknown) => void
): void {
  const source = tx.objectStore(op.storeName);
  let temporaryName = `${op.storeName}__rebuild`;
  while (db.objectStoreNames.contains(temporaryName)) temporaryName += "_";
  source.name = temporaryName;
  const target = db.createObjectStore(op.storeName, {
    keyPath: toDomKeyPath(op.keyPath),
    autoIncrement: op.autoIncrement ?? false,
  });
  const keyPathLabel = JSON.stringify(op.keyPath);

  // The cursor reaches a row only after the previous row is stored, so this runs at most once.
  const fail = (error: unknown): void => {
    onError(error);
    tx.abort();
  };

  const finish = (): void => {
    for (const name of Array.from(source.indexNames)) {
      if (name === orderIndexName) continue;
      const index = source.index(name);
      target.createIndex(name, index.keyPath, { unique: index.unique, multiEntry: index.multiEntry });
    }
    db.deleteObjectStore(temporaryName);
    onDone();
  };

  const copyRows = (rows: IDBObjectStore | IDBIndex): void => {
    const request = rows.openCursor();
    request.onsuccess = () => {
      try {
        const cursor = request.result;
        if (cursor === null) {
          finish();
          return;
        }
        const row = `the row with key ${JSON.stringify(cursor.primaryKey)}`;
        const added = addRow(cursor.value, row);
        added.onerror = (event) => {
          // `fail` aborts the transaction, so the default abort must not run a second time.
          event.preventDefault();
          fail(
            added.error?.name === "ConstraintError"
              ? rebuildError(op, `${row} has the same value for ${keyPathLabel} as an earlier row.`, added.error)
              : rebuildError(op, `${row} could not be stored.`, added.error)
          );
        };
        added.onsuccess = () => {
          // The store accepts any valid key, but an auto-increment field holds only Int values.
          if (op.autoIncrement && !isIntegerIn(added.result, INT32_RANGE)) {
            fail(
              rebuildError(
                op,
                `${row} would have a value for ${keyPathLabel} that is not a whole number from ${INT32_RANGE.min} to ${INT32_RANGE.max}.`
              )
            );
          }
        };
        cursor.continue();
      } catch (error) {
        fail(error);
      }
    };
  };

  const addRow = (value: unknown, row: string): IDBRequest<IDBValidKey> => {
    try {
      return target.add(value);
    } catch (cause) {
      throw rebuildError(op, `${row} has no valid value for ${keyPathLabel}.`, cause);
    }
  };

  let orderIndexName: string | undefined;
  if (op.orderBy === undefined) {
    copyRows(source);
    return;
  }

  // An index sorts rows by IndexedDB's own key order and breaks ties by the old key.
  orderIndexName = "__rebuild_order";
  while (source.indexNames.contains(orderIndexName)) orderIndexName += "_";
  const ordered = source.createIndex(orderIndexName, toDomKeyPath(op.orderBy));
  // An index leaves out rows without a valid key, so a lower count means the copy would lose rows.
  const rowCount = source.count();
  const orderedCount = ordered.count();
  orderedCount.onsuccess = () => {
    const missing = rowCount.result - orderedCount.result;
    if (missing === 0) {
      copyRows(ordered);
      return;
    }
    fail(
      rebuildError(
        op,
        `${missing} of its ${rowCount.result} rows have no value for ${JSON.stringify(op.orderBy)} that IndexedDB can sort by.`
      )
    );
  };
}
