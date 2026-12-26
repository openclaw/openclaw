import { resolveDefaultAgentId } from "openclaw/plugin-sdk/agent-scope-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { normalizeAgentId } from "openclaw/plugin-sdk/routing";
import type { VoiceCallConfig } from "./config.js";
import { callbacksAdmitted } from "./manager/callbacks.js";
import type { CallRecord } from "./types.js";

export function resolveVoiceCallAgentId(
  config: Pick<VoiceCallConfig, "agentId">,
  coreConfig: OpenClawConfig,
): string {
  return config.agentId
    ? normalizeAgentId(config.agentId)
    : resolveDefaultAgentId(coreConfig, {
        surface: "Voice Call",
        hint: "Set plugins.entries.voice-call.config.agentId to a configured agent ID.",
      });
}

export function listVoiceCallChatReaderAgentIds(
  config: VoiceCallConfig,
  coreConfig: OpenClawConfig,
): string[] {
  let owner: string;
  try {
    owner = resolveVoiceCallAgentId(config, coreConfig);
  } catch {
    return [];
  }
  if (config.realtime.inboundConsultSessionKey) {
    return callbacksAdmitted(config) ? [owner] : [];
  }
  const routed = Object.values(config.numbers).flatMap((route) =>
    route.agentId ? [normalizeAgentId(route.agentId)] : [],
  );
  return [...new Set([owner, ...routed])];
}

export function resolveCallAgentId(call: Pick<CallRecord, "agentId">): string {
  if (!call.agentId?.trim()) {
    throw new Error(
      "Voice Call has no recorded agent owner. Start a new call and hang up any remaining call with your provider; saved history is unchanged.",
    );
  }
  return normalizeAgentId(call.agentId);
}
