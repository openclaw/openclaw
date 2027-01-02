import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import type { DeliveryQueueCompletionRetention } from "../delivery-queue-sqlite.types.js";
import { isOrdinaryFinalText } from "./delivery-queue-recovery-policy.js";
import { findDeliveryIntentOwner, loadPendingDelivery } from "./delivery-queue-storage.js";

export const AGENT_REPLY_DELIVERY_RETENTION = {
  idPrefix: "agent-reply:v1:",
  maxAgeMs: 24 * 60 * 60_000,
  maxEntries: 2_000,
} as const satisfies DeliveryQueueCompletionRetention;

type AgentReplySource = {
  agentId: string;
  sessionId: string;
  sessionKey: string;
  runId: string;
};

export function resolveAgentReplyDeliveryIds(source: AgentReplySource) {
  const { agentId, sessionId, sessionKey, runId } = source;
  const key = JSON.stringify([normalizeAgentId(agentId), sessionKey, sessionId, runId]);
  const resendable = `${AGENT_REPLY_DELIVERY_RETENTION.idPrefix}${sha256Hex(key)}`;
  return { resendable, recorded: `${resendable}:recorded`, resend: `${resendable}:resend` };
}

export function createAgentReplyDeliveryId(
  source: AgentReplySource,
  payloads: readonly ReplyPayload[],
  sentByTool: {
    didDeliverSourceReplyViaMessageTool?: boolean;
    messagingToolSentTexts?: string[];
    messagingToolSentMediaUrls?: string[];
    messagingToolSentTargets?: readonly unknown[];
  },
): string {
  const ids = resolveAgentReplyDeliveryIds(source);
  const toolSent =
    sentByTool.didDeliverSourceReplyViaMessageTool ||
    sentByTool.messagingToolSentTexts?.length ||
    sentByTool.messagingToolSentMediaUrls?.length ||
    sentByTool.messagingToolSentTargets?.length;
  return isOrdinaryFinalText(payloads) && !toolSent ? ids.resendable : ids.recorded;
}

export async function readAgentReplyDelivery(
  source: AgentReplySource,
): Promise<"none" | "pending" | "started" | "sent" | "unproven"> {
  for (const id of Object.values(resolveAgentReplyDeliveryIds(source))) {
    const owner = await findDeliveryIntentOwner(id);
    if (!owner || owner.namespace === "preparing") {
      continue;
    }
    if (owner.status !== "pending") {
      return owner.status === "completed" ? "sent" : "unproven";
    }
    const pending = await loadPendingDelivery(id);
    if (pending?.recoveryState === "unknown_after_send") {
      return "unproven";
    }
    return pending?.recoveryState === "send_attempt_started" ? "started" : "pending";
  }
  return "none";
}
