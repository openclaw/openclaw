import {
  normalizeActiveMemoryToolsAllow,
  readsVoiceCallSessions,
  resolveMemorySearchSourceConfig,
  type OpenClawConfig,
} from "openclaw/plugin-sdk/memory-core-host-runtime-core";
import {
  normalizePluginsConfig,
  resolveEffectiveEnableState,
} from "openclaw/plugin-sdk/plugin-config-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

export function shouldIndexSessions(cfg: OpenClawConfig, agentId: string, inCall = false) {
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
  const recall = asOptionalRecord(config.entries["active-memory"]?.config);
  if (
    enabled("active-memory") &&
    recall?.enabled !== false &&
    recall?.mode !== "off" &&
    normalizeActiveMemoryToolsAllow(recall?.toolsAllow)?.includes("memory_search") !== false
  ) {
    return true;
  }

  return enabled("voice-call") && readsVoiceCallSessions(cfg, agentId, inCall);
}
