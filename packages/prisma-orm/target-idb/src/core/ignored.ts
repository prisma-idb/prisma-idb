import type { ContractWithDomain } from "@prisma/orm-framework/contract/types";
import { domainModelsAtDefaultNamespace } from "@prisma/orm-framework/contract/types";
import type { IdbModelStorage } from "./idb-contract-types";

/** The IDB storage metadata of one model, if the model exists. */
function modelStorage(contract: ContractWithDomain, modelName: string): IdbModelStorage | undefined {
  return domainModelsAtDefaultNamespace(contract.domain)[modelName]?.storage as IdbModelStorage | undefined;
}

/**
 * Reads the model's client visibility flag. A hidden model keeps its store
 * and referential actions, and its rows stay local.
 */
export function isIgnoredModel(contract: ContractWithDomain, modelName: string): boolean {
  return modelStorage(contract, modelName)?.ignored === true;
}

/**
 * Reads the relation's client visibility flag. A hidden relation still enforces
 * its foreign key and referential actions.
 */
export function isIgnoredRelation(contract: ContractWithDomain, modelName: string, relationName: string): boolean {
  return modelStorage(contract, modelName)?.ignoredRelations?.includes(relationName) === true;
}
