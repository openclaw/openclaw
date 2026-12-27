import { readToolStringParam } from "../../agents/tools/common.js";
import type { OutboundReplyFacts } from "../../channels/message/types.js";
import type {
  ChannelId,
  ChannelThreadingAdapter,
  ChannelThreadingToolContext,
} from "../../channels/plugins/types.public.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { normalizeTargetForProvider } from "./target-normalization.js";

type ResolveAutoThreadId = NonNullable<ChannelThreadingAdapter["resolveAutoThreadId"]>;
type ResolveReplyTransport = NonNullable<ChannelThreadingAdapter["resolveReplyTransport"]>;
type MatchesToolContextTarget = NonNullable<ChannelThreadingAdapter["matchesToolContextTarget"]>;

export function normalizeTarget(channel: ChannelId, raw: string): string | undefined {
  return normalizeTargetForProvider(channel, raw) ?? raw.trim();
}

export function matchesCurrentTarget(params: {
  channel: ChannelId;
  target: string;
  toolContext?: ChannelThreadingToolContext;
  matchesToolContextTarget?: ChannelThreadingAdapter["matchesToolContextTarget"];
}): boolean {
  const { channel, target, toolContext } = params;
  if (!toolContext) {
    return false;
  }
  if (params.matchesToolContextTarget?.({ target, toolContext })) {
    return true;
  }
  const normalizedTarget = normalizeTarget(channel, target);
  return [toolContext.currentMessagingTarget, toolContext.currentChannelId].some(
    (current) => current?.trim() && normalizeTarget(channel, current) === normalizedTarget,
  );
}

function suppressesImplicitThreading(actionParams: Record<string, unknown>): boolean {
  return actionParams.topLevel === true || actionParams.threadId === null;
}

export function resolveAndApplyOutboundThreadId(
  actionParams: Record<string, unknown>,
  context: {
    cfg: OpenClawConfig;
    to: string;
    accountId?: string | null;
    toolContext?: ChannelThreadingToolContext;
    resolveAutoThreadId?: ResolveAutoThreadId;
    resolveReplyTransport?: ResolveReplyTransport;
    replyToIsExplicit?: boolean;
  },
): string | undefined {
  const threadId = readToolStringParam(actionParams, "threadId");
  if (!threadId && suppressesImplicitThreading(actionParams)) {
    return undefined;
  }
  const replyToId = readToolStringParam(actionParams, "replyTo");
  const autoResolvedThreadId = threadId
    ? undefined
    : context.resolveAutoThreadId?.({
        cfg: context.cfg,
        accountId: context.accountId,
        to: context.to,
        toolContext: context.toolContext,
        replyToId: context.replyToIsExplicit === false ? undefined : replyToId,
      });
  const resolvedThreadId = threadId ?? autoResolvedThreadId;
  if (autoResolvedThreadId && !actionParams.threadId) {
    actionParams.threadId = autoResolvedThreadId;
  }
  if (replyToId && resolvedThreadId) {
    const canonicalReplyToId = context.resolveReplyTransport?.({
      cfg: context.cfg,
      accountId: context.accountId,
      threadId: resolvedThreadId,
      replyToId,
      replyToIsExplicit: context.replyToIsExplicit,
    })?.replyToId;
    if (canonicalReplyToId && replyToId !== canonicalReplyToId) {
      actionParams.replyTo = canonicalReplyToId;
    }
  }
  return resolvedThreadId ?? undefined;
}

type OutboundReplyContext = {
  channel: ChannelId;
  toolContext?: ChannelThreadingToolContext;
  matchesToolContextTarget?: MatchesToolContextTarget;
};

function targetsCurrentChat(
  actionParams: Record<string, unknown>,
  context: OutboundReplyContext,
): boolean {
  const { channel, toolContext, matchesToolContextTarget } = context;
  const currentChannelId = toolContext?.currentChannelId?.trim();
  const currentMessagingTarget = toolContext?.currentMessagingTarget?.trim();
  if (!currentChannelId && !currentMessagingTarget) {
    return false;
  }
  const currentChannelProvider = toolContext?.currentChannelProvider?.trim();
  if (currentChannelProvider && currentChannelProvider !== channel) {
    return false;
  }
  const targets = ["target", "to", "channelId"].flatMap(
    (key) => readToolStringParam(actionParams, key)?.trim() || [],
  );
  return (
    targets.length === 0 ||
    targets.some((target) =>
      matchesCurrentTarget({ channel, target, toolContext, matchesToolContextTarget }),
    )
  );
}

export function resolveAndApplyOutboundReplyToId(
  actionParams: Record<string, unknown>,
  context: OutboundReplyContext,
): OutboundReplyFacts | undefined {
  const explicitReplyToId = readToolStringParam(actionParams, "replyTo");
  const configuredMode = context.toolContext?.replyToMode ?? "off";
  const mode = configuredMode === "batched" ? "first" : configuredMode;
  if (explicitReplyToId) {
    const hasRepliedRef = context.toolContext?.hasRepliedRef;
    if (mode === "first" && hasRepliedRef && targetsCurrentChat(actionParams, context)) {
      hasRepliedRef.value = true;
    }
    return { replyToId: explicitReplyToId, source: "explicit" };
  }
  if (suppressesImplicitThreading(actionParams) || !targetsCurrentChat(actionParams, context)) {
    return undefined;
  }
  const currentMessageId = context.toolContext?.currentMessageId;
  if (currentMessageId == null || mode === "off") {
    return undefined;
  }

  if (mode === "first") {
    const hasRepliedRef = context.toolContext?.hasRepliedRef;
    if (hasRepliedRef?.value) {
      return undefined;
    }
    if (hasRepliedRef) {
      hasRepliedRef.value = true;
    }
  }

  const resolvedReplyToId =
    typeof currentMessageId === "number" ? String(currentMessageId) : currentMessageId.trim();
  if (!resolvedReplyToId) {
    return undefined;
  }
  actionParams.replyTo = resolvedReplyToId;
  return { replyToId: resolvedReplyToId, source: "implicit", mode };
}
