import type { Contract, ContractModelBase, ContractReferenceRelation } from "@prisma/orm-framework/contract/types";
import { domainModelsAtDefaultNamespace } from "@prisma/orm-framework/contract/types";
import type {
  ExtractIdbFieldInputTypes,
  ExtractIdbFieldOutputTypes,
  IdbKeyPath,
  IdbModelStorage,
  IdbStorage,
} from "@prisma-idb/target-idb/pack";

// Key comparison lives in target-idb so adapter-idb's filter evaluator can
// share it. Re-exported here for the modules and public exports that already
// import it from this file.
export { fieldValueToken, fieldValuesEqual, isValidIdbKey, keyEquals, keyToken } from "@prisma-idb/target-idb/runtime";

// Re-export so consumers that only import from client-idb don't need a
// separate target-idb dependency.
export type { IdbKeyPath };

// Re-export for consumers who only import from client-idb
export type { IdbStorage };

// ── Model-map extraction from the domain plane ───────────────────────────────

/**
 * Extract the model map from a contract by traversing the domain namespace.
 *
 * Models live under `domain.namespaces[ns].models`. For a single-namespace
 * contract this resolves to the typed model map; falls back to
 * `Record<string, ContractModelBase>` for un-typed/multi-namespace inputs.
 */
type ModelsOf<TContract> = TContract extends { readonly domain: { readonly namespaces: infer NS } }
  ? NS[keyof NS] extends { readonly models: infer M }
    ? M extends Record<string, ContractModelBase>
      ? M
      : Record<string, ContractModelBase>
    : Record<string, ContractModelBase>
  : Record<string, ContractModelBase>;

/** Resolve list metadata from the contract, including optional metadata on untyped contracts. */
export type ModelFieldMany<
  TContract,
  ModelName extends string,
  FieldName extends PropertyKey,
> = ModelName extends keyof ModelsOf<TContract>
  ? FieldName extends keyof ModelsOf<TContract>[ModelName]["fields"]
    ? "many" extends keyof ModelsOf<TContract>[ModelName]["fields"][FieldName]
      ? ModelsOf<TContract>[ModelName]["fields"][FieldName]["many"]
      : undefined
    : undefined
  : undefined;

// ── IdbContract convenience alias ─────────────────────────────────────────────

/**
 * A `Contract` narrowed to the IDB storage shape. Accepts any contract whose
 * `storage` block includes an `stores` record, regardless of the model set or
 * whether type maps are attached.
 */
export type IdbContract = Contract<IdbStorage>;

// ── Row type resolution (full type-maps path) ─────────────────────────────────

/**
 * Resolve the output row type for a model from the contract's type maps.
 *
 * When `fieldOutputTypes` is parameterised (the emitted contract carries
 * `IdbContractWithTypeMaps<Base, IdbTypeMaps<Codecs, FieldOutputTypes, ...>>`),
 * each field gets the exact TypeScript type emitted by the family (e.g. `Date`
 * for `idb/date@1`).
 *
 * Falls back to `Record<string, unknown>` when type maps are absent (plain
 * `IdbContract` or when the model name is not in the type maps).
 */
// FieldOutputTypes = { __unbound__: { User: {...} } } — union over namespace values
// to get the flat model map, then look up ModelName.
type NsFieldOutputTypes<TContract> = ExtractIdbFieldOutputTypes<TContract>[keyof ExtractIdbFieldOutputTypes<TContract>];

/** Resolve a model output row when type maps bind it, or keep an untyped record. */
type ResolvedOutputRow<TContract, ModelName extends string> = string extends keyof ExtractIdbFieldOutputTypes<TContract>
  ? Record<string, unknown>
  : NsFieldOutputTypes<TContract> extends Record<string, unknown>
    ? ModelName extends keyof NsFieldOutputTypes<TContract>
      ? { -readonly [K in keyof NsFieldOutputTypes<TContract>[ModelName]]: NsFieldOutputTypes<TContract>[ModelName][K] }
      : Record<string, unknown>
    : Record<string, unknown>;

/**
 * Resolve the input row type for a model from the contract's type maps.
 *
 * Mirrors `ResolvedOutputRow` but uses `fieldInputTypes` — the input types
 * used for `create()`, `where()`, and mutation payloads.
 */
type NsFieldInputTypes<TContract> = ExtractIdbFieldInputTypes<TContract>[keyof ExtractIdbFieldInputTypes<TContract>];

