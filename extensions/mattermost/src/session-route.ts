import {
  buildChannelOutboundSessionRoute,
  buildThreadAwareOutboundSessionRoute,
  stripChannelTargetPrefix,
  stripTargetKindPrefix,
  type ChannelOutboundSessionRouteParams,
} from "openclaw/plugin-sdk/core";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";

function mattermostSessionKeyPeerKind(
  sessionKey: string | null | undefined,
  peerId: string,
): "direct" | "group" | "channel" | undefined {
  if (!sessionKey || !peerId) {
    return undefined;
  }
  const match = /^agent:[^:]+:mattermost:(direct|group|channel):([^:]+)(?::thread:[^:]+)?$/i.exec(
    sessionKey,
  );
  const kind = match?.[1]?.toLowerCase();
  if (!kind || match?.[2] !== peerId) {
    return undefined;
  }
  return kind as "direct" | "group" | "channel";
}

export function resolveMattermostOutboundSessionRoute(params: ChannelOutboundSessionRouteParams) {
  let trimmed = stripChannelTargetPrefix(params.target, "mattermost");
  if (!trimmed) {
    return null;
  }
  const lower = normalizeLowercaseStringOrEmpty(trimmed);
  const resolvedKind = params.resolvedTarget?.kind;
  const isUser =
    resolvedKind === "user" ||
    (resolvedKind !== "channel" &&
      resolvedKind !== "group" &&
      (lower.startsWith("user:") || trimmed.startsWith("@")));
  if (trimmed.startsWith("@")) {
    trimmed = trimmed.slice(1).trim();
  }
  const rawId = stripTargetKindPrefix(trimmed);
  if (!rawId) {
    return null;
  }
  const hasExplicitUserKind = resolvedKind === "user" || lower.startsWith("user:");
  const recipientSessionExact = isUser && hasExplicitUserKind && /^[a-z0-9]{26}$/.test(rawId);
  const providerConfirmedChannel =
    resolvedKind === "channel" && params.resolvedTarget?.source === "directory";
  const isGroup =
    !isUser &&
    (resolvedKind === "group" ||
      (!providerConfirmedChannel &&
        (lower.startsWith("group:") ||
          mattermostSessionKeyPeerKind(params.currentSessionKey, rawId) === "group")));
  const kind: "direct" | "group" | "channel" = isUser ? "direct" : isGroup ? "group" : "channel";
  const baseRoute = buildChannelOutboundSessionRoute({
    cfg: params.cfg,
    agentId: params.agentId,
    channel: "mattermost",
    accountId: params.accountId,
    recipientSessionExact,
    peer: {
      kind,
      id: rawId,
    },
    chatType: kind,
    from: isUser ? `mattermost:${rawId}` : `mattermost:${kind}:${rawId}`,
    to: isUser ? `user:${rawId}` : `channel:${rawId}`,
  });
  return buildThreadAwareOutboundSessionRoute({
    route: baseRoute,
    replyToId: params.replyToId,
    threadId: params.threadId,
    currentSessionKey: params.currentSessionKey,
    canRecoverCurrentThread: ({ route }) =>
      route.chatType !== "direct" || (params.cfg.session?.dmScope ?? "main") !== "main",
  });
}
