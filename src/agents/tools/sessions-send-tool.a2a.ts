import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { HEARTBEAT_TOKEN } from "../../auto-reply/tokens.js";
import { bindInProcessSessionDeliveryGeneration } from "../../gateway/in-process-session-delivery.js";
import type { TrustedAgentToolCaller } from "../../gateway/server-methods/client-types.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { sourceDeliveryTargetsMatch } from "../../infra/outbound/source-delivery-plan.js";
import type { SourceDeliveryTarget } from "../../infra/outbound/source-delivery-plan.types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { normalizeMediaReferenceForComparison } from "../../media/media-reference-comparison.js";
import { splitMediaFromOutput } from "../../media/parse.js";
import { stringifyRouteThreadId } from "../../plugin-sdk/channel-route.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import type { ChatRef } from "../../sessions/chat-ref.js";
import { parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import { formatSessionsSendDeliveryFailureNotice } from "../../sessions/sessions-send-failure-notice.js";
import type { DeliveryContext, FinalDelivery } from "../../utils/delivery-context.types.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { isTerminalAgentWaitTimeout, waitForAgentRunReply } from "../run-wait.js";
import type {
  FollowupReply,
  FollowupReplyPart,
  FollowupStreamedPart,
} from "../subagents/completion/session-followup-completion.types.js";
import { SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION } from "../subagents/completion/subagent-completion-instructions.js";
import {
  callAgentToolGatewayRequest,
  type AgentToolGatewayRequestCaller,
} from "./in-process-gateway.js";
import { resolveSessionsSendReplyTarget } from "./sessions-delivery-target.js";
import {
  resolveSessionsSendReply,
  SESSIONS_SEND_TRUNCATION_NOTE,
} from "./sessions-send-helpers.js";
import type { AgentStepSession } from "./sessions-send-tool.types.js";

const log = createSubsystemLogger("agents/sessions-send");

function replyPartOutcome(
  delivery: FinalDelivery | undefined,
  target: SourceDeliveryTarget,
  index?: number,
): "covered" | "rejected" | undefined {
  if (!delivery) {
    return undefined;
  }
  const route =
    delivery.status === "rejected"
      ? "rejected"
      : index !== undefined && delivery.mediaRoutes
        ? delivery.mediaRoutes[index]
        : delivery.route;
  if (route === "rejected") {
    return route;
  }
  return route &&
    route.accountId === target.accountId &&
    sourceDeliveryTargetsMatch(
      { provider: route.channel, to: route.to, threadId: stringifyRouteThreadId(route.threadId) },
      target,
    )
    ? "covered"
    : undefined;
}

function approvedCaption(block: FollowupStreamedPart) {
  return (
    (block.delivery?.status === "pending" ? block.delivery.captionRemainder : undefined) ??
    block.approvedText
  );
}

function remainingStreamText(
  text: string,
  blocks: readonly FollowupStreamedPart[],
  target: SourceDeliveryTarget,
  streamedOnly: boolean,
) {
  const last = blocks.at(-1);
  if (!last || !text) {
    return streamedOnly ? "" : text;
  }
  const start = last.assistantMessageStartIndex ?? last.assistantMessageIndex;
  const chars: string[] = text.match(/\s*\S/gu) ?? [];
  let offset = 0;
  for (const block of blocks) {
    if (start !== undefined && (block.assistantMessageIndex ?? -1) < start) {
      continue;
    }
    const source =
      typeof block.sourceText === "string"
        ? block.sourceText.replace(/\s+/gu, "")
        : block.sourceText;
    const end = offset + (typeof source === "string" ? Array.from(source).length : source.length);
    const candidate = chars.slice(offset, end).join("").replace(/\s+/gu, "");
    if (
      typeof source === "string" ? candidate !== source : sha256Hex(candidate) !== source.digest
    ) {
      if (block.delivery?.status === "rejected" || block.approvedText === "") {
        return "";
      }
      continue;
    }
    const approved = approvedCaption(block);
    if (replyPartOutcome(block.delivery, target)) {
      chars.fill("", offset, end);
    } else if (end > offset && approved !== undefined) {
      const leading = chars[offset]?.match(/^\s*/u)?.[0] ?? "";
      chars[offset] = leading + approved;
      chars.fill("", offset + 1, end);
    }
    offset = end;
  }
  return (streamedOnly ? chars.slice(0, offset) : chars).join("").trim();
}

function resolveSelfReplyParts(
  text: string,
  retained: FollowupReply | undefined,
  target: SourceDeliveryTarget,
): readonly FollowupReplyPart[] {
  const finals = retained?.finalParts ?? [];
  const blocks = retained?.streamedParts ?? [];
  const reply = splitMediaFromOutput(text.trim());
  if (!blocks.length && !finals.length) {
    return [reply];
  }
  const parts: FollowupReplyPart[] = finals.length ? [...finals] : [reply];
  const listed = new Set(
    parts
      .flatMap(
        (part) =>
          part.mediaUrls?.filter(
            (_, i) => replyPartOutcome(part.delivery, target, i) !== "rejected",
          ) ?? [],
      )
      .map(normalizeMediaReferenceForComparison),
  );
  const covered = new Set<string>();
  for (const block of blocks) {
    const mediaUrls = block.mediaUrls.filter((url, index) => {
      const key = normalizeMediaReferenceForComparison(url);
      const outcome = replyPartOutcome(block.delivery, target, index);
      if (outcome) {
        if (outcome === "covered" || !finals.length) {
          covered.add(key);
        }
        return false;
      }
      if (listed.has(key)) {
        return false;
      }
      listed.add(key);
      return true;
    });
    const caption =
      (block.sourceText === "" || !reply.text) &&
      block.mediaUrls.length &&
      !replyPartOutcome(block.delivery, target)
        ? (approvedCaption(block) ?? "")
        : "";
    if (mediaUrls.length || caption) {
      parts.push({ text: caption, mediaUrls, audioAsVoice: block.audioAsVoice });
    }
  }
  const streamedOnly =
    finals.length > 0 && !finals.some((part) => part.text || part.delivery?.status === "rejected");
  const missing = remainingStreamText(reply.text, blocks, target, streamedOnly);
  const original = reply.text.replace(/\s+/gu, "");
  const outstanding = parts.map(({ text: caption, mediaUrls, audioAsVoice, delivery }) => ({
    text: replyPartOutcome(delivery, target)
      ? ""
      : caption &&
          delivery?.status === "pending" &&
          "captionRemainder" in delivery &&
          typeof delivery.captionRemainder === "string"
        ? delivery.captionRemainder
        : blocks.length && caption.replace(/\s+/gu, "") === original
          ? missing
          : caption,
    mediaUrls: mediaUrls?.filter(
      (url, i) =>
        !replyPartOutcome(delivery, target, i) &&
        !covered.has(normalizeMediaReferenceForComparison(url)),
    ),
    audioAsVoice,
  }));
  if (streamedOnly && missing) {
    return [{ text: missing }, ...outstanding];
  }
  return outstanding;
}

export async function runSessionsSendA2AFlow(params: {
  callGateway?: AgentToolGatewayRequestCaller;
  targetSessionKey: string;
  targetAgentId: string;
  displayKey: string;
  runId: string;
  replyTimeoutMs: number;
  replyMode?: "self" | "one-way";
  requesterSessionKey?: string;
  requesterAgentId?: string;
  requesterSession?: AgentStepSession;
  requesterDeliveryGeneration?: ChatRef;
  requesterOrigin?: DeliveryContext;
  requester?: TrustedAgentToolCaller;
  requesterChannel?: string;
  reply?: FollowupReply;
  notifyRequesterOnWaitFailure?: boolean;
  deliverRequesterReply?: (reply: { message: string; extraSystemPrompt?: string }) => Promise<void>;
}) {
  const gatewayCall = params.callGateway ?? callAgentToolGatewayRequest;
  const deliverRequesterReply = params.deliverRequesterReply;
  try {
    const wait =
      params.reply ??
      (await waitForAgentRunReply({
        runId: params.runId,
        timeoutMs: Math.min(params.replyTimeoutMs, 60_000),
        callGateway: gatewayCall,
        untilTerminal: true,
      }));
    const requesterAgentId =
      params.requesterAgentId ?? parseAgentSessionKey(params.requesterSessionKey)?.agentId;
    const sameSessionSourceReply = Boolean(
      params.requesterSessionKey &&
      params.requesterSessionKey === params.targetSessionKey &&
      requesterAgentId &&
      params.targetAgentId &&
      normalizeAgentId(requesterAgentId) === normalizeAgentId(params.targetAgentId),
    );
    let reply: string | undefined;
    let replyTruncated = false;
    let failure = false;
    if (wait.status !== "ok") {
      if (
        params.notifyRequesterOnWaitFailure !== true ||
        !(
          (wait.status === "error" && !wait.retryableTransportError) ||
          isTerminalAgentWaitTimeout(wait)
        )
      ) {
        return;
      }
      failure = true;
      reply = formatSessionsSendDeliveryFailureNotice({
        displayKey: params.displayKey,
        error: wait.error,
        sourceReplyDelivered: wait.sourceReplyDelivered,
      });
    } else if (
      sameSessionSourceReply &&
      wait.terminalReply?.disposition === "empty" &&
      !wait.terminalReply.code &&
      (params.reply?.finalParts?.some((part) => part.mediaUrls?.length) ||
        params.reply?.streamedParts?.some((part) => part.mediaUrls.length))
    ) {
      reply = "";
    } else {
      if (wait.terminalReply?.disposition !== "visible") {
        return;
      }
      ({ replyText: reply, replyTruncated = false } = await resolveSessionsSendReply(wait, {
        runId: params.runId,
        sessionKey: params.targetSessionKey,
        agentId: params.targetAgentId,
        callGateway: gatewayCall,
      }));
      if (!reply?.trim() || reply.trim() === HEARTBEAT_TOKEN) {
        return;
      }
    }

    if (sameSessionSourceReply) {
      if (wait.sourceReplyDelivered && !failure) {
        return;
      }
      const sourceOrigin = params.requesterOrigin;
      const sourceTarget =
        sourceOrigin?.channel && sourceOrigin.to && !isInternalMessageChannel(sourceOrigin.channel)
          ? {
              channel: sourceOrigin.channel,
              to: sourceOrigin.to,
              accountId: sourceOrigin.accountId,
              threadId: stringifyRouteThreadId(sourceOrigin.threadId),
            }
          : undefined;
      const resolvedTarget = sourceTarget
        ? undefined
        : await resolveSessionsSendReplyTarget({
            sessionKey: params.targetSessionKey,
            displayKey: params.displayKey,
            callGateway: gatewayCall,
            agentId: params.targetAgentId,
          });
      const deliveryTarget = sourceTarget ?? resolvedTarget;
      const canDeliverSourceReply =
        deliveryTarget &&
        (sourceTarget ||
          !params.requesterChannel ||
          params.requesterChannel === deliveryTarget.channel);
      if (!canDeliverSourceReply) {
        return;
      }
      const key = `sessions-send:${params.runId}`;
      const parts = resolveSelfReplyParts(
        reply,
        failure ? undefined : params.reply,
        deliveryTarget,
      );
      for (const [index, { text: message, mediaUrls, audioAsVoice }] of parts.entries()) {
        if (!message && !mediaUrls?.length) {
          continue;
        }
        if (!params.requesterDeliveryGeneration) {
          log.warn(
            "sessions_send reply skipped because its original session generation is unavailable",
            { runId: params.runId },
          );
          return;
        }
        try {
          await gatewayCall({
            method: "send",
            params: bindInProcessSessionDeliveryGeneration(
              {
                to: deliveryTarget.to,
                message,
                ...(mediaUrls?.length ? { mediaUrls } : {}),
                agentId: params.targetAgentId,
                ...(audioAsVoice ? { asVoice: true } : {}),
                channel: deliveryTarget.channel,
                accountId: deliveryTarget.accountId,
                threadId: deliveryTarget.threadId,
                idempotencyKey: parts.length === 1 ? key : `${key}:part:${index}`,
              },
              params.requesterDeliveryGeneration,
            ),
            timeoutMs: 10_000,
          });
        } catch (err) {
          log.warn("sessions_send source reply delivery failed", {
            runId: params.runId,
            channel: deliveryTarget.channel,
            to: deliveryTarget.to,
            error: formatErrorMessage(err),
          });
        }
      }
      return;
    }

    if (deliverRequesterReply) {
      await deliverRequesterReply(
        failure
          ? { message: reply }
          : {
              message: reply,
              extraSystemPrompt: `A child session returned the result of your earlier sessions_send request. ${SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION} This result is delivered once; your response will not be sent back to the child.${replyTruncated ? ` ${SESSIONS_SEND_TRUNCATION_NOTE}` : ""}`,
            },
      );
    }
  } catch (err) {
    if (deliverRequesterReply) {
      throw err;
    }
    log.warn("sessions_send reply flow failed", {
      runId: params.runId,
      error: formatErrorMessage(err),
    });
  }
}
