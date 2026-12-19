import { describe, expectTypeOf, it } from "vitest";
import type { SyncServer, SyncServerContract } from "@prisma-idb/sync-server";
import { createSqlSync, createSqlSyncAdapter } from "../src/exports/index";
import type { ModelWritePolicies, ModelWritePolicy } from "../src/exports/index";
import type { Contract } from "./fixtures/schema.generated.d";

// These tests are checked by `tsc` through `pnpm check`. Vitest does not
// type-check, so each bad call carries a `@ts-expect-error` directive that
// fails the check if the call starts to compile.

type ServerContract = Contract;
type ServerDomain = ServerContract["domain"];
type ServerNamespace = ServerDomain["namespaces"]["public"];

type ServerBoard = ServerNamespace["models"]["Board"];

/**
 * A minimal client projection for these tests: the fixture contract without
 * Changelog and PrivateNote, and with Board's server-only `ownerId` field removed.
 */
type ClientContract = Omit<ServerContract, "domain"> & {
  readonly domain: Omit<ServerDomain, "namespaces"> & {
    readonly namespaces: {
      readonly public: Omit<ServerNamespace, "models"> & {
        readonly models: Omit<ServerNamespace["models"], "Changelog" | "PrivateNote" | "Board"> & {
          readonly Board: Omit<ServerBoard, "fields"> & { readonly fields: Omit<ServerBoard["fields"], "ownerId"> };
        };
      };
    };
  };
};

declare const server: ServerContract;
declare const client: ClientContract;
declare const plain: SyncServerContract;
declare const typedSyncServer: SyncServer<ClientContract>;
declare const db: object;

const policy = { operations: ["update"], writableFields: ["name"] } as const;
// Valid for PrivateNote in the server contract, so only the contract that names the models decides the outcome.
const privateNotePolicy = { operations: ["update"], writableFields: ["title"] } as const;

// Never called: createSqlSync needs a database, and these calls exist only for the type checker.
function typeOnlyCalls(): void {
  const base = { contract: server, clientContract: client, db, scopeKey: "u1" } as const;

  createSqlSync({
    ...base,
    rootModel: "User",
    writePolicies: { User: policy, Board: { ...policy, writableFields: [] }, Todo: undefined },
  });

  // @ts-expect-error "Usr" is not a model in either contract.
  createSqlSync({ ...base, rootModel: "Usr" });

  // @ts-expect-error PrivateNote exists only in the server contract.
  createSqlSync({ ...base, rootModel: "PrivateNote" });

  // @ts-expect-error "Boards" is not a client model.
  createSqlSync({ ...base, rootModel: "User", writePolicies: { Boards: policy } });

  // @ts-expect-error "titel" is not a field of Board.
  createSqlSync({ ...base, rootModel: "User", writePolicies: { Board: { ...policy, writableFields: ["titel"] } } });

  // @ts-expect-error ownerId is a Board field only in the server contract.
  createSqlSync({ ...base, rootModel: "User", writePolicies: { Board: { ...policy, writableFields: ["ownerId"] } } });

  // @ts-expect-error Changelog exists only in the server contract, and clients never write it.
  createSqlSync({ ...base, rootModel: "User", writePolicies: { Changelog: { operations: [], writableFields: [] } } });

  // A separately declared map is checked where `satisfies` names the client contract.
  const declared = {
    User: { operations: ["update"], writableFields: ["name"] },
  } satisfies ModelWritePolicies<ClientContract>;
  createSqlSync({ ...base, rootModel: "User", writePolicies: declared });
  const withServerOnly = {
    User: { operations: ["update"], writableFields: ["name"] },
    // @ts-expect-error PrivateNote exists only in the server contract.
    PrivateNote: { operations: ["update"], writableFields: ["title"] },
  } satisfies ModelWritePolicies<ClientContract>;
  void withServerOnly;

  // A policy annotated with the untyped ModelWritePolicy has string fields, which a typed contract rejects.
  const widened: ModelWritePolicy = { operations: ["update"], writableFields: ["name"] };
  // @ts-expect-error string fields are not the User model's field names.
  createSqlSync({ ...base, rootModel: "User", writePolicies: { User: widened } });

  // Untyped contracts accept any name; the adapter checks policy models and fields at startup.
  createSqlSync({
    contract: plain,
    clientContract: plain,
    db,
    scopeKey: "u1",
    rootModel: "Anything",
    writePolicies: { Anything: { operations: ["create"], writableFields: ["anyField"] } },
  });

  // With a typed sync server, policy names come from its client contract.
  createSqlSyncAdapter({
    contract: server,
    syncServer: typedSyncServer,
    writePolicies: { User: policy, Board: undefined },
  });
  // @ts-expect-error "Boards" is not a model in the sync server's client contract.
  createSqlSyncAdapter({ contract: server, syncServer: typedSyncServer, writePolicies: { Boards: policy } });
  createSqlSyncAdapter({
    contract: server,
    syncServer: typedSyncServer,
    // @ts-expect-error "titel" is not a field of Board.
    writePolicies: { Board: { ...policy, writableFields: ["titel"] } },
  });
  createSqlSyncAdapter({
    contract: server,
    syncServer: typedSyncServer,
    // @ts-expect-error PrivateNote is not in the sync server's client contract.
    writePolicies: { PrivateNote: privateNotePolicy },
  });
  createSqlSyncAdapter({
    contract: server,
    syncServer: typedSyncServer,
    // @ts-expect-error ownerId is not a Board field in the sync server's client contract.
    writePolicies: { Board: { ...policy, writableFields: ["ownerId"] } },
  });

  // Without a sync server, policy names come from the server contract.
  createSqlSyncAdapter({ contract: server, writePolicies: { PrivateNote: privateNotePolicy } });
  createSqlSyncAdapter({ contract: server, writePolicies: { Board: { ...policy, writableFields: ["ownerId"] } } });
  // @ts-expect-error "Boards" is not a model in the server contract.
  createSqlSyncAdapter({ contract: server, writePolicies: { Boards: policy } });
  createSqlSyncAdapter({
    contract: server,
    // @ts-expect-error "titel" is not a field of Board in the server contract.
    writePolicies: { Board: { ...policy, writableFields: ["titel"] } },
  });

  createSqlSyncAdapter({ contract: plain, writePolicies: { Anything: { operations: [], writableFields: ["x"] } } });
}

// Reference the helper without calling it, so its calls are type-checked but never run.
void typeOnlyCalls;

describe("typed sync-server-sql options", () => {
  it("derives policy keys and fields from the client contract type", () => {
    expectTypeOf<keyof ModelWritePolicies<ClientContract>>().toEqualTypeOf<
      Exclude<keyof ServerNamespace["models"], "Changelog" | "PrivateNote">
    >();
    expectTypeOf<NonNullable<ModelWritePolicies<ClientContract>["Board"]>>().toEqualTypeOf<ModelWritePolicy<"id">>();
    expectTypeOf<ModelWritePolicies>().toEqualTypeOf<Readonly<Record<string, ModelWritePolicy | undefined>>>();
  });
});
