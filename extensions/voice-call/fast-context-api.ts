import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { normalizeAgentId } from "openclaw/plugin-sdk/routing";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  normalizeVoiceCallConfig,
  resolveVoiceCallConfig,
  validateProviderConfig,
  type VoiceCallConfig,
} from "./src/config.js";
import { resolveVoiceCallAgentId } from "./src/resolve-call-agent-id.js";

export const voiceCallConfigSchema = {
  parse(value: unknown): VoiceCallConfig {
    const config = asOptionalRecord(value) ?? {};
    const enabled = typeof config.enabled === "boolean" ? config.enabled : true;
    return normalizeVoiceCallConfig({
      ...config,
      enabled,
      provider: config.provider ?? (enabled ? "mock" : undefined),
    });
  },
};

export async function resolveCallRealtimeProvider(
  cfg: OpenClawConfig,
  agentId: string,
  realtime: VoiceCallConfig["realtime"],
) {
  const { resolveConfiguredRealtimeVoiceProviderAsync } =
    await import("./src/realtime-voice.runtime.js");
  return resolveConfiguredRealtimeVoiceProviderAsync({
    configuredProviderId: realtime.provider,
    providerConfigs: realtime.providers,
    cfg,
    agentId,
    surface: "gateway-relay",
    useProviderDefaultModel: true,
  });
}

export async function readsVoiceCallSessions(
  cfg: OpenClawConfig,
  agentId: string,
  inCall: boolean,
) {
  const config = resolveVoiceCallConfig(
    voiceCallConfigSchema.parse(cfg.plugins?.entries?.["voice-call"]?.config),
  );
  const { realtime } = config;
  if (
    !config.enabled ||
    !realtime.enabled ||
    realtime.toolPolicy === "none" ||
    !realtime.fastContext.enabled ||
    !realtime.fastContext.sources.includes("sessions") ||
    !validateProviderConfig(config).valid
  ) {
    return false;
  }
  if (realtime.consultSessions) {
    return inCall && config.inboundPolicy === "allowlist" && config.callbacks.enabled;
  }
  if (inCall) {
    return true;
  }
  if (
    realtime.inboundConsultSessionKey ||
    (config.inboundPolicy !== "open" && config.allowFrom.length === 0)
  ) {
    return false;
  }
  const routed =
    agentId === resolveVoiceCallAgentId(config, cfg) ||
    Object.values(config.numbers).some(
      (route) => route.agentId && normalizeAgentId(route.agentId) === agentId,
    );
  if (!routed) {
    return false;
  }
  const { capabilities } = await resolveCallRealtimeProvider(cfg, agentId, realtime);
  const { resolveVoiceCallSessionPolicy } = await import("./src/realtime-call-control.js");
  return resolveVoiceCallSessionPolicy(cfg, agentId, realtime, capabilities, false).canConsult;
}
