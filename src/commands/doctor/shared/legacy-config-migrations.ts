import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { coerceConfig } from "../../../config/io.read-helpers.js";
import type { LegacyConfigMigrationSpec, LegacyConfigRule } from "../../../config/legacy.shared.js";
import { resolvePluginDoctorManifestRecords } from "../../../plugins/doctor-contract-registry.js";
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

function ownsBundledDreamingSettings(raw: unknown, id: string, env?: NodeJS.ProcessEnv) {
  const owner = resolvePluginDoctorManifestRecords({
    config: coerceConfig(raw),
    pluginIds: [id],
    env,
  }).find((plugin) => plugin.id === id);
  return owner?.origin === "bundled";
}

export const LEGACY_CONFIG_MIGRATIONS: LegacyConfigMigrationSpec[] = [
  LEGACY_PLUGIN_PROMPT_PERMISSION,
  ...["memory-core", "memory-lancedb"].map((id): LegacyConfigMigrationSpec => ({
    id: `plugins.entries.${id}.config.dreaming`,
    legacyRules: [
      {
        path: ["plugins", "entries", id, "config", "dreaming"],
        requireSourceLiteral: true,
        match: (_, root) => ownsBundledDreamingSettings(root, id),
        message: `Dreaming was retired. Run "openclaw doctor --fix" to remove the obsolete ${id} settings.`,
      },
    ],
    apply(raw, changes, context) {
      const entries = isRecord(raw.plugins) ? raw.plugins.entries : undefined;
      const entry = isRecord(entries) ? entries[id] : undefined;
      if (
        isRecord(entry) &&
        isRecord(entry.config) &&
        Object.hasOwn(entry.config, "dreaming") &&
        ownsBundledDreamingSettings(context?.resolvedRaw ?? raw, id, context?.env)
      ) {
        const dreaming = entry.config.dreaming;
        const override = isRecord(dreaming)
          ? normalizeOptionalString(dreaming.timezone)
          : undefined;
        const defaults = isRecord(raw.agents) ? raw.agents.defaults : undefined;
        const userTimezone = isRecord(defaults)
          ? normalizeOptionalString(defaults.userTimezone)
          : undefined;
        const dateHint =
          override &&
          override !== (userTimezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone)
            ? ' Session import dates now use agents.defaults.userTimezone or the local timezone instead of dreaming.timezone. Preview with "openclaw memory session-backfill" and include adjacent days in --from and --to if messages near midnight are missing.'
            : "";
        delete entry.config.dreaming;
        changes.push(
          `Dreaming no longer runs and has no automatic replacement. Your memory notes and manual session imports remain available. Removed plugins.entries.${id}.config.dreaming.${dateHint}`,
        );
      }
    },
  })),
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
