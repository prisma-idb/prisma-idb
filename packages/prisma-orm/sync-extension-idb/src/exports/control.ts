import { transformOutbox } from "../core/transform-outbox";
import type { IdbExtensionSpace } from "@prisma-idb/family-idb/control";
import { contractSpaceFromJson } from "@prisma/orm-toolchain/migration-tools/spaces";
import contractJson from "../contract.json" with { type: "json" };
import baselineMeta from "../../migrations/20261024T1019_baseline/migration.json" with { type: "json" };
import baselineOps from "../../migrations/20261024T1019_baseline/ops.json" with { type: "json" };
import prisma801Meta from "../../migrations/20261223T1252_prisma_8_0_1/migration.json" with { type: "json" };
import prisma801Ops from "../../migrations/20261223T1252_prisma_8_0_1/ops.json" with { type: "json" };
import groupIdMeta from "../../migrations/20261229T1959_outbox_group_id/migration.json" with { type: "json" };
import groupIdOps from "../../migrations/20261229T1959_outbox_group_id/ops.json" with { type: "json" };
import baseVersionMeta from "../../migrations/20261230T0638_outbox_base_version/migration.json" with { type: "json" };
import baseVersionOps from "../../migrations/20261230T0638_outbox_base_version/ops.json" with { type: "json" };
import headRef from "../../migrations/refs/head.json" with { type: "json" };

export const SYNC_SPACE_ID = "idb-sync" as const;

const syncContractSpace = contractSpaceFromJson({
  spaceId: SYNC_SPACE_ID,
  contractJson,
  migrations: [
    { dirName: "20261024T1019_baseline", metadata: baselineMeta, ops: baselineOps },
    { dirName: "20261223T1252_prisma_8_0_1", metadata: prisma801Meta, ops: prisma801Ops },
    { dirName: "20261229T1959_outbox_group_id", metadata: groupIdMeta, ops: groupIdOps },
    { dirName: "20261230T0638_outbox_base_version", metadata: baseVersionMeta, ops: baseVersionOps },
  ],
  headRef,
});

export const idbSyncExtension = {
  spaceId: SYNC_SPACE_ID,
  contractSpace: syncContractSpace,
  onTransformRecords: transformOutbox,
} satisfies IdbExtensionSpace;