/** Resolve a model input row from its bound input type map. */
type ResolvedInputRow<TContract, ModelName extends string> = string extends keyof ExtractIdbFieldInputTypes<TContract>
  ? Record<string, unknown>
  : NsFieldInputTypes<TContract> extends Record<string, unknown>
    ? ModelName extends keyof NsFieldInputTypes<TContract>
      ? { -readonly [K in keyof NsFieldInputTypes<TContract>[ModelName]]: NsFieldInputTypes<TContract>[ModelName][K] }
      : Record<string, unknown>
    : Record<string, unknown>;

// ── Public row types ──────────────────────────────────────────────────────────

/** The full TypeScript row shape returned by `all()`, `first()`, and `create()`. */
export type DefaultModelRow<TContract, ModelName extends string> = ResolvedOutputRow<TContract, ModelName>;

// ── Where filter ──────────────────────────────────────────────────────────────

/**
 * Partial equality filter applied as an in-memory predicate during cursor scans.
 *
 * All fields are optional — only provided fields are checked. Values use the
 * output types (from `fieldOutputTypes`) since the values are compared against
 * decoded row data.
 */
export type WhereFilter<TContract, ModelName extends string> = {
  readonly [K in keyof DefaultModelRow<TContract, ModelName>]?: DefaultModelRow<TContract, ModelName>[K];
};

// ── KeyPath / KeyType ─────────────────────────────────────────────────────────

/**
 * The union of a model's `keyPath` field name(s), extracted from
 * the domain model's `storage.keyPath`. For a single-field key this
 * is just that field name; for a compound key it's the union of every member
 * field name (NOT an ordered tuple — see {@link ModelKeyPathOrdered} for the
 * order-preserving form `KeyType` needs).
 *
 * A plain union is what `Omit`/`Pick` need, where order doesn't matter.
 */
export type ModelKeyPath<TContract, ModelName extends string> = ModelName extends keyof ModelsOf<TContract>
  ? ModelsOf<TContract>[ModelName] extends { storage: { keyPath: infer P } }
    ? P extends string
      ? P
      : P extends readonly string[]
        ? P[number]
        : never
    : never
  : never;

/**
 * Like {@link ModelKeyPath}, but preserves declaration order as a tuple
 * (`readonly ["a", "b"]`, not the unioned `"a" | "b"`). A single-field key is
 * normalized to a 1-tuple (`readonly ["id"]`) so `KeyType` below can branch
 * on tuple shape uniformly. Needed because `findUnique`/`delete` accept the
 * key as a positional array for compound-key models (mirroring the
 * `IDBValidKey` array form IDB itself expects), which requires order, unlike
 * `ModelKeyPath`'s Omit/Pick usage.
 */
export type ModelKeyPathOrdered<TContract, ModelName extends string> = ModelName extends keyof ModelsOf<TContract>
  ? ModelsOf<TContract>[ModelName] extends { storage: { keyPath: infer P } }
    ? P extends string
      ? readonly [P]
      : P extends readonly string[]
        ? P
        : never
    : never
  : never;

/** Maps an ordered tuple of key field names to their resolved output types, preserving position. */
type KeyTupleType<TContract, ModelName extends string, Fields extends readonly string[]> = {
  [I in keyof Fields]: Fields[I] extends keyof ResolvedOutputRow<TContract, ModelName>
    ? ResolvedOutputRow<TContract, ModelName>[Fields[I] & keyof ResolvedOutputRow<TContract, ModelName>]
    : IDBValidKey;
};

/**
 * `true` only when `T` is exactly `never` — the tuple-wrap defeats
 * conditional-type distributivity (without it, `never extends never ? A : B`
 * called with a naked, union-distributing `T` short-circuits to `never`
 * itself rather than evaluating `A`/`B`). Needed because `never` is also a
 * structural subtype of every other concrete type (including a 2+-element
 * tuple type), so a plain `ModelKeyPathOrdered<...> extends readonly
 * [string, string, ...string[]]` check would incorrectly match `never`
 * (the loosely-typed/no-type-maps contract case) as if it were a real
 * compound key.
 */
type IsNever<T> = [T] extends [never] ? true : false;

/**
 * TypeScript type of the primary key parameter for `findUnique()`/`delete()`.
 *
 * Single-field keys use the field's resolved output type, such as `string`.
 * Compound-key models get an ordered tuple
 * type (e.g. `[string, Date]` for `@@id([orgId, effectiveFrom])`), matching
 * the `IDBValidKey` array IDB itself expects for a compound key-get — the
 * same value passes straight through to the driver with zero runtime
 * conversion.
 */
