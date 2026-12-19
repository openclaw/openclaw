import { readToolStringParam } from "../../agents/tools/common.js";
import type { OutboundReplyFacts } from "../../channels/message/types.js";
import { deliveryThreadIssue, type DeliveryChannel } from "../../channels/plugins/thread-actions.js";
import type {
  ChannelId,
  ChannelThreadingAdapter,
  ChannelThreadingToolContext,
} from "../../channels/plugins/types.public.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ResolvedActionContext } from "./message-action-contracts.js";

type ResolveReplyTransport = NonNullable<ChannelThreadingAdapter["resolveReplyTransport"]>;
type MatchesToolContextTarget = NonNullable<ChannelThreadingAdapter["matchesToolContextTarget"]>;

export function suppressesImplicitThreading(actionParams: Record<string, unknown>): boolean {
  return actionParams.topLevel === true || actionParams.threadId === null;
}

export function resolveAndApplyOutboundThreadId(
  actionParams: Record<string, unknown>,
  context: {
    cfg: OpenClawConfig;
    to: string;
    accountId?: string | null;
    toolContext?: ChannelThreadingToolContext;
    autoThreadPlugin?: DeliveryChannel;
    resolveReplyTransport?: ResolveReplyTransport;
    replyToIsExplicit?: boolean;
  },
): string | undefined {
  const threadId = readToolStringParam(actionParams, "threadId");
  if (!threadId && suppressesImplicitThreading(actionParams)) {
    return undefined;
  }
  const replyToId = readToolStringParam(actionParams, "replyTo");
  const plugin = threadId ? undefined : context.autoThreadPlugin;
  const inherited = plugin?.threading?.resolveAutoThreadId?.({
    cfg: context.cfg,
    accountId: context.accountId,
    to: context.to,
    toolContext: context.toolContext,
    replyToId: context.replyToIsExplicit === false ? undefined : replyToId,
  });
  if (plugin && inherited !== undefined) {
    // Inheritance can run after explicit input validation. Check it before
    // the resolved ID can select another account or reach a preview or send.
    const issue = deliveryThreadIssue(plugin, inherited);
    if (issue) {
      throw new Error(issue);
    }
    actionParams.threadId = inherited;
  }
  const resolvedThreadId = threadId ?? inherited;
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

export function resolveActionDeliveryThread(
  ctx: ResolvedActionContext,
  to: string,
  replyToIsExplicit?: boolean,
) {
  const { threading } = ctx.channelPlugin;
  // Retrying an empty lookup with the newly selected account could move a
  // checked parent send into a thread owned by a different account.
  return resolveAndApplyOutboundThreadId(ctx.params, {
    cfg: ctx.cfg,
    to,
    accountId: ctx.accountId,
    toolContext: ctx.input.toolContext,
    autoThreadPlugin: ctx.input.preparedThreadTarget ? undefined : ctx.channelPlugin,
    resolveReplyTransport:
      replyToIsExplicit === undefined ? undefined : threading?.resolveReplyTransport,
    replyToIsExplicit,
  });
}

export function resolveAndApplyOutboundReplyToId(
  actionParams: Record<string, unknown>,
  context: {
    channel: ChannelId;
    target?: string;
    toolContext?: ChannelThreadingToolContext;
    matchesToolContextTarget?: MatchesToolContextTarget;
  },
): OutboundReplyFacts | undefined {
  const explicitReplyToId = readToolStringParam(actionParams, "replyTo");
  const configuredMode = context.toolContext?.replyToMode ?? "off";
  const mode = configuredMode === "batched" ? "first" : configuredMode;
  if (explicitReplyToId) {
    if (mode === "first") {
      const hasRepliedRef = context.toolContext?.hasRepliedRef;
      if (hasRepliedRef) {
        hasRepliedRef.value = true;
      }
    }
    return { replyToId: explicitReplyToId, source: "explicit" };
  }
  if (suppressesImplicitThreading(actionParams)) {
    return undefined;
  }
  const { channel, toolContext, matchesToolContextTarget } = context;
  const currentChannelId = toolContext?.currentChannelId?.trim();
  const currentMessagingTarget = toolContext?.currentMessagingTarget?.trim();
  if (!currentChannelId && !currentMessagingTarget) {
    return undefined;
  }
  const currentChannelProvider = toolContext?.currentChannelProvider?.trim();
  if (currentChannelProvider && currentChannelProvider !== channel) {
    return undefined;
  }
  const explicitTarget =
    context.target ??
    readToolStringParam(actionParams, "target") ??
    readToolStringParam(actionParams, "to") ??
    readToolStringParam(actionParams, "channelId");
  if (explicitTarget) {
    const target = explicitTarget.trim();
    if (
      !(toolContext && matchesToolContextTarget?.({ target, toolContext })) &&
      target !== currentMessagingTarget &&
      target !== currentChannelId
    ) {
      return undefined;
    }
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
