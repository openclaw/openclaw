import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { LegacyConfigMigrationSpec, LegacyConfigRule } from "../../../config/legacy.shared.js";
import { selectLegacyHeartbeatVisibility } from "./channel-legacy-config-migrate.js";
import { LEGACY_CONFIG_MIGRATIONS_AUDIO } from "./legacy-config-migrations.audio.js";
import { LEGACY_CONFIG_MIGRATIONS_CHANNELS } from "./legacy-config-migrations.channels.js";
import { LEGACY_PLUGIN_PROMPT_PERMISSION } from "./legacy-config-migrations.plugin-prompts.js";
import { LEGACY_CONFIG_MIGRATIONS_QQBOT } from "./legacy-config-migrations.qqbot.js";
import { LEGACY_CONFIG_MIGRATIONS_RUNTIME } from "./legacy-config-migrations.runtime.js";
import { LEGACY_CONFIG_MIGRATIONS_WEB_SEARCH } from "./legacy-config-migrations.web-search.js";
import { hasLegacyContextBudgetConfig } from "./legacy-context-budget.js";
import { removeLegacyCopilotDiscovery } from "./legacy-copilot-discovery.js";
import { LEGACY_CONFIG_MIGRATION_TOOLS_BY_SENDER } from "./legacy-tools-by-sender.js";

export const LEGACY_CONFIG_MIGRATIONS: LegacyConfigMigrationSpec[] = [
  LEGACY_PLUGIN_PROMPT_PERMISSION,
  {
    id: "plugins.retire-bundled-dreaming",
    // These are the bundled config schemas that shipped a Dreaming property.
    // Do not treat an arbitrary memory slot owner's config as ours to remove.
    legacyRules: ["memory-core", "memory-lancedb"].map((id) => ({
      path: ["plugins", "entries", id, "config", "dreaming"],
      message: 'Bundled Dreaming was retired; run "openclaw doctor --fix".',
    })),
    apply: (raw, changes) => {
      const plugins = isRecord(raw.plugins) ? raw.plugins : undefined;
      const entries = isRecord(plugins?.entries) ? plugins.entries : undefined;
      for (const id of ["memory-core", "memory-lancedb"]) {
        const entry = entries?.[id];
        if (isRecord(entry) && isRecord(entry.config) && Object.hasOwn(entry.config, "dreaming")) {
          delete entry.config.dreaming;
          changes.push(`Removed retired plugins.entries.${id}.config.dreaming.`);
        }
      }
    },
  },
  {
    id: "plugins.empty-installs",
    legacyRules: [
      {
        path: ["plugins", "installs"],
        message: 'Empty plugins.installs is retired; run "openclaw doctor --fix" to remove it.',
        match: (value) => isRecord(value) && Object.keys(value).length === 0,
      },
    ],
    apply: (raw, changes) => {
      const plugins = isRecord(raw.plugins) ? raw.plugins : undefined;
      if (isRecord(plugins?.installs) && Object.keys(plugins.installs).length === 0) {
        delete plugins.installs;
        changes.push("Removed empty retired plugins.installs; install records remain in SQLite.");
      }
    },
  },
  ...LEGACY_CONFIG_MIGRATIONS_CHANNELS,
  ...LEGACY_CONFIG_MIGRATIONS_QQBOT,
  ...LEGACY_CONFIG_MIGRATIONS_AUDIO,
  ...LEGACY_CONFIG_MIGRATIONS_RUNTIME,
  ...LEGACY_CONFIG_MIGRATIONS_WEB_SEARCH,
  LEGACY_CONFIG_MIGRATION_TOOLS_BY_SENDER,
];

// Only the durable Doctor cutover may remove these supported legacy inputs.
const LEGACY_HEARTBEAT_CONFIG_RULES: LegacyConfigRule[] = [
  {
    path: ["agents", "defaults", "heartbeat"],
    message:
      'Heartbeat configuration retired; run "openclaw doctor --fix" to preserve it as an editable automation.',
  },
  {
    path: ["agents", "entries"],
    match: (value) =>
      isRecord(value) &&
      Object.values(value).some((entry) => isRecord(entry) && entry.heartbeat !== undefined),
    message: 'Per-agent heartbeat configuration requires "openclaw doctor --fix" before startup.',
  },
  {
    path: ["agents", "list"],
    match: (value) =>
      Array.isArray(value) &&
      value.some((entry) => isRecord(entry) && entry.heartbeat !== undefined),
    message: 'Per-agent heartbeat configuration requires "openclaw doctor --fix" before startup.',
  },
  {
    path: ["channels"],
    match: (value) =>
      isRecord(value) &&
      Object.entries(value).some(([id, channel]) => {
        const hasVisibility = (owner: unknown, allowEmpty = false): boolean =>
          isRecord(owner) &&
          (selectLegacyHeartbeatVisibility(id, owner) !== undefined ||
            (isRecord(owner.heartbeat) &&
              (allowEmpty || Object.keys(owner.heartbeat).length > 0) &&
              Object.keys(owner.heartbeat).every((key) =>
                ["showOk", "showAlerts", "useIndicator"].includes(key),
              )));
        return (
          hasVisibility(channel, id === "defaults") ||
          (isRecord(channel) &&
            isRecord(channel.accounts) &&
            Object.values(channel.accounts).some((account) => hasVisibility(account)))
        );
      }),
    message:
      'Channel heartbeat visibility requires "openclaw doctor --fix" before startup; transport heartbeat settings are not retired.',
  },
];

/** Aggregated legacy config rules used for doctor preview issue detection. */
export const LEGACY_CONFIG_MIGRATION_RULES: LegacyConfigRule[] = [
  ...LEGACY_HEARTBEAT_CONFIG_RULES,
  ...LEGACY_CONFIG_MIGRATIONS.flatMap((migration) => migration.legacyRules ?? []),
  {
    path: [],
    message:
      'Context budgets use models.providers.<provider>.models[].contextTokens; run "openclaw doctor --fix" to migrate retired provider and agent keys.',
    match: hasLegacyContextBudgetConfig,
  },
  {
    path: ["plugins", "entries", "github-copilot", "config", "discovery"],
    message: 'The GitHub Copilot discovery switch was retired; run "openclaw doctor --fix".',
    match: (_value, root) => removeLegacyCopilotDiscovery(root) !== root,
  },
];