export type KeyType<TContract, ModelName extends string> =
  IsNever<ModelKeyPathOrdered<TContract, ModelName>> extends true
    ? ModelKeyPath<TContract, ModelName> extends keyof ResolvedOutputRow<TContract, ModelName>
      ? ResolvedOutputRow<TContract, ModelName>[ModelKeyPath<TContract, ModelName>]
      : IDBValidKey
    : ModelKeyPathOrdered<TContract, ModelName> extends readonly [infer Single extends string]
      ? Single extends keyof ResolvedOutputRow<TContract, ModelName>
        ? ResolvedOutputRow<TContract, ModelName>[Single]
        : IDBValidKey
      : KeyTupleType<TContract, ModelName, ModelKeyPathOrdered<TContract, ModelName>>;

// ── Create input ──────────────────────────────────────────────────────────────

/** The object store name for a model, extracted from `contract.domain...storage.storeName` (used to match `execution.mutations.defaults[].ref.entry`). */
type ModelStoreName<TContract, ModelName extends string> = ModelName extends keyof ModelsOf<TContract>
  ? ModelsOf<TContract>[ModelName] extends { readonly storage: { readonly storeName: infer S } }
    ? S extends string
      ? S
      : never
    : never
  : never;

/** Whether the model's object store has `autoIncrement: true` in `contract.storage.stores` (set by `@default(autoincrement())`). */
type IsAutoIncrementStore<TContract, ModelName extends string> = TContract extends {
  readonly storage: { readonly stores: infer Stores };
}
  ? ModelStoreName<TContract, ModelName> extends keyof Stores
    ? Stores[ModelStoreName<TContract, ModelName>] extends { readonly autoIncrement: true }
      ? true
      : false
    : false
  : false;

/**
 * The primary key field `create()` may omit because IDB generates it: the
 * key of a *single-field*-key model whose store has `autoIncrement: true`.
 * IDB's key generator is numeric-only and never runs without
 * `autoIncrement` — an absent key then makes `add()` throw `DataError` —
 * and it can't fill a compound key (`autoIncrement` + array `keyPath` is
 * rejected). App-generated keys (`uuid()`/`cuid()`) are covered separately
 * by {@link FieldsWithCreateDefault}; any other key must be supplied.
 */
type OptionalKeyPathField<TContract, ModelName extends string> =
  IsAutoIncrementStore<TContract, ModelName> extends true
    ? ModelKeyPathOrdered<TContract, ModelName> extends readonly [infer Single extends string]
      ? Single
      : never
    : never;

/** {@link OptionalKeyPathField}, narrowed to a key that actually exists on the resolved input row (may be absent for models with no typed maps). */
type KeyPathField<TContract, ModelName extends string> = OptionalKeyPathField<TContract, ModelName> &
  keyof ResolvedInputRow<TContract, ModelName>;

/** The flattened `execution.mutations.defaults` array type, or `never` for a contract with no execution section. */
type ExecutionDefaultsOf<TContract> = TContract extends {
  readonly execution: { readonly mutations: { readonly defaults: infer D } };
}
  ? D extends readonly unknown[]
    ? D[number]
    : never
  : never;

/**
 * Column names with an `onCreate` execution default for this model's store —
 * any `@default(...)` field (a literal or `now()`) or `@onCreate(...)` field
 * (`now()`, `uuid()`, `cuid(2)`, ...). These are
 * omittable in `create()` even though the field itself isn't nullable,
 * since the runtime fills them in (`client-idb/src/core/mutation-defaults.ts`).
 */
type FieldsWithCreateDefault<TContract, ModelName extends string> = Extract<
  ExecutionDefaultsOf<TContract>,
  { readonly ref: { readonly entry: ModelStoreName<TContract, ModelName> }; readonly onCreate: unknown }
>["ref"]["field"];

/** {@link FieldsWithCreateDefault}, narrowed to keys that actually exist on the resolved input row (may be absent for models with no typed maps). */
type DefaultedInputField<TContract, ModelName extends string> = FieldsWithCreateDefault<TContract, ModelName> &
  keyof ResolvedInputRow<TContract, ModelName>;

/**
 * Keys of the resolved input row whose contract fields declare `nullable: true`.
 * `create()` stores `null` for one the caller omits (`completeCreateRecord`
 * in `mutation-defaults.ts`). Input types such as JSON's `unknown` can admit
 * `null` even when the contract field is required.
 */
