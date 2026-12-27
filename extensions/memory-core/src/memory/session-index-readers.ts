import type {
  OpenClawConfig,
  ResolvedMemorySearchConfig,
} from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import {
  normalizePluginsConfig,
  resolveEffectiveEnableState,
} from "openclaw/plugin-sdk/plugin-config-runtime";
import {
  asOptionalRecord,
  normalizeStringEntriesLower,
} from "openclaw/plugin-sdk/string-coerce-runtime";

export function resolveIndexSources(cfg: OpenClawConfig, settings: ResolvedMemorySearchConfig) {
  if (!settings.rememberAcrossConversations || settings.searchSources.includes("sessions")) {
    return settings.searchSources;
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
    return settings.sources;
  }

  const voice = asOptionalRecord(config.entries["voice-call"]?.config);
  const realtime = asOptionalRecord(voice?.realtime);
  const lookup = asOptionalRecord(realtime?.fastContext);
  const voiceSearch =
    voice?.enabled !== false &&
    voice?.inboundPolicy !== undefined &&
    voice.inboundPolicy !== "disabled" &&
    realtime?.enabled === true &&
    realtime.toolPolicy !== "none" &&
    lookup?.enabled === true &&
    (!Array.isArray(lookup.sources) || lookup.sources.includes("sessions")) &&
    enabled("voice-call");
  return voiceSearch ? settings.sources : settings.searchSources;
}
