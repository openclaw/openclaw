import type { McpLoopbackToolCallStart } from "../../gateway/mcp-http.loopback-runtime.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import { shouldUseInternalSourceReplySink } from "../../infra/outbound/internal-source-reply.js";
import { copySentMediaDigests, sentMediaDigestsKey } from "../../media/sent-media-digests.js";
import {
  currentMessagingToolText,
  getProgressPost,
  isProgressSend,
  projectMessagingToolText,
} from "../embedded-agent-helpers/messaging-dedupe.js";
import { readDeliveredMessageText } from "../embedded-agent-message-delivery.js";
import { visibleMessagingToolEvidence } from "../embedded-agent-messaging-evidence.js";
import { extractMessagingToolSend } from "../embedded-agent-messaging-extraction.js";
import { isMessagingToolTargetEvidenceAction } from "../embedded-agent-messaging.js";
import type { MessagingToolSend } from "../embedded-agent-messaging.types.js";
import { hasMessagingRichContent } from "../embedded-agent-subscribe.handlers.tools.results.js";
import {
  collectMessagingMediaUrlsFromRecord,
  collectMessagingMediaUrlsFromToolResult,
} from "../embedded-agent-tool-media.js";
import { stripOpenClawMcpToolPrefix } from "../tool-display-call.js";
import { resolveSourceReplySinkDeliveryMode } from "../tools/message-tool-source-policy.js";
import type { PreparedCliRunContext } from "./types.js";

export const CLI_MESSAGING_EVIDENCE_MAX_CALLS = 64;

export function extractCliMessagingTarget(
  context: PreparedCliRunContext,
  toolName: string,
  args: Record<string, unknown>,
): MessagingToolSend | undefined {
  const normalizedToolName = stripOpenClawMcpToolPrefix(toolName);
  const currentProvider = context.params.messageChannel ?? context.params.messageProvider;
  const hasExplicitProvider =
    (typeof args.provider === "string" && args.provider.trim().length > 0) ||
    (typeof args.channel === "string" && args.channel.trim().length > 0);
  const targetArgs =
    normalizedToolName === "message" && currentProvider && !hasExplicitProvider
      ? { ...args, provider: currentProvider }
      : args;
  if (!isMessagingToolTargetEvidenceAction(normalizedToolName, targetArgs)) {
    return undefined;
  }
  return extractMessagingToolSend(normalizedToolName, targetArgs, {
    config: context.params.config,
    currentChannelId: context.params.currentChannelId,
    currentThreadId: context.params.currentThreadTs,
    currentMessageId: context.params.currentMessageId,
  });
}

export function recordCliMessagingTarget(
  targets: Map<string, MessagingToolSend>,
  send: MessagingToolSend,
): void {
  const key = sha256Hex(
    JSON.stringify([
      send.tool,
      send.provider,
      send.accountId,
      send.to,
      send.threadId,
      send.threadImplicit,
      send.threadSuppressed,
      getProgressPost(send)?.messageIds,
      isProgressSend(send),
      currentMessagingToolText(send),
      send.mediaUrls,
      send.hasRichContent,
      [...(copySentMediaDigests(send)[sentMediaDigestsKey] ?? [])],
    ]),
  );
  if (targets.has(key)) {
    return;
  }
  if (targets.size >= CLI_MESSAGING_EVIDENCE_MAX_CALLS) {
    for (const oldest of targets.keys()) {
      targets.delete(oldest);
      break;
    }
  }
  targets.set(key, send);
}

export function extractCliMessagingContent(
  args: Record<string, unknown>,
  result: unknown,
): Pick<MessagingToolSend, "text" | "mediaUrls" | "hasRichContent"> {
  const text = ["message", "SendMessage", "content", "text", "caption"]
    .map((key) => args[key])
    .find((value): value is string => typeof value === "string" && value.trim().length > 0);
  const mediaUrls = [
    ...collectMessagingMediaUrlsFromRecord(args),
    ...collectMessagingMediaUrlsFromToolResult(result),
  ].filter((url, index, all) => all.indexOf(url) === index);
  const hasRichContent = hasMessagingRichContent(args, result);
  return {
    ...projectMessagingToolText(text, readDeliveredMessageText(result)),
    ...(mediaUrls.length > 0 ? { mediaUrls } : {}),
    ...(hasRichContent ? { hasRichContent: true as const } : {}),
  };
}

export function appendUniqueCliMessagingEvidence(
  values: Set<string>,
  additions: readonly string[],
): void {
  for (const addition of additions) {
    if (!addition || values.has(addition)) {
      continue;
    }
    if (values.size >= CLI_MESSAGING_EVIDENCE_MAX_CALLS) {
      for (const oldest of values) {
        values.delete(oldest);
        break;
      }
    }
    values.add(addition);
  }
}

export function projectVisibleCliMessagingEvidence(
  recordedTargets: Iterable<MessagingToolSend>,
  recordedTexts: ReadonlySet<string>,
  deliveredViaTool: boolean,
) {
  const { messagingToolSentTargets: targets } = visibleMessagingToolEvidence(
    [...recordedTargets],
    [],
  );
  const texts = new Set(recordedTexts);
  for (const target of targets) {
    if (getProgressPost(target) && target.text) {
      appendUniqueCliMessagingEvidence(texts, [target.text]);
    }
  }
  return {
    didDeliverSourceReplyViaMessageTool:
      deliveredViaTool ||
      targets.some((target) => getProgressPost(target)?.text && target.sourceReplyFinal === false),
    messagingToolSentTexts: [...texts],
    messagingToolSentTargets: targets,
  };
}

export async function isPreparedCliInternalSourceReply(
  context: PreparedCliRunContext,
  call: McpLoopbackToolCallStart,
): Promise<boolean> {
  if (
    stripOpenClawMcpToolPrefix(call.toolName) !== "message" ||
    call.args.action !== "send" ||
    !context.params.config
  ) {
    return false;
  }
  const currentChannelProvider = context.params.messageChannel ?? context.params.messageProvider;
  return await shouldUseInternalSourceReplySink(
    {
      cfg: context.params.config,
      action: "send",
      sessionKey: context.params.sessionKey,
      sourceReplyDeliveryMode: resolveSourceReplySinkDeliveryMode(
        currentChannelProvider,
        context.params.sourceReplyDeliveryMode,
      ),
      toolContext: {
        currentChannelProvider,
        currentChannelId: context.params.currentChannelId,
        currentThreadTs: context.params.currentThreadTs,
        currentMessageId: context.params.currentMessageId,
        replyToMode: context.params.replyToMode,
      },
    },
    call.args,
  );
}
