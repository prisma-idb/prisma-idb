import { computeProfileHash, computeStorageHash } from "@prisma/orm-framework/contract/hashing";
import type { Contract } from "@prisma/orm-framework/contract/types";
import { UNBOUND_NAMESPACE_ID } from "@prisma/orm-framework/contract/types";
import { normalizeIdbStorage } from "@prisma-idb/target-idb/migration";
import type { IdbStorage } from "@prisma-idb/target-idb/pack";

/** Storage metadata used to build schema verification fixtures. */
type RawStoreSpec = {
  keyPath: string | readonly string[];
  autoIncrement?: boolean;
  indexes?: Record<string, { keyPath: string | readonly string[]; unique: boolean; multiEntry?: boolean }>;
};

/**
 * Build a raw IDB contract with the given object stores and an optionally
 * empty model set. Models live under `domain.namespaces.<ns>.models` and the
 * storage block carries a symmetric `namespaces` map; IDB uses the single
 * unbound namespace.
 */
export function createRawIdbContract(
  stores: Record<string, RawStoreSpec>,
  models: Record<string, unknown> = {}
): Contract<IdbStorage> {
  const ns = UNBOUND_NAMESPACE_ID;
  const storageBlock = { stores, namespaces: { [ns]: { id: ns, entries: {} } } };
  const requiredCapabilities: readonly string[] = [];
  const storageHash = computeStorageHash({ storage: storageBlock, normalizeStorage: normalizeIdbStorage });
  const profileHash = computeProfileHash({ requiredCapabilities });

  return {
    target: "idb",
    targetFamily: "idb",
    roots: {},
    domain: { namespaces: { [ns]: { models } } } as unknown as Contract<IdbStorage>["domain"],
    storage: { ...storageBlock, storageHash } as IdbStorage,
    requiredCapabilities,
    extensions: {},
    meta: {},
    profileHash,
  };
}
