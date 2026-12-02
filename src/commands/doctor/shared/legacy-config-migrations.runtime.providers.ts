import { ensureRecord, type LegacyConfigMigrationSpec } from "../../../config/legacy.shared.js";
import { mergeMissing } from "../../../config/merge-missing.js";
import { isRecord } from "./legacy-config-record-shared.js";
import { migrateLegacyXSearchConfig } from "./legacy-web-tools-migrate.js";

const LEGACY_OPENAI_CODEX_PLUGIN_ID = "openai-codex";
const OPENAI_PLUGIN_ID = "openai";
const LEGACY_CODEX_SUPERVISOR_PLUGIN_ID = "codex-supervisor";
const CODEX_PLUGIN_ID = "codex";
const RETIRED_OPENCLAW_ID_ACCESS_PLUGIN_ID = "openclaw-id-access";

function normalizePluginIdForMigration(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim().toLowerCase() : undefined;
}

function rewritePluginIdList(
  value: unknown,
  legacyPluginId: string,
  replacementPluginId?: string,
): { next: unknown; changed: boolean } {
  if (!Array.isArray(value)) {
    return { next: value, changed: false };
  }
  let changed = false;
  const seen = new Set<string>();
  const next: unknown[] = [];
  for (const entry of value) {
    const matchesLegacy = normalizePluginIdForMigration(entry) === legacyPluginId;
    if (matchesLegacy && replacementPluginId === undefined) {
      changed = true;
      continue;
    }
    const replacement = matchesLegacy ? replacementPluginId : entry;
    if (replacement !== entry) {
      changed = true;
    }
    if (typeof replacement === "string") {
      const normalizedReplacement = normalizePluginIdForMigration(replacement) ?? replacement;
      if (seen.has(normalizedReplacement)) {
        changed = true;
        continue;
      }
      seen.add(normalizedReplacement);
    }
    next.push(replacement);
  }
  return { next, changed };
}

function rewriteLegacyOpenAICodexPluginPolicy(raw: Record<string, unknown>): string[] {
  const plugins = isRecord(raw.plugins) ? raw.plugins : undefined;
  if (!plugins) {
    return [];
  }
  const changes: string[] = [];
  for (const key of ["allow", "deny"] as const) {
    const rewritten = rewritePluginIdList(
      plugins[key],
      LEGACY_OPENAI_CODEX_PLUGIN_ID,
      OPENAI_PLUGIN_ID,
    );
    if (rewritten.changed) {
      plugins[key] = rewritten.next;
      changes.push(`Rewrote plugins.${key} openai-codex references to openai.`);
    }
  }
  const entries = isRecord(plugins.entries) ? plugins.entries : undefined;
  if (entries && LEGACY_OPENAI_CODEX_PLUGIN_ID in entries) {
    if (!(OPENAI_PLUGIN_ID in entries)) {
      entries[OPENAI_PLUGIN_ID] = entries[LEGACY_OPENAI_CODEX_PLUGIN_ID];
    }
    delete entries[LEGACY_OPENAI_CODEX_PLUGIN_ID];
    changes.push("Rewrote plugins.entries.openai-codex to plugins.entries.openai.");
  }
  const slots = isRecord(plugins.slots) ? plugins.slots : {};
  let rewrittenSlots = false;
  for (const [slot, pluginId] of Object.entries(slots)) {
    if (pluginId === LEGACY_OPENAI_CODEX_PLUGIN_ID) {
      slots[slot] = OPENAI_PLUGIN_ID;
      rewrittenSlots = true;
    }
  }
  if (rewrittenSlots) {
    changes.push("Rewrote plugins.slots openai-codex references to openai.");
  }
  return changes;
}

function migrateLegacyCodexSupervisorEntry(
  entries: Record<string, unknown>,
  legacySupervisorDenied: boolean,
  changes: string[],
): void {
  const legacyEntryKey = Object.keys(entries).find(
    (key) => normalizePluginIdForMigration(key) === LEGACY_CODEX_SUPERVISOR_PLUGIN_ID,
  );
  if (!legacyEntryKey) {
    return;
  }

  const legacyEntry = entries[legacyEntryKey];
  if (!isRecord(legacyEntry)) {
    delete entries[legacyEntryKey];
    changes.push("Removed invalid plugins.entries.codex-supervisor config.");
    return;
  }
  const migratedEnabled = legacyEntry.enabled === true && !legacySupervisorDenied;

  const codexEntryKey =
    Object.keys(entries).find((key) => normalizePluginIdForMigration(key) === CODEX_PLUGIN_ID) ??
    CODEX_PLUGIN_ID;
  const codexEntry = ensureRecord(entries, codexEntryKey);
  // Top-level false disables the Codex harness too; inactive supervision must
  // stay nested while active migrated supervision explicitly activates Codex.
  if (migratedEnabled && codexEntry.enabled === undefined) {
    codexEntry.enabled = true;
  }

  const supervision = ensureRecord(ensureRecord(codexEntry, "config"), "supervision");

  const legacyConfig = isRecord(legacyEntry.config) ? legacyEntry.config : undefined;
  const migratedSupervision: Record<string, unknown> = {
    enabled: migratedEnabled,
  };
  if (Array.isArray(legacyConfig?.endpoints)) {
    migratedSupervision.endpoints = legacyConfig.endpoints;
  }
  if (typeof legacyConfig?.allowRawTranscripts === "boolean") {
    migratedSupervision.allowRawTranscripts = legacyConfig.allowRawTranscripts;
  }
  if (typeof legacyConfig?.allowWriteControls === "boolean") {
    migratedSupervision.allowWriteControls = legacyConfig.allowWriteControls;
  }
  mergeMissing(supervision, migratedSupervision);

  delete entries[legacyEntryKey];
  changes.push(
    "Moved plugins.entries.codex-supervisor to plugins.entries.codex.config.supervision.",
  );
}