type NullableInputField<TContract, ModelName extends string> = ModelName extends keyof ModelsOf<TContract>
  ? {
      [K in keyof ResolvedInputRow<TContract, ModelName>]-?: K extends keyof ModelsOf<TContract>[ModelName]["fields"]
        ? IsNever<ModelsOf<TContract>[ModelName]["fields"][K]> extends true
          ? never
          : ModelsOf<TContract>[ModelName]["fields"][K] extends { readonly nullable: true }
            ? K
            : never
        : never;
    }[keyof ResolvedInputRow<TContract, ModelName>]
  : never;

/** The fields `create()` may omit: see {@link CreateInput}. */
type OmittableCreateField<TContract, ModelName extends string> =
  | KeyPathField<TContract, ModelName>
  | DefaultedInputField<TContract, ModelName>
  | NullableInputField<TContract, ModelName>;

/**
 * Input shape for `create()`: the full input row with an `autoIncrement`
 * primary key made optional (see {@link OptionalKeyPathField}), every field
 * with an `onCreate` execution default — including a `uuid()`/`cuid()` key —
 * and every nullable field also made optional. Any other key field stays
 * required.
 */
export type CreateInput<TContract, ModelName extends string> = Omit<
  ResolvedInputRow<TContract, ModelName>,
  OmittableCreateField<TContract, ModelName>
> &
  Partial<Pick<ResolvedInputRow<TContract, ModelName>, OmittableCreateField<TContract, ModelName>>>;

// ── Relations ─────────────────────────────────────────────────────────────────

/** Extract the relations record for a model. */
type ModelRelations<TContract, ModelName extends string> = ModelName extends keyof ModelsOf<TContract>
  ? ModelsOf<TContract>[ModelName] extends { relations: infer R }
    ? R extends Record<string, unknown>
      ? R
      : Record<string, never>
    : Record<string, never>
  : Record<string, never>;

/**
 * Union of relation keys on a model that are `ContractReferenceRelation`s
 * (i.e. cross-store joins, not embedded documents).
 *
 * Used to constrain the `include()` method's `relation` parameter to only
 * valid reference relation names.
 */
export type ReferenceRelKeys<TContract, ModelName extends string> = {
  [K in keyof ModelRelations<TContract, ModelName>]: ModelRelations<
    TContract,
    ModelName
  >[K] extends ContractReferenceRelation
    ? K
    : never;
}[keyof ModelRelations<TContract, ModelName>] &
  string;

/**
 * TypeScript row type for an included relation.
 *
 * - `1:N` cardinality → `RelatedRow[]`
 * - `N:1` or `1:1` cardinality → `RelatedRow | null`
 */
type RelationRowType<TContract, ModelName extends string, RelKey extends string> = RelKey extends keyof ModelRelations<
  TContract,
  ModelName
>
  ? ModelRelations<TContract, ModelName>[RelKey] extends ContractReferenceRelation
    ? ModelRelations<TContract, ModelName>[RelKey] extends {
        to: { model: infer To extends string };
        cardinality: infer C;
      }
      ? C extends "1:N"
        ? DefaultModelRow<TContract, To>[]
        : DefaultModelRow<TContract, To> | null
      : never
    : never
  : never;

/**
 * Per-relation include marker tracked at the type level.
 *
 * - `true` — the relation is loaded as rows (array for `1:N`, single/null
 *   otherwise), optionally refined by a `where`/`orderBy`/`take` callback.
 * - `"scalar"` — the relation is reduced to a `count()`, so the
 *   row field becomes a `number` instead of related rows.
 */
export type IncludeMarker = true | "scalar";

/** Which relations are included in the current accessor chain. */
export type IncludeSpec<TContract, ModelName extends string> = Partial<
  Record<ReferenceRelKeys<TContract, ModelName>, IncludeMarker>
>;

/** Empty include spec — no relations included. */
export type NoIncludes = Record<never, never>;

/**
 * The relation fields contributed by a set of `.include()` calls.
 *
 * A key is added only when its `TIncludes` marker is set; the field type is
 * `number` for a scalar `count()` include and the cardinality-shaped related
 * row(s) otherwise. Split out from {@link IncludedRow} so {@link SelectedRow}
 * can re-use it on top of a projected (picked) scalar base.
 */
