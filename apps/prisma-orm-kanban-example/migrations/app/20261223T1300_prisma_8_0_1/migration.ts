#!/usr/bin/env -S npx tsx
import { Migration, MigrationCLI } from "@prisma-idb/target-idb/migration";

export default class M extends Migration {
  override describe() {
    return {
      from: "7498e3634f22784f51916bb783fe23a341bd9031bce60cb8201fc37b97e39624",
      to: "242248b8cc2a56769e8df1145c9c758404cb6c6edcc1e2e24c35bf8ce96fdbd9",
    };
  }

  override get operations() {
    return [
      // No record or schema operations are needed for this migration.
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
