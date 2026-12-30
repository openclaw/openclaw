import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  resolveRealtimeVoiceAgentConsultTools,
  resolveRealtimeVoiceSessionPolicy,
  type RealtimeVoiceAgentConsultToolPolicy,
  type RealtimeVoiceTool,
} from "openclaw/plugin-sdk/realtime-voice";
import type { InternalRealtimeVoiceProviderCapabilities } from "openclaw/plugin-sdk/realtime-voice-provider";

export function resolveVoiceCallSessionPolicy(
  cfg: OpenClawConfig,
  agentId: string,
  realtime: { toolPolicy: RealtimeVoiceAgentConsultToolPolicy; consultPolicy: string },
  capabilities: InternalRealtimeVoiceProviderCapabilities | undefined,
  hasOpening: boolean,
) {
  const policy = resolveRealtimeVoiceSessionPolicy({
    isAgentProxy: false,
    capabilities,
    configuredToolPolicy: realtime.toolPolicy,
    configuredConsultPolicy: realtime.consultPolicy === "always" ? "always" : "auto",
    requireWakeName: undefined,
    configuredWakeNames: undefined,
    cfg,
    agentId,
  });
  const unavailableReason = realtimeConversationUnavailableReason(
    capabilities,
    hasOpening,
    policy.consultPolicy,
  );
  return {
    ...policy,
    unavailableReason,
    canConsult:
      !unavailableReason &&
      policy.toolPolicy !== "none" &&
      capabilities?.supportsAgentConsult !== false &&
      (policy.handlesAgentConsult ||
        policy.consultPolicy === "always" ||
        capabilities?.supportsToolCalls !== false),
  };
}

export function realtimeConversationUnavailableReason(
  capabilities: InternalRealtimeVoiceProviderCapabilities | undefined,
  hasOpening: boolean,
  consultPolicy: string | undefined,
): string | undefined {
  if (capabilities?.supportsPromptedSpeech === false && consultPolicy === "always") {
    return "Select a model with prompted speech for consultPolicy always, or choose auto.";
  }
  return hasOpening ? capabilities?.initialGreetingUnavailableReason : undefined;
}

export const REALTIME_VOICE_END_CALL_TOOL_NAME = "openclaw_end_call";

const REALTIME_VOICE_END_CALL_TOOL: RealtimeVoiceTool = {
  type: "function",
  name: REALTIME_VOICE_END_CALL_TOOL_NAME,
  description:
    "Request ending the current phone call after already-generated speech finishes playing. Speak any final words before invoking this tool. If playback completes, the call ends without a new reply; if playback is interrupted or cannot be confirmed, the request is cancelled and the call remains connected.",
  parameters: {
    type: "object",
    properties: {},
  },
};

export function resolveVoiceCallRealtimeTools(
  policy: RealtimeVoiceAgentConsultToolPolicy,
  customTools: RealtimeVoiceTool[] = [],
): RealtimeVoiceTool[] {
  const tools = resolveRealtimeVoiceAgentConsultTools(policy, customTools).filter(
    (tool) => tool.name !== REALTIME_VOICE_END_CALL_TOOL_NAME,
  );
  return [REALTIME_VOICE_END_CALL_TOOL, ...tools];
}
