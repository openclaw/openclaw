import {
  resolveMemorySearchSourceConfig,
  type OpenClawConfig,
} from "openclaw/plugin-sdk/memory-core-host-runtime-core";
import {
  normalizePluginsConfig,
  resolveEffectiveEnableState,
} from "openclaw/plugin-sdk/plugin-config-runtime";
import {
  asOptionalRecord,
  normalizeStringEntriesLower,
} from "openclaw/plugin-sdk/string-coerce-runtime";

export function shouldIndexSessions(cfg: OpenClawConfig, agentId: string) {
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
  const tools = Array.isArray(recall?.toolsAllow)
    ? normalizeStringEntriesLower(recall.toolsAllow)
    : [];
  if (
    enabled("active-memory") &&
    recall?.enabled !== false &&
    recall?.mode !== "off" &&
    (tools.length === 0 || tools.includes("memory_search"))
  ) {
    return true;
  }

  const voice = asOptionalRecord(config.entries["voice-call"]?.config);
  const realtime = asOptionalRecord(voice?.realtime);
  const lookup = asOptionalRecord(realtime?.fastContext);
  return (
    voice?.enabled !== false &&
    voice?.inboundPolicy !== undefined &&
    voice.inboundPolicy !== "disabled" &&
    realtime?.enabled === true &&
    realtime.toolPolicy !== "none" &&
    lookup?.enabled === true &&
    (!Array.isArray(lookup.sources) || lookup.sources.includes("sessions")) &&
    enabled("voice-call")
  );
}
