#!/usr/bin/env -S npx tsx
import { Migration, MigrationCLI } from "@prisma-idb/target-idb/migration";

export default class M extends Migration {
  override describe() {
    return {
      from: "1e046c52040ea99e4893428d7100e997a3287b17d57895f25c6b47d925b131b4",
      to: "dc7c7869b56f8c4b38536b24a8893860623f13776f912a14ad56e90620752b59",
    };
  }

  override get operations() {
    return [
      // No record or schema operations are needed for this migration.
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
