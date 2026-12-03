import { expect, it } from "vitest";
import * as registry from "./doctor-contract-registry.js";

it("exposes one async contract read and only the two frozen update facades", () => {
  // restoreDoctorConfigEnvRefs: shipped plugin publication uses a synchronous write callback.
  // planLegacyConfigForUpdateChannel: shipped first-hop admission expects an immediate plan.
  // Doctor consumes prepared values instead. Other exports inspect metadata or scope facts.
  expect(Object.keys(registry).toSorted()).toEqual([
    "PluginDoctorStateMigrationDeclarationError",
    "collectDoctorConfigRepairPluginIds",
    "collectRelevantDoctorPluginIds",
    "declaresPluginDoctorContractSurface",
    "isPluginDoctorMigrationDeferred",
    "isTrustedForDurableStores",
    "planLegacyConfigForUpdateChannel",
    "readPluginDoctorContracts",
    "resolvePluginDoctorManifestRecords",
    "resolvePluginDoctorStateMigrationInventory",
    "resolvePluginDoctorStateMigrationRecords",
    "restoreDoctorConfigEnvRefs",
    "withDeferredPluginDoctorMigrations",
  ]);
  expect(registry.readPluginDoctorContracts.constructor.name).toBe("AsyncFunction");
});
