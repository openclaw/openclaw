import {
  resolveRealtimeVoiceAgentConsultTools,
  type RealtimeVoiceAgentConsultToolPolicy,
  type RealtimeVoiceTool,
} from "openclaw/plugin-sdk/realtime-voice";
import type { InternalRealtimeVoiceProviderCapabilities } from "openclaw/plugin-sdk/realtime-voice-provider";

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
    "End the current phone call immediately. Speak any final words to the caller before invoking this tool because the call ends as soon as it is invoked and no further reply will be spoken.",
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
