import { sha256Base64Url } from "../../infra/crypto-digest.js";

export function resolveSessionsSendRunId(
  turnRunId: string | undefined,
  toolCallId: string,
): string | undefined {
  const callId = toolCallId.startsWith("tool_call:")
    ? /^tool_call:([^:]+):sessions_send:\d+$/u.exec(toolCallId)?.[1]
    : toolCallId.replace(/[^A-Za-z0-9_.:-]+/g, "_").slice(0, 120);
  return turnRunId && callId && callId !== "direct"
    ? `send-${sha256Base64Url(JSON.stringify([turnRunId, callId]))}`
    : undefined;
}
