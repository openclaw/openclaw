import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  type ReplyPayload,
} from "../../auto-reply/reply-payload.js";
import {
  hasAskUserPayload,
  hasExecApprovalPayload,
  hasExecApprovalUnavailablePayload,
} from "../../auto-reply/reply/dispatch-from-config.payloads.js";
import type {
  QueuedFollowupReplyBatch,
  QueuedFollowupReplyDelivery,
} from "../../auto-reply/reply/queue/types.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { isMediaBearingPayload } from "./chat-assistant-content.js";
import type { GatewayRequestContext } from "./types.js";

type TerminalDisposition = "pending" | "deliver" | "delivering" | "drop" | "settled";
type DropReason =
  | "non-webchat-origin"
  | "origin-mismatch"
  | "terminal-not-recorded"
  | "already-settled"
  | "delivery-in-flight"
  | "no-visible-content"
  | "delivery-failed";

export function createChatSendLateFollowupDisposition(params: {
  runId: string;
  retainSourceIdentity?: boolean;
  originatingChannel: string;
  logGateway: GatewayRequestContext["logGateway"];
  onTerminalDrop?: (
    completion: Exclude<QueuedFollowupReplyBatch["completion"], { kind: "progress" }>,
  ) => void | Promise<void>;
  deliver: (params: {
    runId: string;
    clientRunId: string;
    payloads: ReplyPayload[];
    completion: QueuedFollowupReplyBatch["completion"];
    isCurrent: () => boolean;
  }) => Promise<{ kind: "delivered" } | { kind: "dropped"; reason: "no-visible-content" }>;
}): {
  recordQueued: () => void;
  deliver: QueuedFollowupReplyDelivery & {
    ownsCompletion: (originatingChannel: string | undefined) => boolean;
    createSourceRetry: () => QueuedFollowupReplyDelivery;
  };
} {
  let terminal: TerminalDisposition = "pending";
  const progressPayloads: ReplyPayload[] = [];
  const recordDrop = async (batch: QueuedFollowupReplyBatch, reason: DropReason, settle = true) => {
    if (settle && batch.completion.kind !== "progress") {
      terminal = "settled";
      if (reason === "non-webchat-origin" || reason === "origin-mismatch") {
        await params.onTerminalDrop?.(batch.completion);
      }
    }
    params.logGateway.info("webchat late reply disposition", {
      runId: params.runId,
      followupRunId: batch.runId,
      outcome: "late-and-dropped",
      reason,
    });
  };
  return {
    recordQueued: () => {
      if (terminal === "pending") {
        terminal = isInternalMessageChannel(params.originatingChannel) ? "deliver" : "drop";
      }
    },
    deliver: Object.assign(
      async (batch: QueuedFollowupReplyBatch) => {
        if (terminal === "delivering") {
          return recordDrop(batch, "delivery-in-flight", false);
        }
        if (terminal !== "deliver") {
          return recordDrop(
            batch,
            terminal === "pending"
              ? "terminal-not-recorded"
              : terminal === "drop"
                ? "non-webchat-origin"
                : "already-settled",
          );
        }
        if (!isInternalMessageChannel(batch.originatingChannel)) {
          return recordDrop(batch, "origin-mismatch");
        }
        if (batch.completion.kind === "progress") {
          const payloads = batch.completion.toolResult
            ? batch.payloads.flatMap((payload) =>
                hasAskUserPayload(payload) ||
                hasExecApprovalPayload(payload) ||
                hasExecApprovalUnavailablePayload(payload)
                  ? [payload]
                  : isMediaBearingPayload(payload)
                    ? [copyReplyPayloadMetadata(payload, { ...payload, text: undefined })]
                    : [],
              )
            : batch.payloads;
          if (payloads.length === 0) {
            return;
          }
          progressPayloads.push(
            ...payloads.filter(
              (payload) => getReplyPayloadMetadata(payload)?.queueAdmissionNotice !== "queued",
            ),
          );
          await params.deliver({
            ...batch,
            payloads,
            clientRunId: params.retainSourceIdentity === false ? batch.runId : params.runId,
            isCurrent: () => terminal === "deliver",
          });
          return;
        }
        terminal = "delivering";
        try {
          const result = await params.deliver({
            ...batch,
            clientRunId: params.retainSourceIdentity === false ? batch.runId : params.runId,
            payloads: [...progressPayloads, ...batch.payloads],
            isCurrent: () => terminal === "delivering",
          });
          if (result.kind === "dropped") {
            return recordDrop(batch, result.reason);
          }
          terminal = "settled";
        } catch (error) {
          await recordDrop(batch, "delivery-failed");
          throw error;
        } finally {
          progressPayloads.length = 0;
        }
      },
      {
        ownsCompletion: (originatingChannel: string | undefined) =>
          terminal === "deliver" && isInternalMessageChannel(originatingChannel),
        createSourceRetry: () => {
          if (terminal === "delivering" || terminal === "settled") {
            throw new Error("Queued source reply no longer owns recovery delivery");
          }
          if (terminal === "pending") {
            terminal = "settled";
          }
          const retry = createChatSendLateFollowupDisposition({
            ...params,
            retainSourceIdentity: false,
            onTerminalDrop: undefined,
          });
          retry.recordQueued();
          return retry.deliver;
        },
      },
    ),
  };
}
