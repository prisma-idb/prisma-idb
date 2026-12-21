import type { Contract } from "@prisma/orm-framework/contract/types";
import { ownsForeignKey } from "./owning-relation";
import { domainModelsAtDefaultNamespace } from "@prisma/orm-framework/contract/types";
import { isIgnoredModel } from "@prisma-idb/target-idb/runtime";

/**
 * The ownership graph reads every family's contract relations. For a SQL
 * one-to-one, the declared foreign key identifies the owning side.
 */
export type SyncServerContract = Contract;

/**
 * Each edge follows one relation that owns its foreign key. The sync server
 * builds the graph once during startup.
 */
export interface OwnershipDag {
  readonly rootModel: string;
  readonly edges: ReadonlyMap<string, ReadonlySet<string>>;
  /** Models from the browser contract that participate in sync. */
  readonly clientModels: ReadonlySet<string>;
}

/**
 * Builds the ownership DAG from the full server-side contract, walking
 * `model.relations` for every domain model. Throws if the graph has a
 * cycle, if any *client* model (a model that survives ADR 012's
 * projection) has no chain of owning relations back to `rootModel`, or if a
 * client model's only chain runs through an ignored model's rows.
 *
 * Server-only models (present in `contract` but not `clientContract`) are
 * exempt from the reachability requirement — they can never appear in an
 * outbox event or a pull scope check, so there's nothing to authorize. They
 * still count as graph nodes, since a client model's authorization chain
 * may legitimately pass through one (see ADR 014's "why the full graph").
 *
 * The browser contract excludes `@@ignore` models from sync. The server
 * contract supplies the edges, including any owning relations it retains
 * with an `@ignore` marker in the source schema.
 */
export function buildOwnershipDag(
  contract: SyncServerContract,
  clientContract: SyncServerContract,
  rootModel: string
): OwnershipDag {
  const models = domainModelsAtDefaultNamespace(contract.domain);
  const clientModels = new Set(
    Object.keys(domainModelsAtDefaultNamespace(clientContract.domain)).filter(
      (modelName) => !isIgnoredModel(clientContract, modelName)
    )
  );

  if (!(rootModel in models)) {
    throw new Error(`Root model "${rootModel}" is not present in the contract's domain models.`);
  }
  if (isIgnoredModel(clientContract, rootModel)) {
    throw new Error(`Root model "${rootModel}" is marked @@ignore, so it never syncs and can't own synced rows.`);
  }
  if (!clientModels.has(rootModel)) {
    throw new Error(`Root model "${rootModel}" is not present in the client contract's domain models.`);
  }

  const edges = new Map<string, Set<string>>();
  for (const modelName of Object.keys(models)) {
    edges.set(modelName, new Set());
  }
  for (const [modelName, model] of Object.entries(models)) {
    for (const relation of Object.values(model.relations)) {
      if (models[relation.to.model] && ownsForeignKey(contract, modelName, relation)) {
        edges.get(modelName)?.add(relation.to.model);
      }
    }
  }

  validateAcyclic(edges);
  const reverseEdges = reverseEdgeMap(edges);
  validateClientReachability(reverseEdges, clientModels, rootModel);
  validateNavigableOwnership(reverseEdges, clientModels, rootModel, clientContract);

  return { rootModel, edges, clientModels };
}

/** Maps each model to the models that own a foreign key to it. */
function reverseEdgeMap(edges: ReadonlyMap<string, ReadonlySet<string>>): Map<string, Set<string>> {
  const reverseEdges = new Map<string, Set<string>>();
  for (const modelName of edges.keys()) {
    reverseEdges.set(modelName, new Set());
  }
  for (const [modelName, targets] of edges) {
    for (const target of targets) {
      reverseEdges.get(target)?.add(modelName);
    }
  }
  return reverseEdges;
}

/** Rejects relation cycles before ownership paths are used to authorize requests. */
function validateAcyclic(edges: ReadonlyMap<string, ReadonlySet<string>>): void {
  const state = new Map<string, "visiting" | "done">();

  /** Visits each ownership node once and detects back edges on the active path. */
  function visit(node: string): void {
    if (state.get(node) === "done") return;
    if (state.get(node) === "visiting") {
      throw new Error(`Cycle detected in the ownership graph involving model "${node}".`);
    }
    state.set(node, "visiting");
    for (const neighbor of edges.get(node) ?? []) {
      visit(neighbor);
    }
    state.set(node, "done");
  }

  for (const node of edges.keys()) {
    visit(node);
  }
}

/** Ensures every client model can reach the authenticated root through owning relations. */
function validateClientReachability(
  reverseEdges: ReadonlyMap<string, ReadonlySet<string>>,
  clientModels: ReadonlySet<string>,
  rootModel: string
): void {
  const visited = new Set<string>([rootModel]);
  const stack = [rootModel];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) continue;
    for (const neighbor of reverseEdges.get(current) ?? []) {
      if (!visited.has(neighbor)) {
        visited.add(neighbor);
        stack.push(neighbor);
      }
    }
  }

  for (const modelName of clientModels) {
    if (!visited.has(modelName)) {
      throw new Error(
        `Model "${modelName}" has no path of owning relations back to root model "${rootModel}". ` +
          `Add a relation chain to "${rootModel}", or exclude the model from the client contract if it shouldn't sync.`
      );
    }
  }
}

/**
 * Ensures every client model can reach the root without walking an ignored
 * model's rows. The browser writes ignored rows and never pushes them, so the
 * server normally has no parent row to authorize the push against. Server-only
 * models stay traversable: the app writes their rows on the server (ADR 014). Runs after
 * {@link validateClientReachability}, so truly unreachable models keep the
 * plain "no path" error.
 *
 * The ignored flag is read from the browser contract: a SQL server contract
 * keeps `@@ignore` models without marking them.
 */
function validateNavigableOwnership(
  reverseEdges: ReadonlyMap<string, ReadonlySet<string>>,
  clientModels: ReadonlySet<string>,
  rootModel: string,
  clientContract: SyncServerContract
): void {
  const visited = new Set<string>([rootModel]);
  const stack = [rootModel];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) continue;
    if (isIgnoredModel(clientContract, current)) continue;
    for (const neighbor of reverseEdges.get(current) ?? []) {
      if (!visited.has(neighbor)) {
        visited.add(neighbor);
        stack.push(neighbor);
      }
    }
  }

  for (const modelName of clientModels) {
    if (!visited.has(modelName)) {
      throw new Error(
        `Model "${modelName}" can only reach root model "${rootModel}" through an ignored model's rows. Those rows never sync, so the browser can't push the parent rows that authorize "${modelName}". ` +
          `Give "${modelName}" an ownership path that avoids ignored models, or exclude "${modelName}" from the client contract.`
      );
    }
  }
}
