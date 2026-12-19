import type { SyncServerContract } from "./ownership-dag";

type AnyModels = Record<string, { readonly fields: Record<string, unknown> }>;

/**
 * The model map of a contract, read from `domain.namespaces[ns].models`.
 * Emitted contracts carry literal model names here. A contract without a
 * typed model map, such as the base `Contract` type, falls back to a
 * string-keyed record.
 */
export type SyncModelsOf<TContract> = TContract extends { readonly domain: { readonly namespaces: infer NS } }
  ? NS[keyof NS] extends { readonly models: infer M }
    ? M extends AnyModels
      ? M
      : AnyModels
    : AnyModels
  : AnyModels;

/** The model names of a contract. This is `string` for an untyped contract. */
export type SyncModelName<TContract> = keyof SyncModelsOf<TContract> & string;

/**
 * The field names of model `M` in a contract. Only scalar and value fields
 * count; relations live under `relations`. This is `string` when the model
 * or its fields are untyped.
 */
export type SyncFieldName<TContract, M extends string> = M extends keyof SyncModelsOf<TContract>
  ? SyncModelsOf<TContract>[M] extends { readonly fields: infer F }
    ? keyof F & string
    : string
  : string;

/**
 * A model name present in both the server and the client contract. When only
 * one contract is typed, this is that contract's model names. When neither is
 * typed, it is `string`.
 */
export type SyncRootModelName<
  TContract extends SyncServerContract,
  TClientContract extends SyncServerContract,
> = SyncModelName<TContract> & SyncModelName<TClientContract>;
