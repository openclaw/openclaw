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
      : index !== undefined && delivery.mediaRoutes?.length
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
  parts: readonly FollowupReplyPart[],
  blocks: readonly FollowupStreamedPart[],
  target: SourceDeliveryTarget,
  streamedOnly: boolean,
  fallback: boolean,
) {
  const matched = new Set<FollowupStreamedPart>();
  const remainders = parts.map(({ delivery }) =>
    delivery?.status === "pending" ? delivery.captionRemainder : undefined,
  );
  const last = blocks.at(-1);
  if (!last) {
    return { missing: parts.map((part, i) => remainders[i] ?? part.text), matched };
  }
  const start = last.assistantMessageStartIndex ?? last.assistantMessageIndex;
  const spans = parts.map(({ text }) => text.match(/\s*\S/gu) ?? []);
  const chars: string[] = spans.flat();
  const boundaries: number[] = [];
  let position = 0;
  for (const span of spans) {
    boundaries.push(position);
    position += span.length;
  }
  let offset = 0;
  let limitToMatched = streamedOnly;
  for (const block of blocks) {
    if (start !== undefined && (block.assistantMessageIndex ?? -1) < start) {
      continue;
    }
    const source =
      typeof block.sourceText === "string"
        ? block.sourceText.replace(/\s+/gu, "")
        : block.sourceText;
    const approved = approvedCaption(block);
    const matches = (value: typeof source, from: number) => {
      const end = from + (typeof value === "string" ? Array.from(value).length : value.length);
      const candidate = chars.slice(from, end).join("").replace(/\s+/gu, "");
      if (!fallback && (typeof value !== "string" || block.assistantMessageIndex !== undefined)) {
        const index = boundaries.findLastIndex((startAt) => startAt <= from);
        const owner = parts[index]?.assistantMessageIndex;
        const stream = block.assistantMessageIndex;
        const identified = owner !== undefined && stream !== undefined;
        const wholePart =
          from === boundaries[index] && end === (boundaries[index + 1] ?? chars.length);
        if (identified ? owner !== stream : typeof value !== "string" && !wholePart) {
          return undefined;
        }
      }
      return (
        typeof value === "string" ? candidate === value : sha256Hex(candidate) === value.digest
      )
        ? end
        : undefined;
    };
    const rewritten = approved?.replace(/\s+/gu, "");
    let end: number | undefined;
    for (const from of [offset, ...boundaries]) {
      if (from < offset) {
        continue;
      }
      const sourceEnd = matches(source, from);
      const approvedEnd = rewritten ? matches(rewritten, from) : undefined;
      end = sourceEnd === undefined ? approvedEnd : Math.max(sourceEnd, approvedEnd ?? 0);
      if (end !== undefined) {
        offset = from;
        break;
      }
    }
    if (end === undefined) {
      if (fallback && (block.delivery?.status === "rejected" || block.approvedText === "")) {
        limitToMatched = true;
      }
      continue;
    }
    if (end > offset) {
      matched.add(block);
    }
    if (replyPartOutcome(block.delivery, target)) {
      chars.fill("", offset, end);
    } else if (end > offset && approved !== undefined) {
      const leading = chars[offset]?.match(/^\s*/u)?.[0] ?? "";
      chars[offset] = leading + approved;
      chars.fill("", offset + 1, end);
    }
    offset = end;
  }
  const missing = boundaries.map((from, index) => {
    const remainder = remainders[index];
    const end = limitToMatched ? offset : (boundaries[index + 1] ?? chars.length);
    if (remainder !== undefined) {
      const text = parts[index]!.text;
      if (!text.endsWith(remainder)) {
        return remainder;
      }
      const length = Array.from(remainder.replace(/\s+/gu, "")).length;
      return chars
        .slice(end - length, end)
        .join("")
        .trim();
    }
    return chars.slice(from, end).join("").trim();
  });
  return { missing, matched };
}

function resolveSelfReplyParts(
  answer: string,
  retained: FollowupReply | undefined,
  target: SourceDeliveryTarget,
): readonly FollowupReplyPart[] {
  const finals = retained?.finalParts ?? [];
  const blocks = retained?.streamedParts ?? [];
  const reply = splitMediaFromOutput(answer.trim());
  if (!blocks.length && !finals.length) {
    return [reply];
  }
  const parts: FollowupReplyPart[] = [...finals];
  if (!parts.length) {
    const replaced = new Set(
      blocks
        .flatMap((block) => [...(block.sourceMediaUrls ?? []), ...block.mediaUrls])
        .map(normalizeMediaReferenceForComparison),
    );
    parts.push({
      ...reply,
      mediaUrls: reply.mediaUrls?.filter(
        (url) => !replaced.has(normalizeMediaReferenceForComparison(url)),
      ),
    });
  }
  const streamedOnly =
    blocks.length > 0 &&
    finals.length > 0 &&
    !finals.some((part) => part.text || part.delivery?.status === "rejected");
  const rejectedFinals = parts.flatMap((part) =>
    part.rejectedTextDigest ? [part.rejectedTextDigest] : [],
  );
  const textBlocks = rejectedFinals.length
    ? blocks.filter((block) => {
        if (block.delivery?.status !== "rejected" || typeof block.sourceText === "string") {
          return true;
        }
        const index = rejectedFinals.indexOf(block.sourceText.digest);
        if (index < 0) {
          return true;
        }
        rejectedFinals.splice(index, 1);
        return false;
      })
    : blocks;
  const { missing, matched } = remainingStreamText(
    streamedOnly ? [{ text: reply.text }] : parts,
    textBlocks,
    target,
    streamedOnly,
    !finals.length || streamedOnly,
  );
  const listed = new Map<string, ({ url: string; covered: boolean } | undefined)[]>();
  const finalFiles = parts.map((part) =>
    part.mediaUrls?.map((url, index) => {
      const outcome = replyPartOutcome(part.delivery, target, index);
      const key = normalizeMediaReferenceForComparison(url);
      const files = listed.get(key) ?? [];
      const occurrence =
        outcome === "rejected" ? undefined : { url, covered: outcome === "covered" };
      files.push(occurrence);
      listed.set(key, files);
      return occurrence;
    }),
  );
  const extra: FollowupReplyPart[] = [];
  for (const block of blocks) {
    const mediaUrls = block.mediaUrls.filter((url, index) => {
      const outcome = replyPartOutcome(block.delivery, target, index);
      const occurrence = listed.get(normalizeMediaReferenceForComparison(url))?.shift();
      if (outcome === "rejected") {
        return false;
      }
      if (occurrence) {
        occurrence.covered ||= outcome === "covered";
        return false;
      }
      return outcome !== "covered";
    });
    const caption =
      block.mediaUrls.length && !matched.has(block) && !replyPartOutcome(block.delivery, target)
        ? (approvedCaption(block) ?? (typeof block.sourceText === "string" ? block.sourceText : ""))
        : "";
    if (mediaUrls.length || caption) {
      extra.push({ text: caption, mediaUrls, audioAsVoice: block.audioAsVoice });
    }
  }
  const outstanding: FollowupReplyPart[] = parts.map(({ text, delivery, audioAsVoice }, index) => ({
    text: replyPartOutcome(delivery, target) || !text ? "" : (missing[index] ?? ""),
    mediaUrls: finalFiles[index]?.flatMap((item) => (item && !item.covered ? [item.url] : [])),
    audioAsVoice,
  }));
  outstanding.push(...extra);
  if (streamedOnly && missing[0]) {
    outstanding.unshift({ text: missing[0] });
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
