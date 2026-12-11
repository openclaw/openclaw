import { listAgentEntries } from "../agents/agent-roster.js";
import {
  normalizePluginsConfig,
  resolveEffectivePluginActivationState,
} from "../plugins/config-state.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "./types.openclaw.js";

export function hasInitialMemoryChoice(config: OpenClawConfig): boolean {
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

export function awaitsFirstMemoryAgent(config: OpenClawConfig): boolean {
  return (
    config.gateway?.mode !== "remote" &&
    !hasInitialMemoryChoice(config) &&
    listAgentEntries(config).length === 0
  );
}

export async function readPendingFirstAgentMemory(
  snapshot: ConfigFileSnapshot,
  env?: NodeJS.ProcessEnv,
) {
  const source = snapshot.sourceConfigBeforeMigrations ?? snapshot.sourceConfig;
  if (!snapshot.exists || !snapshot.valid || !awaitsFirstMemoryAgent(source)) {
    return false;
  }
  const { hasPendingFirstAgentMemory } = await import("../state/local-onboarding-state.js");
  return hasPendingFirstAgentMemory(snapshot.path, env);
}

export async function prepareFirstMemoryAgentReceipt(params: {
  snapshot: ConfigFileSnapshot;
  nextConfig: OpenClawConfig;
  initialize: boolean;
  env: NodeJS.ProcessEnv;
}) {
  const { snapshot, nextConfig, initialize, env } = params;
  const before = snapshot.sourceConfigBeforeMigrations ?? snapshot.sourceConfig;
  const eligible = awaitsFirstMemoryAgent(nextConfig);
  if (!initialize && awaitsFirstMemoryAgent(before) === eligible) {
    return undefined;
  }
  const { hasPendingFirstAgentMemory, setPendingFirstAgentMemory } =
    await import("../state/local-onboarding-state.js");
  const pending = await hasPendingFirstAgentMemory(snapshot.path, env);
  const start = initialize && eligible;
  if (start === pending) {
    return undefined;
  }
  const write = (value: boolean) => setPendingFirstAgentMemory(snapshot.path, value, env);
  if (start) {
    await write(true);
  }
  return {
    commit: start ? undefined : () => write(false),
    prepareRollback: pending ? () => write(true) : undefined,
    restore: () => write(pending),
  };
}
