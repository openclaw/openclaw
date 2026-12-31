import {
  readsActiveMemorySessions,
  readsVoiceCallSessions,
  resolveMemorySearchSourceConfig,
  type OpenClawConfig,
} from "openclaw/plugin-sdk/memory-core-host-runtime-core";
import {
  normalizePluginsConfig,
  resolveEffectiveEnableState,
} from "openclaw/plugin-sdk/plugin-config-runtime";

export async function shouldIndexSessions(cfg: OpenClawConfig, agentId: string, inCall = false) {
  const search = resolveMemorySearchSourceConfig(cfg, agentId);
  if (!search.enabled || !search.sources.includes("sessions")) {
    return false;
  }
  if (search.searchSources.includes("sessions")) {
    return true;
  }

  const config = normalizePluginsConfig(cfg.plugins);
  const enabled = (id: string) =>
    resolveEffectiveEnableState({ id, origin: "bundled", config, rootConfig: cfg }).enabled;
  if (enabled("active-memory") && (await readsActiveMemorySessions(cfg, agentId))) {
    return true;
  }
  return enabled("voice-call") && readsVoiceCallSessions(cfg, agentId, inCall);
}
