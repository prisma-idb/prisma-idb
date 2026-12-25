---
"@prisma-idb/target-idb": minor
"@prisma-idb/driver-idb": minor
"@prisma-idb/adapter-idb": minor
"@prisma-idb/runtime-idb": minor
"@prisma-idb/client-idb": minor
"@prisma-idb/family-idb": minor
"@prisma-idb/sync-extension-idb": minor
"@prisma-idb/sync-server": minor
"@prisma-idb/sync-server-sql": minor
---

Support Prisma ORM 8.0.1. The packages accept `^8.0.1` instead of one exact release candidate.

- **Contract hashes change once.** After you upgrade, run `prisma-idb contract emit`, then `prisma-idb migration plan --name prisma_8_0_1`, and commit the result. The migration has no operations. It moves databases already in browsers to the new hash and keeps their rows.
- **Deploy the sync server and its client together.** The new hash means an upgraded server refuses requests from clients that still run the old build, with HTTP 409. Their queued edits stay in the browser and sync after the client updates.
- **`migration.json` carries a format version**, which Prisma 8.0.1 requires. `prisma-idb migration plan` adds it to existing packages, and `prisma-idb migration contract-space` adds it to those of an app. If you publish an extension space, plan its migration before you import it, and pass its `spaceId` to `contractSpaceFromJson`.
- **The unbound namespace is named `unbound`**, not `__unbound__`. Rename it where your code reads `contract.domain.namespaces`.
- **The sync server's schema helpers read a plain `Decimal` as text**, as before. On its own, Prisma 8.0.1 reads it as a `BigNumber`.
- **The Postgres sync config takes `requiredCapabilities`.** Leave it out if the schema has a `capabilities` block. With neither, the contract needs what PostgreSQL 15 has. An existing server database also needs the steps in Prisma's own upgrade guide.
- **Renamed types and methods.** `@prisma-idb/family-idb/config-types` exports `PrismaConfig` in place of `PrismaNextConfig`, and the family instance has `readSignature` and `readAllSignatures` in place of `readMarker` and `readAllMarkers`.