export type IncludeFields<TContract, ModelName extends string, TIncludes extends IncludeSpec<TContract, ModelName>> = {
  -readonly [
    K in keyof TIncludes & string as TIncludes[K] extends IncludeMarker ? K : never
  ]: TIncludes[K] extends "scalar" ? number : RelationRowType<TContract, ModelName, K>;
};

/**
 * A row type that merges the base model row with any included relation fields.
 *
 * The extra fields are only added when the corresponding key in `TIncludes` is
 * set, so the type stays narrow until `.include()` is called.
 */
export type IncludedRow<
  TContract,
  ModelName extends string,
  TIncludes extends IncludeSpec<TContract, ModelName>,
> = DefaultModelRow<TContract, ModelName> & IncludeFields<TContract, ModelName, TIncludes>;

/**
 * The row type after an optional `.select()` projection.
 *
 * When `TSelected` is `never` (no `.select()` call) the full {@link IncludedRow}
 * is returned. Otherwise the scalar base is narrowed to the picked fields, with
 * any included relation fields preserved (mirrors the vendor `select()` which
 * keeps relations and narrows only scalar columns).
 */
export type SelectedRow<
  TContract,
  ModelName extends string,
  TIncludes extends IncludeSpec<TContract, ModelName>,
  TSelected extends string,
> = [TSelected] extends [never]
  ? IncludedRow<TContract, ModelName, TIncludes>
  : Pick<DefaultModelRow<TContract, ModelName>, TSelected & keyof DefaultModelRow<TContract, ModelName>> &
      IncludeFields<TContract, ModelName, TIncludes>;

// ── Patch input ───────────────────────────────────────────────────────────────

// Patches shallow-merge fields, so a dotted key excludes its whole containing
// field. Distribute over compound-key members to omit every containing field.
/** The containing field replaced by a shallow patch of a dotted primary-key path. */
type KeyPathRoot<Path extends string> = Path extends `${infer Field}.${string}` ? Field : Path;

/** Model fields that a patch may change without replacing primary-key data. */
type MutableModelRow<TContract, ModelName extends string> = Omit<
  DefaultModelRow<TContract, ModelName>,
  KeyPathRoot<ModelKeyPath<TContract, ModelName>>
>;

// An empty object type accepts arbitrary fields. When no mutable fields remain,
// allow empty patches while rejecting every supplied field, including keys.
/** An optional patch that still rejects extra fields when the row has no mutable fields. */
type PartialPatch<Row> = keyof Row extends never ? Record<string, never> : Partial<Row>;

/**
 * Partial update shape for `update()`, `updateAll()`, `updateCount()`, and the
 * `update` arm of `upsert()`. Primary-key fields are excluded. Remaining
 * fields are optional and shallow-merged onto the existing record. The
 * conditional preserves each model's fields when ModelName is a union,
 * while unresolved model names keep the untyped row fallback.
 */
export type PatchInput<TContract, ModelName extends string> =
  IsNever<ModelName> extends true
    ? Partial<DefaultModelRow<TContract, ModelName>>
    : ModelName extends string
      ? PartialPatch<MutableModelRow<TContract, ModelName>>
      : never;

// ── Relation mutation types ───────────────────────────────────────────────────

/** Extracts the `to` model name for a named relation on a model. */
export type RelatedModelOf<
  TContract,
  ModelName extends string,
  RelName extends string,
> = ModelName extends keyof ModelsOf<TContract>
  ? ModelsOf<TContract>[ModelName] extends {
      relations: Record<RelName, { to: { model: infer To extends string } }>;
    }
    ? To
    : string
  : string;

/** Nested-create descriptor: insert one or more related records. */
export interface RelationMutationCreate<TContract, ModelName extends string> {
  readonly kind: "create";
  readonly data: readonly CreateInput<TContract, ModelName>[];
}

/** Nested-connect descriptor: link existing records to the parent via FK update. */
export interface RelationMutationConnect {
  readonly kind: "connect";
  readonly criteria: readonly Record<string, unknown>[];
}

/**
 * Nested-disconnect descriptor: unlink related records by setting FK to null.
 * With no criteria, disconnects all child records from this parent.
 */
export interface RelationMutationDisconnect {
  readonly kind: "disconnect";
  readonly criteria?: readonly Record<string, unknown>[];
}

/** Discriminated union of all nested relation mutation descriptors. */
export type IdbRelationMutation<TContract, ModelName extends string> =
  RelationMutationCreate<TContract, ModelName> | RelationMutationConnect | RelationMutationDisconnect;

