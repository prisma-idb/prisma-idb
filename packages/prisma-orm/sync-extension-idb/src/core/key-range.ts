/**
 * Check for range bounds and flags so injected ranges work without a global
 * `IDBKeyRange`. Skip arrays, buffer views and instances of the current
 * realm's `Date` and `ArrayBuffer` constructors.
 */
export function isKeyRange(value: unknown): value is IDBKeyRange {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Date) &&
    !(value instanceof ArrayBuffer) &&
    !ArrayBuffer.isView(value) &&
    "lower" in value &&
    "upper" in value &&
    "lowerOpen" in value &&
    "upperOpen" in value
  );
}
