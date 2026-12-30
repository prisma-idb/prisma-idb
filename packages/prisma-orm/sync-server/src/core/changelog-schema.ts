import { stripIdbExcludeAttributes } from "@prisma-idb/family-idb/contract-psl";
import { parse, SyntaxNode, TypeAnnotationAst } from "@prisma/orm-framework/psl-parser/syntax";

/**
 * Server-only sync tables appended to the shared PSL source: the changelog, and
 * the current version of each synced row, which outlives its changelog entries.
 *
 * The SQL adapter supplies UUID v7 ids under a per-scope lock so cursor order
 * agrees with commit order. UUID v7 is also the schema default.
 * Keys use a single String column; compound keys need a separate sync design.
 * The SQL target's enum inference selects the operation codec, so this schema
 * does not hardcode a Postgres codec.
 */
const CHANGELOG_MODEL_SQL_PSL = `
enum ChangeOperation {
  create
  update
  delete
}

model Changelog {
  id            String          @id @onCreate(uuid(7))
  model         String
  keyPath       String
  operation     ChangeOperation
  scopeKey      String
  outboxEventId String          @unique
  createdAt     DateTime        @default(now())

  @@index([scopeKey, id])
}

model SyncRowVersion {
  scopeKey     String
  model        String
  keyPath      String
  version      String
  deviceId     String?
  otherVersion String?

  @@id([scopeKey, model, keyPath])
}
`;

/** Appends the synthetic `Changelog` and `SyncRowVersion` models to raw PSL schema text. */
export function injectChangelogModelSql(schema: string): string {
  return `${schema}\n${CHANGELOG_MODEL_SQL_PSL}`;
}

/**
 * Writes each plain `Decimal` type as `Decimal(as: string)`, so the server reads and writes decimals
 * as text, the form the IndexedDB client stores and sync sends. A plain `Decimal` on PostgreSQL is a
 * `BigNumber`, which JSON has no exact form for. The database column is `numeric` either way.
 */
export function readDecimalsAsText(schema: string): string {
  const { document } = parse(schema, "schema.prisma");
  let result = "";
  let cursor = 0;
  for (const element of document.syntax.descendants()) {
    if (!(element instanceof SyntaxNode)) continue;
    const annotation = TypeAnnotationAst.cast(element);
    const name = annotation?.name();
    if (!name || annotation?.isConstructor() || name.path().join(".") !== "Decimal") continue;
    const end = name.syntax.offset + schema.slice(name.syntax.offset).indexOf("Decimal") + "Decimal".length;
    result += `${schema.slice(cursor, end)}(as: string)`;
    cursor = end;
  }
  return result + schema.slice(cursor);
}

/**
 * The composed step a SQL-family config needs to turn a schema authored
 * for `family-idb` (browser client) into the real server schema: strip
 * `@idb.exclude`/`@@idb.exclude` (meaningless to a real server, and the
 * SQL parser hard-errors on the unrecognized `idb` namespace otherwise —
 * see `stripIdbExcludeAttributes`), read decimals as text (see
 * `readDecimalsAsText`), then append the sync models. See
 * `sqlContractWithSync` for the version that also feeds this straight into
 * the SQL family's own parser, in memory.
 */
export function prepareSqlSchemaWithSync(schema: string): string {
  return injectChangelogModelSql(readDecimalsAsText(stripIdbExcludeAttributes(schema)));
}
