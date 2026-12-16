import { expect, it } from "vitest";
import * as registry from "./doctor-contract-registry.js";

it("exposes one async read and only two synchronous loaders for the frozen update facades", () => {
  // restoreDoctorConfigEnvRefsWithTransform: shipped plugin publication uses a sync write callback.
  // planLegacyConfigForUpdateChannelWithTransform: shipped first-hop admission needs an immediate plan.
  // Original facade modules bind their transforms once; Doctor consumes prepared values instead.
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
