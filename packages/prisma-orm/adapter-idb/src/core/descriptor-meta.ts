import type { AdapterDescriptor } from "@prisma/orm-framework/components/components";

export const idbAdapterDescriptorMeta = {
  kind: "adapter",
  familyId: "idb",
  targetId: "idb",
  id: "idb",
  version: "0.0.1",
} satisfies AdapterDescriptor<"idb", "idb">;
