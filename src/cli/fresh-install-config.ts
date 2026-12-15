import { randomUUID } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { listAgentEntries } from "../agents/agent-roster.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../config/types.openclaw.js";
import { normalizePluginsConfig } from "../plugins/config-state.js";
import {
  isBundledManifestOwner,
  passesManifestOwnerBasePolicy,
} from "../plugins/manifest-owner-policy.js";
import { isNativeSessionCatalogOptOutOnly } from "../plugins/native-session-catalog-config.js";
import { defaultSlotIdForKey, knowledgeMemoryDefaults } from "../plugins/slots.js";

const INITIAL_MEMORY_PLUGINS = ["knowledge", "active-memory"];
const UNCONFIGURED_CONFIG_IGNORED_KEYS = new Set(["$schema", "meta"]);

function isIncompleteWizardConfig(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).every(
      (key) =>
        key === "securityAcknowledgedAt" || key === "accessMode" || key === "firstAgentSetupId",
    )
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

type SetupSnapshot = Pick<
  ConfigFileSnapshot,
  "exists" | "valid" | "sourceConfig" | "sourceConfigBeforeMigrations" | "path"
>;

export async function shouldStartLocalOnboarding(snapshot: SetupSnapshot): Promise<boolean> {
  if (!snapshot.exists) {
    return true;
  }
  if (!snapshot.valid || snapshot.sourceConfig.gateway?.mode === "remote") {
    return false;
  }
  if (
    isUnconfiguredConfigSource(snapshot.sourceConfigBeforeMigrations ?? snapshot.sourceConfig) ||
    (await readPendingFirstAgentMemory(snapshot))
  ) {
    return true;
  }
  const { readLocalOnboardingStateForConfigAsync } =
    await import("../state/local-onboarding-state.js");
  return (
    (await readLocalOnboardingStateForConfigAsync(snapshot.path, snapshot.sourceConfig))?.status ===
    "pending"
  );
}

function isFreshLocalSetup(snapshot: ConfigFileSnapshot): boolean {
  const source = snapshot.sourceConfigBeforeMigrations ?? snapshot.sourceConfig;
  return (
    !snapshot.exists ||
    (snapshot.valid && !source.wizard?.firstAgentSetupId && isUnconfiguredConfigSource(source))
  );
}

function hasInitialMemoryChoice(config: OpenClawConfig): boolean {
  const plugins = config.plugins;
  if (
    config.memory?.search !== undefined ||
    plugins?.slots?.memory !== undefined ||
    plugins?.entries?.[defaultSlotIdForKey("memory")] !== undefined ||
    INITIAL_MEMORY_PLUGINS.some((id) => plugins?.entries?.[id] !== undefined) ||
    plugins?.enabled === false
  ) {
    return true;
  }
  if (!plugins?.allow?.length && !plugins?.deny?.length) {
    return false;
  }
  const normalizedConfig = normalizePluginsConfig(plugins);
  return INITIAL_MEMORY_PLUGINS.some(
    (id) => !passesManifestOwnerBasePolicy({ plugin: { id }, normalizedConfig }),
  );
}

async function readPendingFirstAgentMemory(snapshot: SetupSnapshot) {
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
  return hasPendingFirstAgentMemory(snapshot.path, setupId);
}

async function supportsFirstAgentMemory(config: OpenClawConfig) {
  if (config.gateway?.mode === "remote" || hasInitialMemoryChoice(config)) {
    return false;
  }
  const { loadPluginManifestRegistryCore } = await import("../plugins/manifest-registry.js");
  const { plugins } = loadPluginManifestRegistryCore({ config });
  return INITIAL_MEMORY_PLUGINS.every((id) =>
    plugins.some((plugin) => plugin.id === id && isBundledManifestOwner(plugin)),
  );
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
      const defaults = knowledgeMemoryDefaults(agentId);
      next.plugins = {
        ...next.plugins,
        slots: { ...next.plugins?.slots, ...defaults.slots },
        entries: { ...next.plugins?.entries, ...defaults.entries },
      };
    }
    return next;
  };
}

export function firstAgentMemorySetupToRetire(
  snapshot: ConfigFileSnapshot,
  nextConfig: OpenClawConfig,
) {
  const id = snapshot.sourceConfig.wizard?.firstAgentSetupId;
  return id && (nextConfig.wizard?.firstAgentSetupId !== id || hasInitialMemoryChoice(nextConfig))
    ? id
    : undefined;
}

export function firstAgentMemoryPublication(
  snapshot: ConfigFileSnapshot,
  nextConfig: OpenClawConfig,
  env: NodeJS.ProcessEnv,
) {
  const id = firstAgentMemorySetupToRetire(snapshot, nextConfig);
  if (!id) {
    return undefined;
  }
  let retired = false;
  return {
    commit: async () => {
      const { changeFirstAgentMemorySetup } = await import("../state/local-onboarding-state.js");
      retired = await changeFirstAgentMemorySetup(snapshot.path, null, id, env);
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
