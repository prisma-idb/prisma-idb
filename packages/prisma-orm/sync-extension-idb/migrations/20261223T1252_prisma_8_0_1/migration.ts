#!/usr/bin/env -S npx tsx
import { Migration, MigrationCLI } from "@prisma-idb/target-idb/migration";

export default class M extends Migration {
  override describe() {
    return {
      from: "609932199fd5710d371fa966650a1806c1f587c912ff9d8c40f7b2efd84eed70",
      to: "7bb69c20bcdf55be1b3c51cfef7b87c22403956943fd5e4f7dfd7950a4f930d4",
    };
  }

  override get operations() {
    return [
      // No record or schema operations are needed for this migration.
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
