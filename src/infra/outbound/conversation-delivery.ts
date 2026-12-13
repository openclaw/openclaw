/** Durable external-conversation delivery independent from local model sessions. */
import crypto from "node:crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveMessageReceiptPrimaryId } from "../../channels/message/receipt.js";
import type { ConversationAuthority } from "../../config/sessions/conversation-authority.types.js";
import {
  beginConversationDeliveryOperation,
  getConversationDeliveryOperation,
  markConversationDeliverySent,
  markConversationDeliverySuppressed,
  type ConversationDeliveryRecord,
} from "../../config/sessions/conversation-delivery-store.js";
import type {
  ConversationRecord,
  PreparedConversationRegistryScope,
} from "../../config/sessions/conversation-registry.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { OutboundHandoff } from "./deliver-contracts.js";
import { captureConversationDeliveryTarget } from "./delivery-completion.js";
import type { MessageActionResult } from "./message-action-contracts.js";
import { runMessageAction } from "./message-action-runner.js";

type ConversationDeliveryContext = {
  agentId: string;
  sourceSessionKey?: string;
  config: OpenClawConfig;
  senderIsOwner?: boolean;
};

type ConversationMessageDeliveryResult = {
  deliveryStatus: "sent" | "suppressed" | "queued" | "unknown";
  operation: ConversationDeliveryRecord;
  messageId?: string;
};

export class ConversationDeliveryRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConversationDeliveryRejectedError";
  }
}

function buildConversationDeliveryIntentId(
  agentId: string,
  operationId: string,
  roomHandoff?: true,
): string {
  // Operation ids are agent-scoped, while the delivery queue is process-global.
  // Bind both owners so equal tool-call ids cannot suppress another agent's send.
  const digest = crypto
    .createHash("sha256")
    .update(
      JSON.stringify(roomHandoff ? [agentId, operationId, "room-handoff"] : [agentId, operationId]),
    )
    .digest("hex")
    .slice(0, 32);
  return `convq_${digest}`;
}

function readMessageIdFromActionResult(
  result: Extract<MessageActionResult, { kind: "send" }>,
): string | undefined {
  const sendResult = result.sendResult?.result;
  if (sendResult && "receipt" in sendResult && sendResult.receipt) {
    const receiptId = resolveMessageReceiptPrimaryId(sendResult.receipt);
    if (receiptId) {
      return receiptId;
    }
  }
  if (sendResult && "messageId" in sendResult && typeof sendResult.messageId === "string") {
    return sendResult.messageId.trim() || undefined;
  }
  return normalizeOptionalString(asOptionalRecord(result.payload)?.messageId);
}

export function resultFromExistingOperation(
  operation: ConversationDeliveryRecord,
): ConversationMessageDeliveryResult | undefined {
  if (operation.status === "created") {
    return undefined;
  }
  if (operation.status === "rejected") {
    throw new ConversationDeliveryRejectedError(
      operation.rejectionError ?? "Conversation delivery was permanently rejected",
    );
  }
  const deliveryStatus = operation.status === "replied" ? "sent" : operation.status;
  const platformMessageId = deliveryStatus === "sent" ? operation.platformMessageId : undefined;
  const preparedMessageId =
    deliveryStatus === "sent" || deliveryStatus === "queued"
      ? operation.preparedMessageId
      : undefined;
  return {
    deliveryStatus,
    operation,
    ...(platformMessageId || preparedMessageId
      ? { messageId: platformMessageId ?? preparedMessageId }
      : {}),
  };
}

/**
 * Sends one external message after a durable operation and queue intent exist.
 * A retry with the same operation id observes prior state instead of re-sending.
 */