function migrateLegacyCodexSupervisorPlugin(raw: Record<string, unknown>): string[] {
  const plugins = isRecord(raw.plugins) ? raw.plugins : undefined;
  if (!plugins) {
    return [];
  }

  const changes: string[] = [];
  const legacySupervisorDenied =
    Array.isArray(plugins.deny) &&
    plugins.deny.some(
      (entry) => normalizePluginIdForMigration(entry) === LEGACY_CODEX_SUPERVISOR_PLUGIN_ID,
    );
  const entries = isRecord(plugins.entries) ? plugins.entries : undefined;
  if (entries) {
    migrateLegacyCodexSupervisorEntry(entries, legacySupervisorDenied, changes);
  }

  const rewrittenAllow = rewritePluginIdList(
    plugins.allow,
    LEGACY_CODEX_SUPERVISOR_PLUGIN_ID,
    CODEX_PLUGIN_ID,
  );
  if (rewrittenAllow.changed) {
    plugins.allow = rewrittenAllow.next;
    changes.push("Rewrote plugins.allow codex-supervisor references to codex.");
  }

  // A Supervisor deny must not become a Codex deny because that would disable
  // the whole harness. The nested enabled flag now owns supervision policy.
  const rewrittenDeny = rewritePluginIdList(plugins.deny, LEGACY_CODEX_SUPERVISOR_PLUGIN_ID);
  if (rewrittenDeny.changed) {
    plugins.deny = rewrittenDeny.next;
    changes.push("Removed plugins.deny codex-supervisor references.");
  }

  return changes;
}

// 2026.12.1 shipped the Access page as this bundled plugin, and turning on OpenClaw ID added
// it to plugins.allow. The page is now part of the Control UI, so its policy names nothing.
function removeRetiredOpenClawIdAccessPolicy(raw: Record<string, unknown>): string[] {
  const plugins = isRecord(raw.plugins) ? raw.plugins : undefined;
  if (!plugins) {
    return [];
  }
  const isAccessPlugin = (value: unknown) =>
    normalizePluginIdForMigration(value) === RETIRED_OPENCLAW_ID_ACCESS_PLUGIN_ID;
  const changes: string[] = [];
  for (const key of ["allow", "deny"] as const) {
    const list = plugins[key];
    if (Array.isArray(list) && list.some(isAccessPlugin)) {
      plugins[key] = list.filter((entry) => !isAccessPlugin(entry));
      changes.push(
        `Removed openclaw-id-access from plugins.${key}; the Access page is part of the Control UI.`,
      );
    }
  }
  const entries = isRecord(plugins.entries) ? plugins.entries : undefined;
  for (const key of Object.keys(entries ?? {}).filter(isAccessPlugin)) {
    delete entries![key];
    changes.push(`Removed plugins.entries.${key}; the Access page is part of the Control UI.`);
  }
  return changes;
}

function pluginPolicyMigration(
  id: string,
  message: string,
  migrate: (raw: Record<string, unknown>) => string[],
): LegacyConfigMigrationSpec {
  return {
    id,
    legacyRules: [
      {
        path: ["plugins"],
        message,
        requireSourceLiteral: true,
        match: (_value, root) => migrate(structuredClone(root)).length > 0,
      },
    ],
    apply: (raw, changes) => {
      changes.push(...migrate(raw));
    },
  };
}

export const LEGACY_CONFIG_MIGRATIONS_RUNTIME_PROVIDERS: LegacyConfigMigrationSpec[] = [
  pluginPolicyMigration(
    "plugins.codex-supervisor->plugins.codex.config.supervision",
    'plugins.entries.codex-supervisor and related plugin policy references are retired; use plugins.entries.codex.config.supervision. Run "openclaw doctor --fix".',
    migrateLegacyCodexSupervisorPlugin,
  ),
  pluginPolicyMigration(
    "plugins.openclaw-id-access->removed",
    'plugins.openclaw-id-access references are retired; the Access page is part of the Control UI. Run "openclaw doctor --fix".',
    removeRetiredOpenClawIdAccessPolicy,
  ),
  pluginPolicyMigration(
    "plugins.openai-codex->plugins.openai",
    'plugins.openai-codex references are retired; use the openai plugin id. Run "openclaw doctor --fix".',
    rewriteLegacyOpenAICodexPluginPolicy,
  ),
  {
    id: "tools.web.x_search.apiKey->plugins.entries.xai.config.webSearch.apiKey",
    legacyRules: [
      {
        path: ["tools", "web", "x_search", "apiKey"],
        message:
          'tools.web.x_search.apiKey moved to the xAI plugin; use plugins.entries.xai.config.webSearch.apiKey instead. Run "openclaw doctor --fix".',
      },
    ],
    apply: (raw, changes) => {
      const migrated = migrateLegacyXSearchConfig(raw);
      if (!migrated.changes.length) {
        return;
      }
      for (const key of Object.keys(raw)) {
        delete raw[key];
      }
      Object.assign(raw, migrated.config);
      changes.push(...migrated.changes);
    },
  },
];
