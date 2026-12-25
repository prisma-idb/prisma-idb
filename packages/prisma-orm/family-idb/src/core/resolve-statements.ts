import type { ResolvedMigrationStatement } from "@prisma/orm-framework/components/control";
import type { Contract, ContractField, ContractModelBase } from "@prisma/orm-framework/contract/types";
import {
  asNamespaceId,
  domainModelsAtDefaultNamespace,
  UNBOUND_NAMESPACE_ID,
} from "@prisma/orm-framework/contract/types";
import { canonicalStringify } from "@prisma/orm-framework/utils/canonical-stringify";
import { notOk, ok, type Result } from "@prisma/orm-framework/utils/result";

/** A statement as the user wrote it: `--rename Todo:Task` is `{ verb: "rename", text: "Todo:Task" }`. */
export interface StatementText {
  readonly verb: "rename" | "convert" | "backfill";
  readonly text: string;
}

export interface StatementRefusal {
  readonly message: string;
  readonly why: string;
  readonly fix: string;
}

interface Coordinate {
  readonly model: string;
  readonly field?: string;
}

const NAMESPACE_ID = asNamespaceId(UNBOUND_NAMESPACE_ID);

const FORMS = {
  rename: "Write --rename Profile:User for a model, or --rename User.name:User.fullName for a field.",
  convert: "Name the field as the new contract declares it, for example --convert User.age.",
  backfill: "Name the field as the new contract declares it, for example --backfill User.age.",
} as const;

/** Reads `Model` or `Model.field`, each with or without the `unbound.` namespace in front. */
function parseCoordinate(text: string): Coordinate | undefined {
  const parts = text.split(".");
  if (parts.length > 1 && parts[0] === UNBOUND_NAMESPACE_ID) parts.shift();
  const [model, field, ...rest] = parts;
  if (!model || field === "" || rest.length > 0) return undefined;
  return field === undefined ? { model } : { model, field };
}

function own<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/**
 * Whether both fields hold values of the same type. Nullability isn't part of the type. An enum's namespace
 * isn't compared: IndexedDB has one, which contracts from before Prisma 8.0.1 name `__unbound__`.
 */
function sameType(a: ContractField, b: ContractField): boolean {
  const shape = ({ type, many, dict, valueSet }: ContractField) =>
    canonicalStringify({
      type,
      many: many ?? false,
      dict: dict ?? false,
      valueSet: valueSet ? { ...valueSet, namespaceId: UNBOUND_NAMESPACE_ID } : null,
    });
  return shape(a) === shape(b);
}

/**
 * Resolves `--rename`, `--convert` and `--backfill` against the contract a migration starts from and
 * the one it ends at.
 *
 * Statements use the new contract's names. A field rename can name its old side by either the old or
 * the new model name. Renames resolve first, so a convert or backfill can name a renamed field
 * wherever it is given. The planner then checks what IndexedDB can carry out.
 */
