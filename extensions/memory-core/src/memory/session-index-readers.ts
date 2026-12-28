import { tryResolveDefaultAgentId } from "openclaw/plugin-sdk/agent-scope-runtime";
import {
  resolveMemorySearchSourceConfig,
  type OpenClawConfig,
} from "openclaw/plugin-sdk/memory-core-host-runtime-core";
import {
  normalizePluginsConfig,
  resolveEffectiveEnableState,
} from "openclaw/plugin-sdk/plugin-config-runtime";
import { normalizeAgentId } from "openclaw/plugin-sdk/routing";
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
    ? normalizeStringEntriesLower(recall.toolsAllow).filter(
        (name) => name !== "*" && !name.startsWith("group:"),
      )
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
  if (
    voice?.enabled === false ||
    voice?.inboundPolicy === undefined ||
    voice.inboundPolicy === "disabled" ||
    realtime?.enabled !== true ||
    realtime.toolPolicy === "none" ||
    lookup?.enabled !== true ||
    (Array.isArray(lookup.sources) && !lookup.sources.includes("sessions")) ||
    !enabled("voice-call")
  ) {
    return false;
  }
  const owner =
    typeof voice.agentId === "string"
      ? normalizeAgentId(voice.agentId)
      : tryResolveDefaultAgentId(cfg);
  if (realtime.inboundConsultSessionKey) {
    return (
      agentId === owner &&
      voice.inboundPolicy === "allowlist" &&
      asOptionalRecord(voice.callbacks)?.enabled === true
    );
  }
  return (
    agentId === owner ||
    Object.values(asOptionalRecord(voice.numbers) ?? {}).some((route) => {
      const id = asOptionalRecord(route)?.agentId;
      return typeof id === "string" && normalizeAgentId(id) === agentId;
    })
  );
}
