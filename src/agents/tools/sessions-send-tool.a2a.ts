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
  if (index === undefined && delivery?.status === "pending" && delivery.pendingCaptionData) {
    return "rejected";
  }
  if (
    !delivery ||
    (index === undefined && delivery.status === "pending" && delivery.captionRemainder)
  ) {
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

function differentMessage(left?: number, right?: number) {
  return left !== undefined && right !== undefined && left !== right;
}

function remainingStreamText(
  parts: readonly FollowupReplyPart[],
  blocks: readonly FollowupStreamedPart[],
  target: SourceDeliveryTarget,
  streamedOnly: boolean,
  fallback: boolean,
) {
  const matched = new Set<FollowupStreamedPart>();
  const last = blocks.at(-1);
  const remainderOf = ({ delivery }: FollowupReplyPart) =>
    delivery?.status === "pending" ? delivery.captionRemainder : undefined;
  if (!last) {
    return { matched, missing: parts.map((part) => remainderOf(part) ?? part.text) };
  }
  const start = last.assistantMessageStartIndex ?? last.assistantMessageIndex;
  const chars: string[] = [];
  const spans = parts.map((part) => {
    const from = chars.length;
    for (const char of part.text.match(/\s*\S/gu) ?? []) {
      chars.push(char);
    }
    return {
      from,
      end: chars.length,
      owner: part.assistantMessageIndex,
      text: part.text,
      remainder: remainderOf(part),
      ranges: part.delivery?.status === "pending" ? part.delivery.captionRanges : undefined,
    };
  });
  const starts = new Set(spans.map((span) => span.from));
  let offset = 0;
  let limitToMatched = streamedOnly;
  for (const block of blocks) {
    const stream = block.assistantMessageIndex;
    if (
      start !== undefined &&
      (stream ?? -1) < start &&
      !spans.some((span) => stream !== undefined && span.owner === stream)
    ) {
      continue;
    }
    const source = block.sourceText;
    const approved = approvedCaption(block);
    const rewritten = approved?.replace(/\s+/gu, "");
    let longerWord = false;
    const matches = (value: typeof source, from: number) => {
      const end =
        from +
        (typeof value === "string" ? Array.from(value.replace(/\s+/gu, "")).length : value.length);
      if (end > chars.length) {
        return undefined;
      }
      const candidate = chars.slice(from, end).join("").trim().replace(/\s+/gu, " ");
      if (
        typeof value === "string"
          ? candidate !== value.trim().replace(/\s+/gu, " ")
          : sha256Hex(candidate) !== value.digest
      ) {
        return undefined;
      }
      if (
        end > from &&
        end < chars.length &&
        !starts.has(end) &&
        /[\p{L}\p{N}]$/u.test(candidate) &&
        /^[\p{L}\p{N}]/u.test(chars[end] ?? "")
      ) {
        if (typeof value !== "string" && from === offset) {
          longerWord = true;
        }
        return undefined;
      }
      if (!fallback) {
        for (const span of spans) {
          if (span.from >= end || span.end <= from) {
            continue;
          }
          if (differentMessage(span.owner, stream)) {
            return undefined;
          }
          if (
            typeof value !== "string" &&
            (span.owner === undefined || stream === undefined) &&
            (from !== span.from || end !== span.end)
          ) {
            return undefined;
          }
        }
      }
      return end;
    };
    const matchAt = (from: number) => {
      const originalEnd = matches(source, from);
      const approvedEnd = approved ? matches(approved, from) : undefined;
      return originalEnd === undefined ? approvedEnd : Math.max(originalEnd, approvedEnd ?? 0);
    };
    let end: number | undefined;
    const interior =
      stream !== undefined &&
      (!fallback || blocks.every((part) => part.assistantMessageIndex === stream));
    for (const span of spans) {
      if (span.end <= offset) {
        continue;
      }
      const first = Math.max(span.from, offset);
      const limit = interior && span.owner === stream && source.length ? span.end : first + 1;
      for (let pos = first; pos < limit; pos++) {
        if (
          pos !== first &&
          /[\p{L}\p{N}]$/u.test(chars[pos - 1] ?? "") &&
          /^[\p{L}\p{N}]/u.test(chars[pos] ?? "")
        ) {
          continue;
        }
        const next = matchAt(pos);
        if (next !== undefined && (pos === first || next <= span.end)) {
          offset = pos;
          end = next;
          break;
        }
      }
      if (end !== undefined) {
        break;
      }
    }
    if (end === undefined) {
      if (
        fallback &&
        !longerWord &&
        (block.delivery?.status === "rejected" || block.approvedText === "")
      ) {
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
      let begin = offset;
      if (
        block.delivery?.status === "pending" &&
        block.delivery.captionRemainder === approved &&
        rewritten &&
        typeof source === "string" &&
        source.replace(/\s+/gu, "").endsWith(rewritten) &&
        end - offset === Array.from(source.replace(/\s+/gu, "")).length
      ) {
        begin = end - Array.from(rewritten).length;
        chars.fill("", offset, begin);
      }
      if (begin === offset || chars.slice(begin, end).join("").trim() !== approved) {
        chars[begin] = (chars[begin]?.match(/^\s*/u)?.[0] ?? "") + approved;
        chars.fill("", begin + 1, end);
      }
    }
    offset = end;
  }
  const missing = spans.map(({ from, end, text, remainder, ranges }) => {
    if (ranges && remainder !== undefined) {
      const source = text.match(/\S/gu) ?? [];
      if (
        ranges.flatMap(([lo, hi]) => source.slice(lo, hi)).join("") ===
        remainder.replace(/\s+/gu, "")
      ) {
        return ranges
          .flatMap(([lo, hi]) => chars.slice(from + lo, from + hi))
          .join("")
          .trim();
      }
    }
    if (remainder !== undefined) {
      const at = text.lastIndexOf(remainder);
      if (at < 0 || (!text.endsWith(remainder) && text.indexOf(remainder) !== at)) {
        return remainder;
      }
      const count = (value: string) => Array.from(value.replace(/\s+/gu, "")).length;
      const begin = from + count(text.slice(0, at));
      return chars
        .slice(begin, begin + count(remainder))
        .join("")
        .trim();
    }
    return chars
      .slice(from, limitToMatched ? offset : end)
      .join("")
      .trim();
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
      assistantMessageIndex: blocks.at(-1)?.assistantMessageIndex,
      mediaUrls: reply.mediaUrls?.filter(
        (url) => !replaced.has(normalizeMediaReferenceForComparison(url)),
      ),
    });
  }
  const streamedOnly =
    blocks.length > 0 &&
    finals.length > 0 &&
    !finals.some((part) => part.text || part.delivery?.status === "rejected");
  const rejectedFinals = parts.filter((part) => part.rejectedTextDigest);
  const textBlocks = rejectedFinals.length
    ? blocks.filter((block) => {
        if (block.delivery?.status !== "rejected" || typeof block.sourceText === "string") {
          return true;
        }
        const { digest } = block.sourceText;
        const index = rejectedFinals.findIndex(
          (part) =>
            part.rejectedTextDigest === digest &&
            part.assistantMessageIndex === block.assistantMessageIndex,
        );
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
  const finalFiles = parts.map((part) =>
    part.mediaUrls?.map((url, index) => ({
      url,
      key: normalizeMediaReferenceForComparison(url),
      owner: part.assistantMessageIndex,
      outcome: replyPartOutcome(part.delivery, target, index),
    })),
  );
  const listed = finalFiles.flatMap((files) => files ?? []);
  const extra: FollowupReplyPart[] = [];
  for (const block of blocks) {
    const mediaUrls = block.mediaUrls.filter((url, index) => {
      const outcome = replyPartOutcome(block.delivery, target, index);
      const key = normalizeMediaReferenceForComparison(url);
      const at = listed.findIndex(
        (item) => item.key === key && !differentMessage(item.owner, block.assistantMessageIndex),
      );
      const occurrence = at < 0 ? undefined : listed.splice(at, 1)[0];
      if (!occurrence || occurrence.outcome === "rejected") {
        return !outcome;
      }
      if (outcome === "covered") {
        occurrence.outcome = outcome;
      }
      return false;
    });
    const caption =
      !matched.has(block) && !replyPartOutcome(block.delivery, target)
        ? (approvedCaption(block) ?? (typeof block.sourceText === "string" ? block.sourceText : ""))
        : "";
    if (mediaUrls.length || caption) {
      extra.push({
        text: caption,
        mediaUrls,
        audioAsVoice: block.audioAsVoice,
        assistantMessageIndex: block.assistantMessageIndex,
      });
    }
  }
  const outstanding: FollowupReplyPart[] = parts.map(
    ({ text, delivery, audioAsVoice, assistantMessageIndex }, index) => ({
      assistantMessageIndex,
      text: replyPartOutcome(delivery, target) || !text ? "" : (missing[index] ?? ""),
      mediaUrls: finalFiles[index]?.flatMap((item) => (item.outcome ? [] : [item.url])),
      audioAsVoice,
    }),
  );
  if (streamedOnly && missing[0]) {
    outstanding.unshift({
      text: missing[0],
      assistantMessageIndex: blocks.at(-1)?.assistantMessageIndex,
    });
  }
  const ordered = [...outstanding];
  for (const part of extra) {
    const owner = part.assistantMessageIndex;
    const at =
      owner === undefined
        ? undefined
        : outstanding.find(
            (next) =>
              next.assistantMessageIndex !== undefined && next.assistantMessageIndex >= owner,
          );
    ordered.splice(at ? ordered.indexOf(at) : ordered.length, 0, part);
  }
  return ordered;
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
