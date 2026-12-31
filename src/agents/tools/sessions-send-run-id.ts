import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { sha256Base64Url } from "../../infra/crypto-digest.js";

export function resolveSessionsSendRunId(
  turnRunId: string | undefined,
  toolCallId: string,
  args: unknown,
): string | undefined {
  const callId = toolCallId.startsWith("tool_call:")
    ? /^tool_call:([^:]+):sessions_send:\d+$/u.exec(toolCallId)?.[1]
    : toolCallId.replace(/[^A-Za-z0-9_.:-]+/g, "_").slice(0, 120);
  const { sessionKey, agentId, label, message } = asOptionalRecord(args) ?? {};
  const digest = (parts: unknown[]) => sha256Base64Url(JSON.stringify(parts));
  return turnRunId && callId && callId !== "direct"
    ? `send-${digest([turnRunId, callId])}.${digest([sessionKey, agentId, label, message])}`
    : undefined;
}
