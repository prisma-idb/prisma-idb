import { describe, expect, expectTypeOf, it } from "vitest";
import type { SyncFieldName, SyncModelName, SyncRootModelName } from "../src/core/contract-names";
import type { SyncServerContract } from "../src/core/ownership-dag";
import { createSyncServer } from "../src/core/sync-server";
import type { SyncServer } from "../src/core/sync-server";
import { kanbanClientContract, kanbanContract } from "./helpers";

// These tests are checked by `tsc` through `pnpm check`. Vitest does not
// type-check, so each bad call carries a `@ts-expect-error` directive that
// fails the check if the call starts to compile.

type Domain = SyncServerContract["domain"];
type Namespace = Domain["namespaces"][string];
type Model = Namespace["models"][string];
type Field = Model["fields"][string];
type TypedModel<F extends string> = Omit<Model, "fields"> & { readonly fields: { readonly [K in F]: Field } };

type ServerContract = Omit<SyncServerContract, "domain"> & {
  readonly domain: Omit<Domain, "namespaces"> & {
    readonly namespaces: {
      readonly public: Omit<Namespace, "models"> & {
        readonly models: {
          readonly User: TypedModel<"id" | "name">;
          readonly Board: TypedModel<"id" | "ownerId">;
          readonly AuditLog: TypedModel<"id" | "action">;
        };
      };
    };
  };
};

type ClientContract = Omit<SyncServerContract, "domain"> & {
  readonly domain: Omit<Domain, "namespaces"> & {
    readonly namespaces: {
      readonly __unbound__: Omit<Namespace, "models"> & {
        readonly models: {
          readonly User: TypedModel<"id" | "name">;
          readonly Board: TypedModel<"id" | "ownerId">;
        };
      };
    };
  };
};

type ClientOf<S> = S extends SyncServer<infer C> ? C : never;

declare const server: ServerContract;
declare const client: ClientContract;
declare const plain: SyncServerContract;

// Never called: the calls exist only for the type checker.
function typeOnlyCalls(): void {
  createSyncServer({ contract: server, clientContract: client, rootModel: "User" });

  // @ts-expect-error "Usr" is not a model in either contract.
  createSyncServer({ contract: server, clientContract: client, rootModel: "Usr" });

  // @ts-expect-error AuditLog exists only in the server contract.
  createSyncServer({ contract: server, clientContract: client, rootModel: "AuditLog" });

  // Untyped contracts accept any name; buildOwnershipDag checks it at startup.
  createSyncServer({ contract: plain, clientContract: plain, rootModel: "Anything" });

  // With only the server contract typed, its model names apply.
  createSyncServer({ contract: server, clientContract: plain, rootModel: "AuditLog" });
  // @ts-expect-error "Usr" is not a model in the typed server contract.
  createSyncServer({ contract: server, clientContract: plain, rootModel: "Usr" });
}

describe("typed createSyncServer options", () => {
  it("derives model and field names from contract types", () => {
    expectTypeOf<SyncModelName<ServerContract>>().toEqualTypeOf<"User" | "Board" | "AuditLog">();
    expectTypeOf<SyncModelName<SyncServerContract>>().toEqualTypeOf<string>();
    expectTypeOf<SyncRootModelName<ServerContract, ClientContract>>().toEqualTypeOf<"User" | "Board">();
    expectTypeOf<SyncRootModelName<SyncServerContract, SyncServerContract>>().toEqualTypeOf<string>();
    expectTypeOf<SyncFieldName<ServerContract, "Board">>().toEqualTypeOf<"id" | "ownerId">();
    expectTypeOf<SyncFieldName<SyncServerContract, "Board">>().toEqualTypeOf<string>();
  });

  it("carries the client contract type on the returned SyncServer", () => {
    type Typed = ReturnType<typeof createSyncServer<ServerContract, ClientContract>>;
    expectTypeOf<ClientOf<Typed>>().toEqualTypeOf<ClientContract>();
    expectTypeOf<ClientOf<SyncServer>>().toEqualTypeOf<SyncServerContract>();
  });

  it("builds a server from typed contracts with no runtime change", () => {
    expect(typeOnlyCalls).toBeTypeOf("function");
    const syncServer = createSyncServer({
      contract: kanbanContract() as ServerContract,
      clientContract: kanbanClientContract() as ClientContract,
      rootModel: "User",
    });
    expect(syncServer.rootModel).toBe("User");
    expect(Object.getOwnPropertySymbols(syncServer)).toEqual([]);

    // A copy has no declared SyncServer type to read the type argument from,
    // so this needs the structural client contract property.
    const copy = { ...syncServer };
    expect(copy.rootModel).toBe("User");
    expectTypeOf<ClientOf<typeof copy>>().toEqualTypeOf<ClientContract>();
  });
});
