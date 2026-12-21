# ADR 015: Validation derived from the contract

- **Status:** Accepted. Implemented.
- **Date:** 2026-08-13
- **Area:** Sync

## Summary

Validate synced records using arktype validators derived from the contract at runtime. Push shape checks precede ownership checks. Pulled records are decoded and validated before opening the write transaction. No validator code is generated.

## Context

`decodeJsonRecord` converts wire values into native values but does not check missing fields, incorrect types, enums or extra fields. Before this decision, malformed push events reached ownership and database work, while malformed pulls could write corrupt records or disappear into the catch-all skip count.

## Decision

### Runtime validators and strict records

`target-idb/runtime` exports `validateRecord(contract, modelName, record): ValidationResult`, `validateKeyFields` for key-only records and `validateKeyPath` for IndexedDB key values (including compound keys). Results are `{ ok: true }` or `{ ok: false, issues: string[] }`; validation does not mutate input.

Validators are cached by contract identity, codec lookup identity, model and validation mode. Contracts and codec lookups must remain immutable during use. Separate contract instances cannot share a model's validator accidentally.

Each field derives its native application type from codec metadata. All `idb/*` codecs are covered, including `Date`, `bigint` and `Uint8Array`. Dates must be valid, numbers finite, and `idb/int32@1` values integral and within int32 bounds. Enums use their declared member **values**, including mapped values, rather than member names. Value objects and dictionaries also derive their shape from the domain. Unsupported codecs or value-set references fail closed with validation issues.

