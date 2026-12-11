import { randomUUID } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { listAgentEntries } from "../agents/agent-roster.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../config/types.openclaw.js";
import {
  normalizePluginsConfig,
  resolveEffectivePluginActivationState,
} from "../plugins/config-state.js";
import { isNativeSessionCatalogOptOutOnly } from "../plugins/native-session-catalog-config.js";

const UNCONFIGURED_CONFIG_IGNORED_KEYS = new Set(["$schema", "meta"]);

function isIncompleteWizardConfig(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => key === "securityAcknowledgedAt" || key === "accessMode")
  );
}

// The config writer stamps this privacy opt-out into every new file, so it proves nothing authored.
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
  // Migrations add an implicit agent roster, so only the pre-migration view shows authored setup.
  if (isUnconfiguredConfigSource(snapshot.sourceConfigBeforeMigrations ?? snapshot.sourceConfig)) {
    return true;
  }
  // Inference persists before setup finishes; only its owning receipt can
  // distinguish interrupted local onboarding from an authored model-only config.
  const { readLocalOnboardingStateForConfigAsync } =
    await import("../state/local-onboarding-state.js");
  return (
    (await readLocalOnboardingStateForConfigAsync(snapshot.path, snapshot.sourceConfig))?.status ===
    "pending"
  );
}

function isFreshLocalSetup(snapshot: ConfigFileSnapshot): boolean {
  return (
    !snapshot.exists ||
    (snapshot.valid &&
      isUnconfiguredConfigSource(snapshot.sourceConfigBeforeMigrations ?? snapshot.sourceConfig))
  );
}

function hasInitialMemoryChoice(config: OpenClawConfig): boolean {
  const plugins = config.plugins;
  if (
    plugins?.slots?.memory !== undefined ||
    plugins?.entries?.["active-memory"] !== undefined ||
    plugins?.entries?.knowledge !== undefined ||
    plugins?.enabled === false
  ) {
    return true;
  }
  if (!plugins?.allow?.length && !plugins?.deny?.length) {
    return false;
  }
  const policy = normalizePluginsConfig(plugins);
  return ["knowledge", "active-memory"].some(
    (id) =>
      !resolveEffectivePluginActivationState({
        id,
        origin: "bundled",
        config: policy,
        enabledByDefault: true,
      }).enabled,
  );
}

async function readPendingFirstAgentMemory(snapshot: ConfigFileSnapshot, env?: NodeJS.ProcessEnv) {
  const source = snapshot.sourceConfigBeforeMigrations ?? snapshot.sourceConfig;
  const setupId = source.wizard?.firstAgentSetupId;
  if (
    !setupId ||
    !snapshot.valid ||
    source.gateway?.mode === "remote" ||
    hasInitialMemoryChoice(source) ||
    listAgentEntries(source).length > 0
  ) {
    return false;
  }
  const { hasPendingFirstAgentMemory } = await import("../state/local-onboarding-state.js");
  return hasPendingFirstAgentMemory(snapshot.path, setupId, env);
}

async function supportsFirstAgentMemory(config: OpenClawConfig) {
  if (config.gateway?.mode === "remote" || hasInitialMemoryChoice(config)) {
    return false;
  }
  const { loadPluginManifestRegistryCore } = await import("../plugins/manifest-registry.js");
  const { plugins } = loadPluginManifestRegistryCore({ config });
  return ["knowledge", "active-memory"].every((id) => plugins.some((plugin) => plugin.id === id));
}

export async function startFirstAgentMemorySetup(
  snapshot: ConfigFileSnapshot,
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
) {
  if (!isFreshLocalSetup(snapshot) || !(await supportsFirstAgentMemory(config))) {
    return undefined;
  }
  const setupId = randomUUID();
  return {
    config: { ...config, wizard: { ...config.wizard, firstAgentSetupId: setupId } },
    reserve: async () => {
      const { changeFirstAgentMemorySetup } = await import("../state/local-onboarding-state.js");
      await changeFirstAgentMemorySetup(snapshot.path, setupId, undefined, env);
    },
  };
}

export async function canEnrollFirstAgentMemory(
  snapshot: ConfigFileSnapshot,
  config: OpenClawConfig,
) {
  return (
    (isFreshLocalSetup(snapshot) || (await readPendingFirstAgentMemory(snapshot))) &&
    (await supportsFirstAgentMemory(config))
  );
}

export async function prepareFirstAgentMemory(
  snapshot: ConfigFileSnapshot,
  config: OpenClawConfig,
) {
  const eligible = await canEnrollFirstAgentMemory(snapshot, config);
  if (!eligible && !config.wizard?.firstAgentSetupId) {
    return undefined;
  }
  return (agentId: string): OpenClawConfig => {
    const next = { ...config };
    if (next.wizard?.firstAgentSetupId) {
      const { firstAgentSetupId: _id, ...wizard } = next.wizard;
      if (Object.keys(wizard).length) {
        next.wizard = wizard;
      } else {
        delete next.wizard;
      }
    }
    if (eligible) {
      next.plugins = {
        ...next.plugins,
        slots: { ...next.plugins?.slots, memory: "knowledge" },
        entries: {
          ...next.plugins?.entries,
          "active-memory": { enabled: true, config: { agents: [agentId] } },
        },
      };
    }
    return next;
  };
}

export function firstAgentMemoryPublication(
  snapshot: ConfigFileSnapshot,
  nextConfig: OpenClawConfig,
  env: NodeJS.ProcessEnv,
) {
  const id = snapshot.sourceConfig.wizard?.firstAgentSetupId;
  if (!id || (nextConfig.wizard?.firstAgentSetupId === id && !hasInitialMemoryChoice(nextConfig))) {
    return undefined;
  }
  let retired = false;
  return {
    commit: async () => {
      const { changeFirstAgentMemorySetup } = await import("../state/local-onboarding-state.js");
      retired = Boolean(await changeFirstAgentMemorySetup(snapshot.path, null, id, env));
    },
    restore: async () => {
      if (retired) {
        const { changeFirstAgentMemorySetup } = await import("../state/local-onboarding-state.js");
        await changeFirstAgentMemorySetup(snapshot.path, id, null, env);
        retired = false;
      }
    },
  };
}
