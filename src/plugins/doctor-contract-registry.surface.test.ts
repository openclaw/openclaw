import { expect, it } from "vitest";
import * as registry from "./doctor-contract-registry.js";

it("exposes one async read and only two synchronous loaders for the frozen update facades", () => {
  expect(Object.keys(registry).toSorted()).toEqual([
    "PluginDoctorStateMigrationDeclarationError",
    "collectDoctorConfigRepairPluginIds",
    "collectRelevantDoctorPluginIds",
    "declaresPluginDoctorContractSurface",
    "isPluginDoctorMigrationDeferred",
    "isTrustedForDurableStores",
    "planLegacyConfigForUpdateChannelWithTransform",
    "readPluginDoctorContracts",
    "resolvePluginDoctorManifestRecords",
    "resolvePluginDoctorStateMigrationInventory",
    "resolvePluginDoctorStateMigrationRecords",
    "restoreDoctorConfigEnvRefsWithTransform",
    "withDeferredPluginDoctorMigrations",
  ]);
  expect(registry.readPluginDoctorContracts.constructor.name).toBe("AsyncFunction");
});