/** Relation mutator object passed to the user's relation callback. */
export interface IdbRelationMutator<TContract, ModelName extends string> {
  create(
    data: CreateInput<TContract, ModelName> | readonly CreateInput<TContract, ModelName>[]
  ): RelationMutationCreate<TContract, ModelName>;
  connect(criteria: Record<string, unknown> | readonly Record<string, unknown>[]): RelationMutationConnect;
  disconnect(criteria?: readonly Record<string, unknown>[]): RelationMutationDisconnect;
}

/**
 * Maps each reference relation key to an optional mutation callback.
 *
 * When `ReferenceRelKeys` widens to `string` (a loosely-typed `IdbContract`
 * with no emitted type maps), a naive mapped type would become an index
 * signature `{ [k: string]: callback }` that incorrectly forces *every* field —
 * scalars included — to be a relation callback, so even `create({ name: "x" })`
 * would fail to type-check. The `string extends …` guard detects that case and
 * contributes no constraint (`& unknown` is identity), leaving plain scalar
 * payloads valid. Precisely-typed contracts (the emitted `contract.d.ts`)
 * resolve `ReferenceRelKeys` to a finite union and get the full callback typing.
 */
type RelationMutationFields<TContract, ModelName extends string> =
  string extends ReferenceRelKeys<TContract, ModelName>
    ? unknown
    : Partial<{
        [K in ReferenceRelKeys<TContract, ModelName>]: (
          mutator: IdbRelationMutator<TContract, RelatedModelOf<TContract, ModelName, K>>
        ) => IdbRelationMutation<TContract, RelatedModelOf<TContract, ModelName, K>>;
      }>;

type SameType<A, B> = [A, B] extends [B, A] ? true : false;

type JoinPairs<Local extends readonly string[], Target extends readonly string[]> = {
  [I in keyof Local]: readonly [Local[I], Target[I & keyof Target]];
}[number];

type HasRepeatedJoinField<
  Fields extends readonly string[],
  Seen = never,
  Index extends unknown[] = [],
> = number extends Fields["length"]
  ? false
  : Index["length"] extends Fields["length"]
    ? false
    : Fields[Index["length"]] extends Seen
      ? true
      : HasRepeatedJoinField<Fields, Seen | Fields[Index["length"]], [...Index, unknown]>;

type ReciprocalCardinality<
  TContract,
  Model extends string,
  Related extends string,
  Local extends readonly string[],
  Target extends readonly string[],
  Relations = ModelRelations<TContract, Related>,
> = {
  [K in keyof Relations]: Relations[K] extends {
    readonly to: { readonly model: Model };
    readonly cardinality: infer Cardinality;
    readonly on: {
      readonly localFields: infer InverseLocal extends readonly string[];
      readonly targetFields: infer InverseTarget extends readonly string[];
    };
  }
    ? SameType<JoinPairs<Local, Target>, JoinPairs<InverseTarget, InverseLocal>> extends true
      ? Cardinality
      : never
    : never;
}[keyof Relations];

/** Checks whether a one-to-one relation can supply foreign-key fields in create input. */
type OwnsOneToOne<
  TContract,
  Model extends string,
  Related extends string,
  Local extends readonly string[],
  Target extends readonly string[],
  Reciprocal = ReciprocalCardinality<TContract, Model, Related, Local, Target>,
> = true extends HasRepeatedJoinField<Local> | HasRepeatedJoinField<Target>
  ? false
  : "N:1" extends Reciprocal
    ? false
    : "1:N" extends Reciprocal
      ? true
      : SameType<Local[number], ModelKeyPath<TContract, Model>> extends true
        ? false
        : SameType<Target[number], ModelKeyPath<TContract, Related>>;

/** FK fields that a relation callback can supply during create. */
type OwnedForeignKeyFieldsByRelation<
  TContract,
  Model extends string,
  Cardinality extends "N:1" | "1:1",
  Relations = ModelRelations<TContract, Model>,
> = {
  [K in keyof Relations]: Relations[K] extends {
    readonly cardinality: infer Actual extends Cardinality;
    readonly to: { readonly model: infer Related extends string };
    readonly on: {
      readonly localFields: infer Local extends readonly string[];
      readonly targetFields: infer Target extends readonly string[];
    };
  }
    ? Actual extends "N:1"
      ? Local[number]
      : Actual extends "1:1"
        ? OwnsOneToOne<TContract, Model, Related, Local, Target> extends true
          ? Local[number]
          : never
        : never
    : never;
};

