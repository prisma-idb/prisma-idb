import { isPlainRecord } from "@prisma/orm-framework/contract/is-plain-record";
import type { NormalizeStorage } from "@prisma/orm-framework/contract/hashing";

type JsonRecord = Readonly<Record<string, unknown>>;

function mapRecords(value: unknown, map: (entry: JsonRecord) => JsonRecord): unknown {
  if (!isPlainRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, isPlainRecord(entry) ? map(entry) : entry])
  );
}

function omit(record: JsonRecord, isDefault: (key: string, value: unknown) => boolean): JsonRecord {
  return Object.fromEntries(Object.entries(record).filter(([key, value]) => !isDefault(key, value)));
}

function normalIndex(index: JsonRecord): JsonRecord {
  return omit(index, (key, value) => (key === "unique" || key === "multiEntry") && value === false);
}

function normalStore(store: JsonRecord): JsonRecord {
  const indexes = mapRecords(store["indexes"], normalIndex);
  return omit(
    { ...store, indexes },
    (key, value) =>
      value === undefined ||
      (key === "autoIncrement" && value === false) ||
      (key === "indexes" && isPlainRecord(value) && Object.keys(value).length === 0)
  );
}

/**
 * The one form of `storage` that a contract file holds and its storage hash covers.
 *
 * It leaves out the values that mean the same as an absent key, so writing a default doesn't change
 * the hash: `autoIncrement: false`, empty `indexes`, and an index's `unique: false` and
 * `multiEntry: false`. It keeps every other value.
 */
export const normalizeIdbStorage: NormalizeStorage = (storage) => {
  const plain: unknown = storage === undefined ? storage : JSON.parse(JSON.stringify(storage));
  if (!isPlainRecord(plain)) return plain;
  return { ...plain, stores: mapRecords(plain["stores"], normalStore) };
};
