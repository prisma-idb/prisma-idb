import { describe, expect, it } from "vitest";
import { versionMetaKey } from "../src/core/version-meta";

describe("versionMetaKey", () => {
  const bytes = new Uint8Array([1, 2, 255]);

  it.each([
    ["Uint8Array", bytes],
    ["Buffer", Buffer.from(bytes)],
    ["ArrayBuffer", bytes.buffer],
    ["DataView over part of a buffer", new DataView(new Uint8Array([0, 1, 2, 255, 0]).buffer, 1, 3)],
  ])("gives a %s key the id a pull builds from its base64 text", (_name, key) => {
    expect(versionMetaKey("Asset", key)).toBe(versionMetaKey("Asset", "AQL/"));
    expect(versionMetaKey("Asset", ["t1", key])).toBe(versionMetaKey("Asset", ["t1", "AQL/"]));
  });
});