Union fields are unsupported and fail closed. Contract validation rejects model and value-object union fields. Runtime validator construction and JSON decoding reject them too. Upstream [ADR 179](https://github.com/prisma/prisma/blob/5ce30c940ba2767d9845a5a2c01ca7a75916eb63/docs/architecture%20docs/adrs/ADR%20179%20-%20Union%20field%20types.md) defines undiscriminated unions resolved by runtime type inspection. The framework retains that contract type, but the IDB authoring surfaces expose no union fields and the IDB decoder has no member codec dispatch. Revisit this decision when upstream union authoring can be used by the IDB family.

The validator rejects extra fields, including in nested value objects and partial patches. Full records require every declared field, including fields that accept `null`. Field nullability applies to the list or dictionary container. The list declaration controls element nullability separately.

Local ORM writes reuse these validators after applying defaults and resolving relation fields. Creates validate complete native records, except that an auto-increment key may be omitted when IndexedDB generates it. A create input may omit a nullable field that has no default, as upstream SQL create inputs can. IndexedDB has no column defaults, so the ORM fills the omitted field with `null` in the same step that applies defaults and resolves relation fields. Validation then sees a complete record, and the stored row stays complete. An explicit `undefined` counts as omitted. Required fields must still be supplied. Updates validate only supplied fields and require complete value-object replacements.

### JSON values

Local writes, sync pushes, and sync pulls use one JSON validator for `idb/json@1`, `pg/json@1`, and `pg/jsonb@1`. It accepts strings, booleans, finite numbers, `null`, and arrays and plain objects of those values. Rejecting values such as `undefined` and array holes ensures IndexedDB and sync see the same members.

- **Nullability.** A required JSON scalar accepts JSON `null` and still requires the field. Sync carries the JSON value itself. See [Prisma's JSON null semantics](https://www.prisma.io/docs/orm/v7/prisma-client/special-fields-and-types/working-with-json-fields#using-null-values) for the distinction between JSON null and database NULL.
- **Property descriptors.** The validator inspects descriptors before traversing list elements or dictionary entries. It rejects accessors and non-enumerable entries, and it accepts plain objects from other JavaScript realms.
- **Nesting and shared references.** The validator walks containers without recursion. It rejects cycles and limits the longest path to 1,000 containers, including paths through shared objects. Repeated subtrees share a budget of 1,000,000 units, counting values, object properties, and UTF-16 code units in strings and property names.
- **Copies.** Local ORM writes and sync pulls capture JSON data before validating the record. They persist the captured value so later changes to the input object cannot change the stored data.

### Shared implementation, server contract

The implementation stays in `target-idb` next to `decodeJsonRecord`, and `sync-server` adds a runtime dependency on its browser-safe runtime export. The record builder itself only needs the framework's `ContractWithDomain`, not IndexedDB storage. Its optional codec lookup supplies native application types from another family.

`sync-server` validates against the **server contract**, never the client-projected contract. Its default lookup covers IDB and the common SQL/Postgres codecs using explicit codec-id-to-application-type mappings (SQL `targetTypes` describe database types, not JavaScript values); other families can supply `CreateSyncServerOptions.codecLookup`. Unsupported application representations require an appropriate codec mapping rather than falling back to unchecked data. Ownership and key resolution retain their existing family-neutral interfaces and single-key sync limitation. Compound-key validation is supported by the target helpers; compound-key ownership is not added by this ADR.

### Push validation

`validatePush` validates keys first, then records, and only then resolves ownership paths. `PushValidationResult.check` can now be `{ kind: "validation-failure", error, issues }`, where `error` is `KEYPATH_VALIDATION_FAILURE` or `RECORD_VALIDATION_FAILURE`. Unknown, client-excluded and `@@ignore` models retain their existing unknown-model result.

Creates validate full input, allowing omitted nullable fields because the server ORM fills them with null. Updates validate supplied patch fields; absent fields remain unchanged. Deletes validate only the key. The standalone `validateRecord` default remains strict for complete synced records.

The SQL batch adapter includes update patches in validation and revives JSON date, bigint and bytes values before calling `validatePush`. It returns non-retryable validation error codes without opening an ownership/write transaction. Updates cannot reassign the primary key through a patch. The record's key in wire form is passed as the required `SyncPushEvent.wireKey`: ownership checks and changelog `keyPath` use it, while the revived `payload` is validated and used for ORM queries. Making the field required means a caller can't skip it and silently compare the wrong key form. Root scope comparisons use wire keys too. SQL BigInt keys can round-trip to an IDB string-key projection; native bigint IndexedDB primary keys remain unsupported.

Its lower-level `applyPushEvent` also accepts and short-circuits validation-failure checks.

### Pull validation and reporting

`applyPull` decodes each record and key, validates them and checks that the record's primary key matches the changelog key before opening the write transaction. Decode failures, invalid keys and invalid records skip the row without throwing. A null record still means an ownership revocation and applies as a delete; an explicit delete does not validate an unused record.

The pull wire contract is defined once by `sync-extension-idb/schemas`'s `logWithRecordSchema`; both the client `LogWithRecord` and SQL adapter `SqlPullLog` derive from it. SQL key decode/validation failures retain the changelog id, model, operation and original wire key, but return `validationError: "KEYPATH_VALIDATION_FAILURE"` with **no `record` field**. The client counts this marker as validation-failed before decoding or opening a write transaction, including for delete operations. A change to a model the client doesn't sync, such as an `@@ignore` model, has the same shape with `validationError: "UNKNOWN_MODEL"`, so a client never applies it as a delete; the client skips it without counting a validation failure. Ordinary record/null logs retain their existing wire shape and semantics. Deploy marker-aware clients before servers that emit these markers; older clients cannot safely interpret the new failure variant, especially for delete operations.

`ApplyPullResult` and the worker's `pullcompleted` event expose `validationFailed`, a subset of the total `skipped` count. Callers can distinguish corrupt server data from stale rows, pending local changes and transaction failures without losing the aggregate count.

The returned `lastChangelogId` is the highest applied **or validation-failed** id. A corrupt final row, or a wholly corrupt batch, therefore advances the transport cursor and its existing persistence hook. IDs retain the server's lexicographic UUID v7 ordering. Per-record version metadata advances only on successful writes. Other skip reasons retain their existing cursor behavior. A transaction failure does not itself advance the cursor, but the maximum applied or validation-failed id can pass an earlier failed row in the same batch. This pre-existing behavior is unchanged; failed rows are not guaranteed to be retried.

### Contract skew: the storage hash handshake

Strict decoding means a client on an older contract rejects a row that carries a field or enum member it does not know. A rejected pull row is consumed: the cursor moves past it, and the client never sees it again. Reconciling a rejected push (ADR 022) has the same hole, because it decodes the server's `record` against the client contract.

The server therefore refuses to serve a client whose contract it does not recognise, before it reads or writes anything.

- **Storage hash.** `storage.storageHash` is the emitted IDB contract's identity. It covers stores, indexes, and stored record shapes: fields, value objects, and enum values. A non-indexed field or enum-value change moves the hash. No runtime hashing is needed.
- **Which side.** `SyncServer.clientStorageHash` reads `clientContract.storage.storageHash` (ADR 012). Both sides load the same emitted client `contract.json`, including any extension stores it contains. The server must not use its SQL contract's hash. The client sends `context.storageHash` with every push and pull.
- **Strict equality, on by default.** `pull` and `applyPush` return `{ ok: false, reason: "contract-mismatch", expected }` when the storage hash is missing or different. The route answers HTTP 409. An app opts out explicitly with `contractCheck: "off"`.
- **Client reaction.** The handler throws `ContractMismatchError` on 409. The worker leaves the cursor unchanged, preserves queued edits and their payloads, emits `contractmismatch`, and retries with backoff. A refused push keeps its events pending and retryable, so unsent edits survive until the app updates.

Rollout order: ship clients that send the storage hash before, or together with, a server that requires it. A server that requires it refuses every client that does not send it.

This amendment does not:

- repair clients that consumed rows before they sent a storage hash. A cursor rebootstrap would replay the whole log over a client that may hold unsent edits, and a consumed row cannot be told apart from an applied one;
- rewrite queued outbox payloads when a migration renames or retypes a field. Otherwise a payload in the old shape passes the gate after the upgrade, fails validation, and ADR 022 replaces the unsent edit with the server row. That is the job of record transforms (ADR 016), tracked separately.

### Why arktype

The framework already uses arktype for codec schemas. Runtime derivation avoids generated validators drifting from their contract and adds no second validation library. The validators are reused across a long-lived server process or browser session.

## Consequences

- Extra fields and enum values unknown to an older client are rejected. A rejected pull row is reported and consumed, so the contract check handshake keeps an older client from pulling or pushing at all. It waits, with its edits queued, until it updates.
- Public push consumers must handle `validation-failure` before executing ownership checks. SQL adapter consumers receive the two codes as non-retryable event errors.
- Native values are validated after decoding. Raw ISO strings, bigint strings and base64 strings are not valid native records.
- Record validation checks shape, not relational integrity or permission. Ownership checks and database constraints remain necessary after validation.
- Adding codecs with a new native application representation requires extending the scalar mapping. Built-in mapping coverage and push/pull integration are tested.

## Notes

- **2026-11-24:** "Numbers finite" above no longer applies to `Float`: it holds `Infinity` and `-Infinity` and refuses `NaN` ([ADR 029](ADR%20029%20-%20Float%20Holds%20Infinity%20but%20Not%20NaN.md)).

## Related

- [ADR 014](ADR%20014%20-%20Sync%20Ownership%20DAG.md): push authorization follows shape validation.
- [ADR 012](ADR%20012%20-%20Client%20Contract%20Subsetting.md): each side validates its own contract.
- `target-idb/src/core/validate-record.ts`: cached validators.
- `target-idb/src/core/decode-json-record.ts`: wire-to-native conversion.
- `sync-server/src/core/sync-server.ts`: pre-ownership push checks.
- `sync-extension-idb/src/core/apply-pull.ts`: pull validation and counters.
