import { ContractValidationError } from "@prisma/orm-framework/contract/contract-validation-error";
import type { ContractField } from "@prisma/orm-framework/contract/types";
import { UNBOUND_DOMAIN_NAMESPACE_ID } from "@prisma/orm-framework/contract/types";
import { describe, expect, it } from "vitest";
import { buildRecordShape } from "../src/core/record-shape";
import { validateContract } from "../src/core/validate";
import { createRawIdbContract } from "./_raw-contract";

describe("validateContract", () => {
  it.each(["Model", "Value object"])("rejects a union field in a %s", (owner) => {
    const contract = createRawIdbContract(
      { items: { keyPath: "id" } },
      {
        Item: {
          fields: { id: { nullable: false, type: { kind: "scalar", codecId: "idb/string@1" } } },
          relations: {},
          storage: { storeName: "items" },
        },
      }
    );
    const valueObjects = { Item: { fields: {} as Record<string, ContractField> } };
    const schema = {
      ...contract,
      storage: {
        ...contract.storage,
        namespaces: {
          [UNBOUND_DOMAIN_NAMESPACE_ID]: { id: UNBOUND_DOMAIN_NAMESPACE_ID, entries: { valueObject: valueObjects } },
        },
      },
    };
    const fields =
      owner === "Model"
        ? contract.domain.namespaces[UNBOUND_DOMAIN_NAMESPACE_ID]!.models["Item"]!.fields
        : valueObjects.Item.fields;
    fields["choice"] = {
      nullable: false,
      type: { kind: "union", members: [{ kind: "scalar", codecId: "idb/string@1" }] },
    };
    expect(() => validateContract(schema)).toThrow(ContractValidationError);
    expect(() => validateContract(schema)).toThrow(
      `${owner} "Item" field "choice" uses a union type, which prisma-idb does not support`
    );
  });
  it("rejects union fields when building stored record metadata", () => {
    expect(() =>
      buildRecordShape(
        "Item",
        {
          choice: {
            nullable: false,
            type: { kind: "union", members: [{ kind: "scalar", codecId: "idb/string@1" }] },
          },
        },
        {}
      )
    ).toThrow('Model "Item" field "choice" uses a union type, which prisma-idb does not support');
  });
});

it.each([{ keyPath: "" }, { keyPath: [] }, { keyPath: ["id", "id"] }, { keyPath: ["id", ""] }])(
  "rejects malformed raw store keys with the shared key-path rule: $keyPath",
  ({ keyPath }) => {
    expect(() => validateContract(createRawIdbContract({ items: { keyPath } }))).toThrow(
      /Store "items" is missing a required keyPath/
    );
  }
);

it("accepts a raw contract with a well-formed store key", () => {
  const contract = createRawIdbContract({ items: { keyPath: "id" } });
  expect(validateContract(contract)).toBe(contract);
});

describe("a store without a key path", () => {
  const note = { nullable: false, type: { kind: "scalar", codecId: "idb/string@1" } };
  const keyless = (store: { autoIncrement?: boolean }, storage: Record<string, unknown>) =>
    createRawIdbContract(
      { trail: store },
      { Trail: { fields: { note }, relations: {}, storage: { storeName: "trail", ...storage } } }
    );

  it("is accepted for an ignored model when the store generates its keys", () => {
    const contract = keyless({ autoIncrement: true }, { ignored: true });
    expect(validateContract(contract)).toBe(contract);
  });

  it("is refused when the store doesn't generate its keys", () => {
    expect(() => validateContract(keyless({}, { ignored: true }))).toThrow(
      'Store "trail" is missing a required keyPath (a non-empty field name, or a non-empty array of distinct field names for a compound key). Only a store with autoIncrement: true may omit it.'
    );
  });

  it("is refused for a model that isn't ignored", () => {
    expect(() => validateContract(keyless({ autoIncrement: true }, {}))).toThrow(
      'Model "Trail" has no storage.keyPath. Only an ignored model may omit it.'
    );
  });

  it("is refused when no model uses the store", () => {
    const contract = createRawIdbContract({ trail: { autoIncrement: true } });
    expect(() => validateContract(contract)).toThrow(
      'Store "trail" has no keyPath, but no model uses it. Only an ignored model\'s store may omit it.'
    );
  });

  it("is refused when the model and its store disagree on having a key path", () => {
    expect(() => validateContract(keyless({ autoIncrement: true }, { ignored: true, keyPath: "note" }))).toThrow(
      'Model "Trail" and its store "trail" disagree on whether the store has a keyPath.'
    );
  });
});
