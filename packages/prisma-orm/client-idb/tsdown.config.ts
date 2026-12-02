import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["src/exports/orm.ts", "src/exports/client.ts", "src/exports/client-auto.ts", "src/exports/internal.ts"],
  format: ["esm"],
  dts: {
    enabled: true,
    sourcemap: true,
  },
  sourcemap: true,
  deps: {
    neverBundle: true,
    // The auto-migrating client plans its path with the toolchain's migration graph. These two
    // modules are browser-safe, but the toolchain package is a build-time tool with heavy
    // dependencies, so bundle the modules instead of making the package a runtime dependency.
    alwaysBundle: [/^@prisma\/orm-toolchain\/migration-tools\/(migration-graph|constants)$/],
  },
  tsconfig: "tsconfig.prod.json",
});
