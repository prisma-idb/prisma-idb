import {
  admittedForms,
  castTypedValue,
  describeRefusal,
  readWrittenValue,
  type RefusalDescription,
  type WrittenScalar,
} from "@prisma/orm-framework/components/authoring";
import type { JsonValue } from "@prisma/orm-framework/contract/types";
import { notOk, ok, type Result } from "@prisma/orm-framework/utils/result";
import { idbCodecLookup } from "@prisma-idb/target-idb/runtime";
import { idbDataTypeSupport } from "./psl-binder";

/**
 * Reads a literal from the schema as a value of `codecId`, in the JSON form the contract stores.
 *
 * The codec's data type decides which tags it takes and refuses text that names no value.
 */
export function readWrittenValueForCodec(
  written: WrittenScalar,
  codecId: string,
  subject: string
): Result<JsonValue, RefusalDescription> {
  const codec = idbCodecLookup.get(codecId);
  if (codec === undefined) throw new Error(`${subject}: no codec is registered for "${codecId}".`);
  const { dataType } = codec;
  const guidance = { forms: admittedForms(idbDataTypeSupport, [dataType.id]), rewrite: undefined };
  const refused = ({ code, message }: RefusalDescription) => notOk({ code, message: `${subject}: ${message}` });

  const read = readWrittenValue(idbDataTypeSupport, written);
  if (!read.ok) return refused(describeRefusal(read.failure, idbDataTypeSupport, guidance));
  const cast = castTypedValue(idbDataTypeSupport, dataType.id, {}, read.value);
  if (!cast.ok) return refused(describeRefusal(cast.failure, idbDataTypeSupport, guidance));
  try {
    const value = dataType.valueFrom(cast.value.value, {});
    codec.fromDataTypeValue(value);
    return ok(dataType.toContract(value));
  } catch (error) {
    return refused({ code: "PSL_VALUE_REFUSED", message: error instanceof Error ? error.message : String(error) });
  }
}
