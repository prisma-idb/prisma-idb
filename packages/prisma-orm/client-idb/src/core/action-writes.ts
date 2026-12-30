/**
 * The rows an update statement and its referential actions wrote, so each
 * row's foreign keys can be checked the way Postgres checks them.
 */
import { keyToken } from "./types";

/**
 * A queued foreign-key check for a row the statement or an action wrote. Postgres
 * queues the row's own foreign-key check when it is updated, and
 * skips the check if the row was deleted or written again by the time the
 * check runs. The later write queues a check of its own.
 */
export interface RowCheck {
  readonly kind: "rowCheck";
  readonly modelName: string;
  readonly storeName: string;
  readonly key: IDBValidKey;
  readonly version: number;
}

/** A foreign key the latest write is known to satisfy, so its check is skipped. */
export interface SatisfiedForeignKey {
  readonly parentModel: string;
  /** The child's foreign-key fields. */
  readonly fields: readonly string[];
  /** The parent fields they reference. Two foreign keys can share the child's fields. */
  readonly parentFields: readonly string[];
}

interface WrittenRow {
  version: number;
  /** The row as the latest write left it. */
  row: Record<string, unknown>;
  /** Every field the statement set, or whose value an action changed. */
  readonly fields: Set<string>;
  /** The fields the statement itself set and no action changed. */
  readonly statementFields: Set<string>;
  satisfied: SatisfiedForeignKey | undefined;
}

/**
 * Tracks the rows one statement and its actions wrote. Each write's check
 * covers every foreign key changed so far, not only the ones the
 * latest write changed. Postgres checks the row's unchanged foreign keys too
 * when the statement writes a row twice.
 */
export class ActionWrites {
  readonly #byStore = new Map<string, Map<string, WrittenRow>>();
  /** Tokens of the parent references found since the last change, so many children with one default share a lookup. */
  readonly #foundParents = new Set<string>();

  /** Records a row the statement itself wrote, which set `fields`, and returns the check to queue for it. */
  recordStatementRow(
    modelName: string,
    storeName: string,
    key: IDBValidKey,
    row: Record<string, unknown>,
    fields: readonly string[]
  ): RowCheck {
    const check = this.record(modelName, storeName, key, row, fields);
    const { statementFields } = this.latest(check)!;
    for (const field of fields) statementFields.add(field);
    return check;
  }

  /**
   * Records that an action wrote `row` and returns the check to queue for
   * it. `changed` names the fields whose value the write changed. `satisfied` names a foreign key the write is known to satisfy, such
   * as the one a cascade copied the parent's new value into.
   */
  record(
    modelName: string,
    storeName: string,
    key: IDBValidKey,
    row: Record<string, unknown>,
    changed: readonly string[],
    satisfied?: SatisfiedForeignKey
  ): RowCheck {
    this.forgetParents();
    let rows = this.#byStore.get(storeName);
    if (!rows) {
      rows = new Map();
      this.#byStore.set(storeName, rows);
    }
    const token = keyToken(key);
    let entry = rows.get(token);
    if (!entry) {
      entry = { version: 0, row, fields: new Set(), statementFields: new Set(), satisfied };
      rows.set(token, entry);
    } else {
      entry.version++;
      entry.row = row;
      entry.satisfied = satisfied;
    }
    for (const field of changed) {
      entry.fields.add(field);
      entry.statementFields.delete(field);
    }
    return { kind: "rowCheck", modelName, storeName, key, version: entry.version };
  }

  /** Whether a check already found the parent row `values` reference, with no change since. */
  hasFoundParent(parentModel: string, fields: readonly string[], values: readonly unknown[]): boolean {
    return this.#foundParents.has(parentToken(parentModel, fields, values));
  }

  /** Remembers that the parent row `values` reference exists. */
  foundParent(parentModel: string, fields: readonly string[], values: readonly unknown[]): void {
    this.#foundParents.add(parentToken(parentModel, fields, values));
  }

  /** Forgets the found parents. Call it when the statement marks another row as deleted; {@link record} does it for writes. */
  forgetParents(): void {
    this.#foundParents.clear();
  }

  /**
   * The row and its written fields when `check` is for the latest write to
   * the row, or `undefined` when a later write replaced it.
   */
  latest(check: RowCheck): Readonly<WrittenRow> | undefined {
    const entry = this.#byStore.get(check.storeName)?.get(keyToken(check.key));
    return entry && entry.version === check.version ? entry : undefined;
  }
}

function parentToken(parentModel: string, fields: readonly string[], values: readonly unknown[]): string {
  return keyToken([parentModel, [...fields], values as IDBValidKey[]]);
}
