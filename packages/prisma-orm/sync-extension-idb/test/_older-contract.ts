/**
 * Mirrors client-idb/test/_older-contract.ts.
 *
 * Test helper: `defineContract` as older versions emitted it, with `Decimal` fields in keys, unique indexes and
 * relations. Emit now refuses those, but existing databases can still run on such a contract.
 *
 * Builds the contract with those fields as `String`, then sets their codec to Decimal.
 */
import { defineContract } from "@prisma-idb/family-idb/contract-ts";

type Fields = Record<string, { type: { codecId: string } }>;
type EmittedContract = {
  domain: { namespaces: Record<string, { models: Record<string, { fields: Fields }> }> };
  storage: { stores: Record<string, { record: { fields: Fields } }> };
};
type ModelInput = { store: string; fields: Record<string, unknown> };

export const defineOlderContract = ((input: { models: Record<string, ModelInput> }) => {
  const decimals: Array<{ model: string; store: string; field: string }> = [];
  const models = Object.fromEntries(
    Object.entries(input.models).map(([model, node]) => {
      const fields = Object.entries(node.fields).map(([field, type]) => {
        if (type !== "Decimal" && type !== "Decimal?") return [field, type];
        decimals.push({ model, store: node.store, field });
        return [field, type.replace("Decimal", "String")];
      });
      return [model, { ...node, fields: Object.fromEntries(fields) }];
    })
  );
  const contract = structuredClone(defineContract({ ...input, models } as never)) as unknown as EmittedContract;
  const [namespace] = Object.values(contract.domain.namespaces);
  for (const { model, store, field } of decimals) {
    namespace!.models[model]!.fields[field]!.type.codecId = "idb/decimal@1";
    contract.storage.stores[store]!.record.fields[field]!.type.codecId = "idb/decimal@1";
  }
  return contract;
}) as unknown as typeof defineContract;