export async function sendGatewayConversationMessage(params: {
  scope: PreparedConversationRegistryScope & { roomHandoff?: true };
  context: ConversationDeliveryContext;
  conversation: ConversationRecord;
  message: string;
  operationId: string;
  operationKind: ConversationDeliveryRecord["operationKind"];
  operation?: ConversationDeliveryRecord;
  preparedMessageId?: string;
  routeFingerprint: string;
  authority: ConversationAuthority;
  assertCurrent: () => void;
  withDirectAdapterHandoff: OutboundHandoff;
  signal?: AbortSignal;
}): Promise<ConversationMessageDeliveryResult> {
  const scope = params.scope;
  const conversationDeliveryTarget = captureConversationDeliveryTarget(scope);
  const record =
    params.operation ??
    (
      await beginConversationDeliveryOperation(
        scope,
        {
          operationId: params.operationId,
          operationKind: params.operationKind,
          conversationRef: params.conversation.conversationRef,
          ...(params.context.sourceSessionKey
            ? { sourceSessionKey: params.context.sourceSessionKey }
            : {}),
          message: params.message,
          authority: params.authority,
          ...(params.preparedMessageId ? { preparedMessageId: params.preparedMessageId } : {}),
        },
        params.assertCurrent,
      )
    ).record;
  params.assertCurrent();
  const existing = resultFromExistingOperation(record);
  if (existing) {
    return existing;
  }

  const readAuthoritativeOperation = async () =>
    (await getConversationDeliveryOperation(scope, record.operationId)) ?? record;
  try {
    const action = await runMessageAction({
      cfg: params.context.config,
      action: "send",
      params: {
        channel: params.conversation.channel,
        to: params.conversation.target,
        message: params.message,
        ...(params.conversation.threadId ? { threadId: params.conversation.threadId } : {}),
        idempotencyKey: params.operationId,
      },
      // The registry binding is host-derived authority, not caller input. Keep it
      // outside `params` so explicit-account validation cannot reject a valid binding.
      defaultAccountId: params.conversation.accountId,
      agentId: params.context.agentId,
      sessionKey: params.context.sourceSessionKey,
      senderIsOwner: params.context.senderIsOwner,
      forceCoreDelivery: true,
      gatewayOwnedDelivery: true,
      requireQueuePersistence: true,
      deliveryIntentId: buildConversationDeliveryIntentId(
        params.context.agentId,
        record.operationId,
        scope.roomHandoff,
      ),
      deliveryCompletion: {
        kind: "conversation",
        ...(scope.roomHandoff ? { roomHandoff: true as const } : {}),
        agentId: scope.agentId,
        operationId: record.operationId,
        storePath: scope.storePath,
        routeFingerprint: params.routeFingerprint,
      },
      conversationDeliveryTarget,
      withDirectAdapterHandoff: params.withDirectAdapterHandoff,
      ...(record.preparedMessageId ? { preparedMessageId: record.preparedMessageId } : {}),
      ...(params.signal ? { abortSignal: params.signal } : {}),
    });
    if (action.kind !== "send") {
      throw new Error(`Conversation delivery returned unexpected action: ${action.kind}`);
    }
    if (action.dryRun) {
      throw new Error("Conversation delivery was only prepared; no message was sent");
    }
    if (action.handledBy !== "core" || !action.sendResult) {
      throw new Error("Conversation delivery did not return a core platform send result");
    }
    const deliveryStatus = action.sendResult.deliveryStatus;
    const operation =
      deliveryStatus === "suppressed"
        ? await markConversationDeliverySuppressed(scope, record.operationId)
        : deliveryStatus === "sent"
          ? await markConversationDeliverySent(
              scope,
              record.operationId,
              readMessageIdFromActionResult(action),
            )
          : undefined;
    // Queue settlement may already own a terminal outcome that the transition preserves.
    const completed = operation ? resultFromExistingOperation(operation) : undefined;
    if (completed) {
      return completed;
    }
    throw new Error(`Conversation delivery was not confirmed (${deliveryStatus ?? "unknown"})`);
  } catch (error) {
    // Queue settlement may have committed before the sender observed an error.
    const persisted = resultFromExistingOperation(await readAuthoritativeOperation());
    if (persisted) {
      return persisted;
    }
    // Required queue delivery cannot cross platform I/O before custody commits.
    // Pre-queue errors remain retryable; recorded custody owns stable-id dedupe.
    throw error;
  }
}
