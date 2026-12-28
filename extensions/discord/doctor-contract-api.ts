import { definePluginDoctorMigrationFromPlans } from "openclaw/plugin-sdk/runtime-doctor-migrations";
import { detectDiscordCommandDeployCacheMigration } from "./src/monitor/command-deploy-migration.js";
import { discordRetiredStateMigration } from "./src/monitor/retired-state-migration.js";

export { normalizeCompatibilityConfig, legacyConfigRules } from "./config-doctor-api.js";

export const stateMigrations = [
  discordRetiredStateMigration,
  definePluginDoctorMigrationFromPlans({
    id: "discord-legacy-state",
    label: "Discord command deployment cache",
    resolvePlans: detectDiscordCommandDeployCacheMigration,
    // Command reconciliation rebuilds this cache; no data needs to be retained.
    collectBackupResources: () => [],
  }),
];
