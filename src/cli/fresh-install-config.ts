import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ConfigFileSnapshot, OpenClawConfig } from "../config/types.openclaw.js";
import { isNativeSessionCatalogOptOutOnly } from "../plugins/native-session-catalog-config.js";
import { defaultSlotIdForKey, normalizeSlotValue } from "../plugins/slots.js";

const UNCONFIGURED_CONFIG_IGNORED_KEYS = new Set(["$schema", "meta"]);

function isIncompleteWizardConfig(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => key === "securityAcknowledgedAt" || key === "accessMode")
  );
}

function isFirstWritePluginsConfig(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  const { entries, ...rest } = value;
  return (
    Object.keys(rest).length === 0 &&
    isRecord(entries) &&
    Object.entries(entries).every(([pluginId, entry]) =>
      isNativeSessionCatalogOptOutOnly(pluginId, entry),
    )
  );
}

export function isUnconfiguredConfigSource(sourceConfig: Record<string, unknown>): boolean {
  return Object.entries(sourceConfig).every(
    ([key, value]) =>
      UNCONFIGURED_CONFIG_IGNORED_KEYS.has(key) ||
      (key === "wizard" && isIncompleteWizardConfig(value)) ||
      (key === "plugins" && isFirstWritePluginsConfig(value)),
  );
}

export async function shouldStartLocalOnboarding(
  snapshot: Pick<
    ConfigFileSnapshot,
    "exists" | "valid" | "sourceConfig" | "sourceConfigBeforeMigrations" | "path"
  >,
): Promise<boolean> {
  if (!snapshot.exists) {
    return true;
  }
  if (!snapshot.valid || snapshot.sourceConfig.gateway?.mode === "remote") {
    return false;
  }
  if (isUnconfiguredConfigSource(snapshot.sourceConfigBeforeMigrations ?? snapshot.sourceConfig)) {
    return true;
  }
  const { readLocalOnboardingStateForConfigAsync } =
    await import("../state/local-onboarding-state.js");
  return (
    (await readLocalOnboardingStateForConfigAsync(snapshot.path, snapshot.sourceConfig))?.status ===
    "pending"
  );
}

export async function usesKnowledgeMemory(config: OpenClawConfig): Promise<boolean> {
  if (normalizeSlotValue(config.plugins?.slots?.memory) !== "knowledge") {
    return false;
  }
  const { resolveEffectivePluginActivationState } = await import("../plugins/config-state.js");
  return resolveEffectivePluginActivationState({
    id: "knowledge",
    origin: "bundled",
    rootConfig: config,
  }).enabled;
}

export async function applyFreshInstallKnowledge(
  snapshot: ConfigFileSnapshot,
  config: OpenClawConfig,
): Promise<OpenClawConfig> {
  if (snapshot.exists) {
    if (!snapshot.valid) {
      return config;
    }
    const source = snapshot.sourceConfigBeforeMigrations ?? snapshot.sourceConfig;
    const { telemetry, ...setup } = source;
    const consented = source.wizard?.securityAcknowledgedAt && telemetry?.consentedAt;
    if (!isUnconfiguredConfigSource(consented ? setup : source)) {
      return config;
    }
  }
  const plugins = config.plugins;
  if (
    config.gateway?.mode === "remote" ||
    config.memory?.search !== undefined ||
    plugins?.slots?.memory !== undefined ||
    plugins?.entries?.[defaultSlotIdForKey("memory")] !== undefined ||
    plugins?.entries?.knowledge !== undefined
  ) {
    return config;
  }
  const next = {
    ...config,
    plugins: { ...plugins, slots: { ...plugins?.slots, memory: "knowledge" } },
  };
  if (!(await usesKnowledgeMemory(next))) {
    return config;
  }
  const { loadPluginManifestRegistryCore } = await import("../plugins/manifest-registry.js");
  const { plugins: installed } = loadPluginManifestRegistryCore({ config: next });
  return installed.some((plugin) => plugin.id === "knowledge" && plugin.origin === "bundled")
    ? next
    : config;
}
