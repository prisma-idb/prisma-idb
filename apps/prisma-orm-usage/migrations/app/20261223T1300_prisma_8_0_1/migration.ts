#!/usr/bin/env -S npx tsx
import { Migration, MigrationCLI } from "@prisma-idb/target-idb/migration";

export default class M extends Migration {
  override describe() {
    return {
      from: "8e2267b235c95e5e2f0ea8ae67fabfac6f84a393224b811a2de007e303fecc83",
      to: "b575ccea79bba2b1b0b3bacf4d9898339eda6ad52b871dce005e3c303bb51b68",
    };
  }

  override get operations() {
    return [
      // No record or schema operations are needed for this migration.
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
