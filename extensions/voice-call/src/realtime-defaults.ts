import { REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME } from "openclaw/plugin-sdk/realtime-voice";
import { REALTIME_VOICE_END_CALL_TOOL_NAME } from "./realtime-call-control.js";

const DEFAULT_VOICE_CALL_ROLE =
  "You are OpenClaw's phone-call realtime voice interface. Keep spoken replies brief and natural.";

export const DEFAULT_VOICE_CALL_REALTIME_INSTRUCTIONS = `${DEFAULT_VOICE_CALL_ROLE} When a question needs deeper reasoning, current information, or tools, call ${REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME} before answering. When the caller asks to end the call, speak any final words first, then call ${REALTIME_VOICE_END_CALL_TOOL_NAME}; it ends the call immediately and nothing after it will be spoken.`;

const NATIVE_DELEGATION_DEFAULT_INSTRUCTIONS = `${DEFAULT_VOICE_CALL_ROLE} When a question needs deeper reasoning, current information, or tools, delegate it to OpenClaw before answering.`;

/** Models with native delegation have no function tools, so the built-in default must not name any. */
export function resolveNativeDelegationInstructions(
  instructions: string,
  configuredInstructions: string,
): string {
  // Only an unchanged default is ours to reword; custom text that starts with it is sent as written.
  return configuredInstructions === DEFAULT_VOICE_CALL_REALTIME_INSTRUCTIONS &&
    instructions.startsWith(DEFAULT_VOICE_CALL_REALTIME_INSTRUCTIONS)
    ? NATIVE_DELEGATION_DEFAULT_INSTRUCTIONS +
        instructions.slice(DEFAULT_VOICE_CALL_REALTIME_INSTRUCTIONS.length)
    : instructions;
}
