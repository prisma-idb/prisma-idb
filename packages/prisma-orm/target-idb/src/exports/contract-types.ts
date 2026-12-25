/**
 * The framework types an emitted `contract.d.ts` refers to. An app depends on this package directly,
 * so the generated file resolves without `@prisma/orm-framework` in the app's own `package.json`.
 */
export type * from "@prisma/orm-framework/contract/types";
export type { RelationKeys } from "@prisma/orm-framework/components/runtime";