export function resolveStatements(input: {
  readonly statements: readonly StatementText[];
  readonly origin: Contract;
  readonly destination: Contract;
}): Result<readonly ResolvedMigrationStatement[], StatementRefusal> {
  if (input.statements.length === 0) return ok([]);
  const origin = domainModelsAtDefaultNamespace(input.origin.domain) as Readonly<Record<string, ContractModelBase>>;
  const destination = domainModelsAtDefaultNamespace(input.destination.domain) as typeof origin;
  const resolved: (ResolvedMigrationStatement | undefined)[] = input.statements.map(() => undefined);
  const oldModelOf = new Map<string, string>();
  const oldFieldOf = new Map<string, string>();
  const seen = new Set<string>();

  const refuse = (statement: StatementText, why: string, fix: string = FORMS[statement.verb]) =>
    notOk({ message: `Cannot resolve statement "--${statement.verb} ${statement.text}"`, why, fix });
  const hasField = (model: ContractModelBase, field: string) => Object.hasOwn(model.fields, field);

  const renames = input.statements.flatMap((statement, index) =>
    statement.verb === "rename" ? [{ statement, index, sides: statement.text.split(":").map(parseCoordinate) }] : []
  );
  for (const { statement, sides } of renames) {
    const [from, to] = sides;
    if (sides.length !== 2 || !from || !to || (from.field === undefined) !== (to.field === undefined)) {
      return refuse(statement, "A rename names the old and the new name, and both must be models or both fields.");
    }
  }

  for (const { statement, index, sides } of renames) {
    const from = sides[0]!;
    const to = sides[1]!;
    if (from.field !== undefined) continue;
    if (!own(origin, from.model)) return refuse(statement, `The origin contract has no model "${from.model}".`);
    if (!own(destination, to.model)) {
      return refuse(statement, `The destination contract has no model "${to.model}".`);
    }
    if (own(destination, from.model)) {
      return refuse(statement, `The destination contract still has a model "${from.model}".`);
    }
    if (own(origin, to.model)) return refuse(statement, `The origin contract already has a model "${to.model}".`);
    if (oldModelOf.has(to.model) || [...oldModelOf.values()].includes(from.model)) {
      return refuse(statement, "An earlier statement already renames one of these models.");
    }
    oldModelOf.set(to.model, from.model);
    resolved[index] = {
      kind: "rename",
      entity: "model",
      from: { namespaceId: NAMESPACE_ID, model: from.model },
      to: { namespaceId: NAMESPACE_ID, model: to.model },
    };
  }

  for (const { statement, index, sides } of renames) {
    const from = sides[0]!;
    const to = sides[1]!;
    if (from.field === undefined || to.field === undefined) continue;
    const after = own(destination, to.model);
    if (!after) return refuse(statement, `The destination contract has no model "${to.model}".`);
    const oldModel = oldModelOf.get(to.model) ?? to.model;
    if (from.model !== to.model && from.model !== oldModel) {
      return refuse(statement, "A field rename keeps the field in the same model.");
    }
    const before = own(origin, oldModel);
    if (!before) {
      return refuse(
        statement,
        `The origin contract has no model "${oldModel}".`,
        `If the model was renamed, add --rename <old name>:${to.model}.`
      );
    }
    if (!hasField(before, from.field)) {
      return refuse(statement, `The origin model "${oldModel}" has no field "${from.field}".`);
    }
    if (!hasField(after, to.field)) {
      return refuse(statement, `The destination model "${to.model}" has no field "${to.field}".`);
    }
    oldFieldOf.set(`${to.model}.${to.field}`, from.field);
    resolved[index] = {
      kind: "rename",
      entity: "field",
      from: { namespaceId: NAMESPACE_ID, model: oldModel, field: from.field },
      to: { namespaceId: NAMESPACE_ID, model: to.model, field: to.field },
    };
  }

  for (const [index, statement] of input.statements.entries()) {
    const { verb, text } = statement;
    if (verb === "rename") continue;
    const target = parseCoordinate(text);
    if (target?.field === undefined) return refuse(statement, `"${text}" doesn't name a field.`);
    const { model, field } = target;
    const name = `${model}.${field}`;
    const leaveOut = `Leave out --${verb} ${text}.`;
    const after = own(destination, model);
    if (!after) return refuse(statement, `The destination contract has no model "${model}".`);
    const newField = own(after.fields, field);
    if (!newField) return refuse(statement, `The destination model "${model}" has no field "${field}".`);
    if (seen.has(`${verb}:${name}`))
      return refuse(statement, "An earlier statement already names this field.", leaveOut);
    seen.add(`${verb}:${name}`);

    const oldModel = oldModelOf.get(model) ?? model;
    const before = own(origin, oldModel);
    if (!before) {
      return refuse(
        statement,
        `The origin contract has no model "${oldModel}", so there are no existing records to ${verb}.`,
        `If the model was renamed, add --rename <old name>:${model}. Otherwise, leave out --${verb} ${text}.`
      );
    }
    const oldField = own(before.fields, oldFieldOf.get(name) ?? field);
    if (verb === "backfill") {
      if (newField.nullable) {
        return refuse(statement, `The field "${text}" is optional, so no existing record needs a value.`, leaveOut);
      }
      if (oldField && !oldField.nullable) {
        return refuse(statement, `The field "${text}" is already required, so every record has a value.`, leaveOut);
      }
    } else if (!oldField) {
      return refuse(
        statement,
        `The origin model "${oldModel}" has no field "${field}".`,
        `If the field was renamed, add --rename ${model}.<old name>:${name}. Otherwise, leave out --convert ${text}.`
      );
    } else if (sameType(oldField, newField)) {
      return refuse(statement, `The field "${text}" has the same type in both contracts.`, leaveOut);
    }
    resolved[index] = { kind: verb, entity: "field", field: { namespaceId: NAMESPACE_ID, model, field } };
  }

  return ok(resolved.filter((statement) => statement !== undefined));
}
