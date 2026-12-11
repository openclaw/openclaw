import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { PluginDoctorStateMigration } from "openclaw/plugin-sdk/runtime-doctor-migrations";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { dreamingCronMigration } from "./src/migration/doctor-dreaming-cron.js";
import { dreamingStateMigration } from "./src/migration/doctor-dreaming-state.js";
import { hostEventsStateMigration } from "./src/migration/doctor-host-events.js";
import {
  memorySidecarStateMigration,
  qmdLocksStateMigration,
  qmdWorkspaceStateMigration,
} from "./src/migration/doctor-memory-sidecar.js";

export const stateMigrations: PluginDoctorStateMigration[] = [
  hostEventsStateMigration,
  dreamingCronMigration,
  dreamingStateMigration,
  memorySidecarStateMigration,
  qmdWorkspaceStateMigration,
  qmdLocksStateMigration,
];

export const legacyConfigRules = [
  {
    path: ["plugins", "entries", "memory-core", "config", "dreaming"],
    message:
      'Bundled Dreaming has been removed. Run "openclaw doctor --fix" to retire its settings.',
  },
];

export function normalizeCompatibilityConfig({ cfg }: { cfg: OpenClawConfig }) {
  const entry = cfg.plugins?.entries?.["memory-core"];
  const config = entry?.config;
  if (!isRecord(config) || !Object.hasOwn(config, "dreaming")) {
    return { config: cfg, changes: [] };
  }
  const { dreaming: _retired, ...remaining } = config;
  return {
    config: {
      ...cfg,
      plugins: {
        ...cfg.plugins,
        entries: {
          ...cfg.plugins?.entries,
          "memory-core": { ...entry, config: remaining },
        },
      },
    },
    changes: [
      "Removed retired memory-core Dreaming settings; other memory settings are unchanged.",
    ],
  };
}

export {
  inspectRetiredDreamingOutput,
  settleRetiredDreamingOutput,
} from "./src/migration/retired-dreaming-output.js";
