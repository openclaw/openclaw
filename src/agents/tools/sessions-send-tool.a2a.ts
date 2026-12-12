import { HEARTBEAT_TOKEN } from "../../auto-reply/tokens.js";
import { bindInProcessSessionDeliveryGeneration } from "../../gateway/in-process-session-delivery.js";
import type { TrustedAgentToolCaller } from "../../gateway/server-methods/client-types.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  blockReplyMessageRuns,
  blockReplySourceTextKey,
} from "../../infra/outbound/reply-payload-parts.js";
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

function shouldSkipReplyPart(
  delivery: FinalDelivery | undefined,
  target: SourceDeliveryTarget,
  index?: number,
): boolean {
  if (!delivery) {
    return false;
  }
  if (delivery.status === "rejected") {
    return true;
  }
  const route =
    index !== undefined && delivery.mediaRoutes ? delivery.mediaRoutes[index] : delivery.route;
  return (
    route === "rejected" ||
    Boolean(
      route &&
      route.accountId === target.accountId &&
      sourceDeliveryTargetsMatch(
        { provider: route.channel, to: route.to, threadId: stringifyRouteThreadId(route.threadId) },
        target,
      ),
    )
  );
}

function resolveSelfReplyParts(
  text: string,
  retained: FollowupReply | undefined,
  target: SourceDeliveryTarget,
): readonly FollowupReplyPart[] {
  const finals = retained?.finalParts ?? [];
  const blocks = retained?.streamedParts;
  if (!blocks?.length) {
    return finals.length ? finals : [splitMediaFromOutput(text.trim())];
  }

  const reply = splitMediaFromOutput(text.trim());
  const messages = new Map<number | undefined, FollowupStreamedPart[]>();
  const coveredMedia = new Set<string>();
  const sourceText = blockReplySourceTextKey(reply.text);
  let textOwed = reply.text;
  let matchedStream = false;
  for (const block of blocks) {
    const group = messages.get(block.assistantMessageIndex) ?? [];
    group.push(block);
    messages.set(block.assistantMessageIndex, group);
    for (const [index, url] of block.mediaUrls.entries()) {
      if (shouldSkipReplyPart(block.delivery, target, index)) {
        coveredMedia.add(normalizeMediaReferenceForComparison(url));
      }
    }
    if (
      shouldSkipReplyPart(block.delivery, target) &&
      blockReplySourceTextKey(block.sourceText) === sourceText
    ) {
      matchedStream = true;
      textOwed = "";
    }
  }
  for (const group of blockReplyMessageRuns(messages, blocks.at(-1)?.assistantMessageIndex)) {
    if (!textOwed) {
      break;
    }
    const joined = group.map((block) => block.sourceText).join("");
    if (blockReplySourceTextKey(joined) !== sourceText) {
      continue;
    }
    matchedStream = true;
    let offset = 0;
    textOwed = "";
    for (const block of group) {
      const start = offset;
      for (const char of block.sourceText) {
        if (/\s/u.test(char)) {
          continue;
        }
        while (/\s/u.test(reply.text.charAt(offset))) {
          offset++;
        }
        offset += char.length;
      }
      if (!shouldSkipReplyPart(block.delivery, target)) {
        textOwed += reply.text.slice(start, offset);
      } else if (textOwed && !/\s/u.test(reply.text.charAt(offset))) {
        textOwed += " ";
      }
    }
    textOwed = textOwed.trim();
    break;
  }
  const preparedText = blockReplySourceTextKey(finals.map((part) => part.text).join(""));
  const remaining = finals.map((part) => {
    const caption =
      matchedStream && blockReplySourceTextKey(part.text) === sourceText ? textOwed : part.text;
    return {
      text: shouldSkipReplyPart(part.delivery, target) ? "" : caption,
      mediaUrls: part.mediaUrls?.filter(
        (url, index) =>
          !shouldSkipReplyPart(part.delivery, target, index) &&
          !coveredMedia.has(normalizeMediaReferenceForComparison(url)),
      ),
      audioAsVoice: part.audioAsVoice,
    };
  });
  if (
    preparedText &&
    (!matchedStream ||
      preparedText === sourceText ||
      preparedText === blockReplySourceTextKey(textOwed))
  ) {
    textOwed = "";
  }
  for (const part of finals) {
    for (const url of part.mediaUrls ?? []) {
      coveredMedia.add(normalizeMediaReferenceForComparison(url));
    }
  }
  const mediaUrls = reply.mediaUrls?.filter(
    (url) => !coveredMedia.has(normalizeMediaReferenceForComparison(url)),
  );
  return textOwed || mediaUrls?.length
    ? [{ text: textOwed, mediaUrls, audioAsVoice: reply.audioAsVoice }, ...remaining]
    : remaining;
}

/**
 * Observe one accepted send's reply. A self-send posts it to its own chat; a child's
 * result goes to its requester's completion owner. Peer replies are never copied back.
 */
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

    // Self-sends deliver the original output, or its failure notice, under the captured
    // session generation.
    const requesterAgentId =
      params.requesterAgentId ?? parseAgentSessionKey(params.requesterSessionKey)?.agentId;
    const sameSessionSourceReply = Boolean(
      params.requesterSessionKey &&
      params.requesterSessionKey === params.targetSessionKey &&
      requesterAgentId &&
      params.targetAgentId &&
      normalizeAgentId(requesterAgentId) === normalizeAgentId(params.targetAgentId),
    );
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
      // Captured routes survive metadata changes; the delivery owner checks the
      // original session generation immediately before dispatch.
      const deliveryTarget = sourceTarget ?? resolvedTarget;
      const canDeliverSourceReply =
        deliveryTarget &&
        (sourceTarget ||
          !params.requesterChannel ||
          params.requesterChannel === deliveryTarget.channel);
      if (canDeliverSourceReply) {
        const key = `sessions-send:${params.runId}`;
        const parts = resolveSelfReplyParts(
          reply,
          failure ? undefined : params.reply,
          deliveryTarget,
        );
        for (const [index, part] of parts.entries()) {
          const message = shouldSkipReplyPart(part.delivery, deliveryTarget) ? "" : part.text;
          const mediaUrls = part.mediaUrls?.filter(
            (_, i) => !shouldSkipReplyPart(part.delivery, deliveryTarget, i),
          );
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
                  ...(part.audioAsVoice ? { asVoice: true } : {}),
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
