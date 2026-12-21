export { compareListElement, compareListValues } from "../core/list-values";
import type { RuntimeTargetDescriptor, RuntimeTargetInstance } from "@prisma/orm-framework/components/execution";
import { idbTargetDescriptorMeta } from "../core/descriptor-meta";
export { compareDecimalValues, decimalIdentityToken, isDecimalString } from "../core/decimal-compare";
export { codecValueFromJson, codecValueToJson, idbCodecLookup } from "../core/codecs";
export { absentAsNull } from "../core/absent-as-null";
export { isIgnoredModel, isIgnoredRelation } from "../core/ignored";
export type { AbsentAsNull } from "../core/absent-as-null";
export { decodeJsonRecord, encodeJsonFieldValue, encodeJsonRecord } from "../core/decode-json-record";
export { snapshotJsonFields } from "../core/snapshot-json-fields";
export { assertRecordValidator, validateRecord, validateKeyFields, validateKeyPath } from "../core/validate-record";
export type { ValidationResult, ValidationCodecLookup, RecordValidationOptions } from "../core/validate-record";
export {
  compareFieldValues,
  fieldValueToken,
  fieldValuesEqual,
  isValidIdbKey,
  keyEquals,
  keyToken,
} from "../core/key-compare";

// ── Browser-safe DDL apply helpers ────────────────────────────────────────────
// These are re-exported here (in addition to the CLI-only `./migration` subpath)
// so browser-side code (e.g. auto-migrate.ts) can import them without pulling
// `MigrationCLI` → `node:fs` into the client bundle.
export { applyOneDdlOp, openAndUpgrade, readMarker, writeMarker, writeMarkers } from "../core/apply-ddl-op";
export type { IdbMarkerRecord, MarkerWriteInput } from "../core/apply-ddl-op";
export { IDB_MARKER_STORE, isIdbDdlOp } from "../core/migration-factories";
export { transformRecord } from "../core/transform-records";
export type { RecordTransformMode } from "../core/transform-records";
export type {
  IdbDdlOp,
  TransformRecordsOp,
  IdbJsonLiteral,
  IdbValueTransform,
  CreateObjectStoreOp,
  DropObjectStoreOp,
  CreateIndexOp,
  DropIndexOp,
} from "../core/migration-factories";

/** The framework runtime identity of the IndexedDB target. */
export type IdbRuntimeTargetInstance = RuntimeTargetInstance<"idb", "idb">;

const idbRuntimeTargetDescriptor: RuntimeTargetDescriptor<"idb", "idb", IdbRuntimeTargetInstance> = {
  ...idbTargetDescriptorMeta,
  create(): IdbRuntimeTargetInstance {
    return {
      familyId: "idb",
      targetId: "idb",
    };
  },
};

export default idbRuntimeTargetDescriptor;
