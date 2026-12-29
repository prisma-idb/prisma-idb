#!/usr/bin/env -S npx tsx
import { Migration, MigrationCLI } from "@prisma-idb/target-idb/migration";

export default class M extends Migration {
  override describe() {
    return {
      from: "7bb69c20bcdf55be1b3c51cfef7b87c22403956943fd5e4f7dfd7950a4f930d4",
      to: "1e046c52040ea99e4893428d7100e997a3287b17d57895f25c6b47d925b131b4",
    };
  }

  override get operations() {
    return [
      // No record or schema operations are needed for this migration.
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
