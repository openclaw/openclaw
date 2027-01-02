import { readQueuedChatInputAdmission } from "./queued-chat-input-admission.js";
import type { GatewayClient } from "./server-methods/client-types.js";

const AGENT_SESSION_RESET_COMMAND_RE = /^\/(new|reset)(?:\s+([\s\S]*))?$/i;

export function matchAgentSessionResetCommand(
  message: unknown,
  runId: unknown,
  client?: Pick<GatewayClient, "internal"> | null,
): RegExpMatchArray | null {
  if (
    typeof message !== "string" ||
    client?.internal?.agentToolCaller?.workerMessageOwner ||
    (typeof runId === "string" && readQueuedChatInputAdmission(runId)?.recoverQueuedInput)
  ) {
    return null;
  }
  return message.match(AGENT_SESSION_RESET_COMMAND_RE);
}