type OwnedForeignKeyFields<
  TContract,
  Model extends string,
  Cardinality extends "N:1" | "1:1" = "N:1" | "1:1",
  Fields = OwnedForeignKeyFieldsByRelation<TContract, Model, Cardinality>,
> = Fields[keyof Fields] & string;

type CallbackSupplyingField<Field, Callbacks, FieldsByRelation> = {
  [K in keyof Callbacks & keyof FieldsByRelation]: Field extends FieldsByRelation[K]
    ? Required<Pick<Callbacks, K>>
    : never;
}[keyof Callbacks & keyof FieldsByRelation];

/** Each newly optional FK value still needs a scalar input or an owning callback that supplies it. */
type OneToOneCreateRequirements<
  TContract,
  Model extends string,
  Scalar = CreateInput<TContract, Model>,
  Callbacks = RelationMutationFields<TContract, Model>,
  OwnerFields = OwnedForeignKeyFieldsByRelation<TContract, Model, "1:1">,
  Fields extends keyof Scalar = Exclude<
    OwnerFields[keyof OwnerFields],
    OwnedForeignKeyFields<TContract, Model, "N:1">
  > &
    keyof Scalar,
  Requirements = {
    [F in Fields]: (input: Pick<Scalar, F> | CallbackSupplyingField<F, Callbacks, OwnerFields>) => void;
  }[Fields],
> = [Requirements] extends [never] ? unknown : [Requirements] extends [(input: infer Input) => void] ? Input : unknown;

/** A relation callback can populate the same FK fields as scalar create input. */
type NestedCreateInput<TContract, ModelName extends string> = Omit<
  CreateInput<TContract, ModelName>,
  OwnedForeignKeyFields<TContract, ModelName>
> &
  Partial<
    Pick<
      CreateInput<TContract, ModelName>,
      OwnedForeignKeyFields<TContract, ModelName> & keyof CreateInput<TContract, ModelName>
    >
  >;

/** Input shape for create with optional relation callbacks supplying their own foreign keys. */
export type MutationCreateInput<TContract, ModelName extends string> = NestedCreateInput<TContract, ModelName> &
  RelationMutationFields<TContract, ModelName> &
  OneToOneCreateRequirements<TContract, ModelName>;

/**
 * Input shape for `update()` with optional relation callbacks.
 * Non-key scalar fields are optional (shallow merge); relation fields accept
 * `connect` or `disconnect` callbacks. Check emptiness after adding relation
 * fields so a key-only scalar row can still accept declared callbacks without
 * an incompatible never index signature.
 */
export type MutationUpdateInput<TContract, ModelName extends string> =
  IsNever<ModelName> extends true
    ? PatchInput<TContract, ModelName> & RelationMutationFields<TContract, ModelName>
    : ModelName extends string
      ? PartialPatch<MutableModelRow<TContract, ModelName> & RelationMutationFields<TContract, ModelName>>
      : never;

// ── OrderBy spec ─────────────────────────────────────────────────────────────

/** Sort direction for `orderBy()`. */
export type SortDirection = "asc" | "desc";

/** Partial sort spec: field name → direction. */
export type OrderBySpec<TContract, ModelName extends string> = Partial<
  Record<string & keyof DefaultModelRow<TContract, ModelName>, SortDirection>
>;

// ── Aggregate / groupBy ───────────────────────────────────────────────────────

/** The five aggregation functions, matching the vendor `AggregateFn`. */
export type AggregateFn = "count" | "sum" | "avg" | "min" | "max";

/**
 * Fields eligible for numeric aggregation (`sum`/`avg`/`min`/`max`).
 *
 * For an emitted (precisely-typed) contract this narrows to the fields whose
 * output type is assignable to `number`. For a loosely-typed `IdbContract`
 * (no type maps — `DefaultModelRow` is `Record<string, unknown>`) the row key
 * set widens to `string`, so we allow any field name rather than collapsing to
 * `never`. Runtime validation still requires a declared scalar Int or Float
 * field. Mirrors `NumericFieldNames` from `sql-orm-client`, trait-free.
 */
export type NumericFieldNames<TContract, ModelName extends string> = string extends keyof DefaultModelRow<
  TContract,
  ModelName
>
  ? string
  : {
      [K in keyof DefaultModelRow<TContract, ModelName> & string]: NonNullable<
        DefaultModelRow<TContract, ModelName>[K]
      > extends number
        ? K
        : never;
    }[keyof DefaultModelRow<TContract, ModelName> & string];

declare const idbAggregateResultBrand: unique symbol;

/**
 * A single aggregation selector produced by the {@link IdbAggregateBuilder}.
 *
 * The phantom `Result` brand carries the per-selector result type so
 * {@link IdbAggregateResult} can map each alias back to its value type.
 * Mirrors the vendor `AggregateSelector`.
 */
export interface IdbAggregateSelector<Result> {
  readonly kind: "aggregate";
  readonly fn: AggregateFn;
  readonly field?: string;
  readonly [idbAggregateResultBrand]?: Result;
}

/** A map of result aliases → aggregation selectors (the `aggregate()` spec). */
export type IdbAggregateSpec = Record<string, IdbAggregateSelector<unknown>>;

/** The result row shape for an {@link IdbAggregateSpec}: alias → value type. */
export type IdbAggregateResult<Spec extends IdbAggregateSpec> = {
  [K in keyof Spec]: Spec[K] extends IdbAggregateSelector<infer Result> ? Result : never;
};

/**
 * The builder handed to an `.aggregate(agg => …)` callback. `count()` is always
 * available; the field reducers are constrained to {@link NumericFieldNames}.
 * Mirrors the vendor `AggregateBuilder`, minus the SQL column mapping.
 */
export interface IdbAggregateBuilder<TContract, ModelName extends string> {
  count(): IdbAggregateSelector<number>;
  sum<F extends NumericFieldNames<TContract, ModelName>>(field: F): IdbAggregateSelector<number | null>;
  avg<F extends NumericFieldNames<TContract, ModelName>>(field: F): IdbAggregateSelector<number | null>;
  min<F extends NumericFieldNames<TContract, ModelName>>(field: F): IdbAggregateSelector<number | null>;
  max<F extends NumericFieldNames<TContract, ModelName>>(field: F): IdbAggregateSelector<number | null>;
}

// ── Model storage helpers ─────────────────────────────────────────────────────

/**
 * Extract the `storeName` from a model's storage metadata at runtime.
 * Falls back to the model name if `storeName` is absent.
 */
export function getStoreName(contract: IdbContract, modelName: string): string {
  const model = domainModelsAtDefaultNamespace(contract.domain)[modelName];
  return (model?.storage as IdbModelStorage | undefined)?.storeName ?? modelName;
}

/**
 * Extract the `keyPath` from a model's storage metadata at runtime.
 * A single field name for the common case; an ordered array of field names
 * for a compound primary key.
 *
 * @throws if the model is unknown or its storage has no `keyPath` — a
 * validated contract always has one, so this only fires on a malformed or
 * hand-built contract, where guessing a key name would silently read/write
 * the wrong key.
 */
export function getKeyPath(contract: IdbContract, modelName: string): IdbKeyPath {
  const model = domainModelsAtDefaultNamespace(contract.domain)[modelName];
  const keyPath = (model?.storage as IdbModelStorage | undefined)?.keyPath;
  if (keyPath === undefined) {
    throw new Error(`Model "${modelName}" has no storage.keyPath in the contract.`);
  }
  return keyPath;
}

/**
 * Extracts a row's primary key as an {@link IDBValidKey} — the scalar value
 * at `row[keyPath]` for a single-field key, or an ordered array of the
 * compound key's member field values (matching the array form IDB itself
 * expects for a compound `keyPath`). The one construction site every
 * key-get/put/delete/update call should route through, so compound-key field
 * order stays consistent everywhere.
 */
export function extractKeyFromRow(row: Record<string, unknown>, keyPath: IdbKeyPath): IDBValidKey {
  if (typeof keyPath === "string") return row[keyPath] as IDBValidKey;
  return keyPath.map((field) => row[field]) as IDBValidKey;
}

/**
 * Resolve a model's named relation to a {@link ContractReferenceRelation} at
 * runtime, or `undefined` when the relation is absent or an embedded relation
 * (no `on` join block). Used by `include()` to find the related model name and
 * cardinality before building the child-accessor refinement.
 */
export function getRelation(
  contract: IdbContract,
  modelName: string,
  relName: string
): ContractReferenceRelation | undefined {
  const relation = domainModelsAtDefaultNamespace(contract.domain)[modelName]?.relations?.[relName];
  if (relation === undefined || !("on" in relation)) return undefined;
  return relation as ContractReferenceRelation;
}
