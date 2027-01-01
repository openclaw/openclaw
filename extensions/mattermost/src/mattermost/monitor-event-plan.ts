import type { BuildChannelInboundEventContextParams } from "openclaw/plugin-sdk/channel-inbound";
import type { ResolvedChannelMessageIngress } from "openclaw/plugin-sdk/channel-ingress-runtime";
import { createRuntimeConfigReader } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { resolveMattermostReplyToMode } from "./accounts.js";
import type { MattermostChannel } from "./client.js";
import { resolveMattermostTrustedChatKind, type MattermostCommandTurn } from "./monitor-auth.js";
import { resolveMattermostThreadSessionContext } from "./monitor-context.js";
import type { MattermostMonitorContext } from "./monitor-types.js";
import { logTypingFailure } from "./runtime-api.js";

type MattermostEventRouteParams = {
  channelId: string;
  senderId: string;
  postId?: string | null;
  threadRootId?: string | null;
  channelInfo?: MattermostChannel | null;
  channelTypeFallback?: string | null;
  teamId?: string | null;
  channelName?: string | null;
  channelDisplay?: string | null;
};

export function createMattermostRoutingConfigReader(
  cfg: MattermostMonitorContext["cfg"],
  readConfig = createRuntimeConfigReader(cfg),
) {
  return () => {
    const current = readConfig();
    if (current === cfg) {
      return cfg;
    }
    return {
      ...cfg,
      agents: current.agents,
      bindings: current.bindings,
      session: {
        ...cfg.session,
        dmScope: current.session?.dmScope,
        groupScope: current.session?.groupScope,
        identityLinks: current.session?.identityLinks,
        mainKey: current.session?.mainKey,
      },
    };
  };
}

export function planMattermostEventRoute(
  monitor: Pick<MattermostMonitorContext, "core" | "cfg" | "account">,
  params: MattermostEventRouteParams & { channelType: string },
) {
  const kind = resolveMattermostTrustedChatKind({ channelType: params.channelType });
  const teamId = (params.teamId ?? params.channelInfo?.team_id) || undefined;
  const channelName = params.channelName ?? params.channelInfo?.name ?? "";
  const channelDisplay = params.channelDisplay || params.channelInfo?.display_name || channelName;
  const roomLabel = channelName ? `#${channelName}` : channelDisplay || `#${params.channelId}`;
  const route = monitor.core.channel.routing.resolveAgentRoute({
    cfg: monitor.cfg,
    channel: "mattermost",
    accountId: monitor.account.accountId,
    teamId,
    peer: {
      kind,
      id: kind === "direct" ? params.senderId : params.channelId,
    },
  });
  const thread = resolveMattermostThreadSessionContext({
    baseSessionKey: route.sessionKey,
    kind,
    postId: params.postId,
    replyToMode: resolveMattermostReplyToMode(monitor.account, kind),
    threadRootId: params.threadRootId,
  });
  const to = kind === "direct" ? `user:${params.senderId}` : `channel:${params.channelId}`;
  const from =
    kind === "direct"
      ? `mattermost:${params.senderId}`
      : kind === "group"
        ? `mattermost:group:${params.channelId}`
        : `mattermost:channel:${params.channelId}`;

  return {
    cfg: monitor.cfg,
    channelId: params.channelId,
    senderId: params.senderId,
    kind,
    channelDisplay,
    channelName,
    teamId,
    roomLabel,
    route,
    thread,
    to,
    from,
    turn: (messageId: string): MattermostCommandTurn => ({
      agentId: route.agentId,
      sessionKey: thread.sessionKey,
      messageId,
      threadId: thread.effectiveReplyToId,
    }),
    buildContext: (
      turn: Pick<BuildChannelInboundEventContextParams, "message" | "media" | "timestamp"> & {
        channelIngress: ResolvedChannelMessageIngress;
        messageId: string;
        sender: { name: string; isBot?: boolean };
        commandAuthorized: boolean;
        label?: string;
        extra?: Record<string, unknown>;
      },
    ) =>
      monitor.core.channel.inbound.buildContext({
        channel: "mattermost",
        accountId: route.accountId,
        channelIngress: turn.channelIngress,
        messageId: turn.messageId,
        timestamp: turn.timestamp ?? Date.now(),
        from,
        sender: { id: params.senderId, ...turn.sender },
        conversation: {
          kind,
          id: params.channelId,
          nativeChannelId: params.channelId,
          routePeer: { kind, id: kind === "direct" ? params.senderId : params.channelId },
          label:
            turn.label ??
            (kind === "direct"
              ? `Mattermost DM from ${turn.sender.name}`
              : `Mattermost message in ${roomLabel} from ${turn.sender.name}`),
          spaceId: teamId,
          threadId: thread.effectiveReplyToId,
        },
        route: {
          ...route,
          routeSessionKey: route.sessionKey,
          dispatchSessionKey: thread.sessionKey,
          parentSessionKey: thread.parentSessionKey,
        },
        reply: {
          to,
          replyToId: thread.effectiveReplyToId,
          messageThreadId: thread.effectiveReplyToId,
        },
        message: turn.message,
        access: { commands: { authorized: turn.commandAuthorized } },
        media: turn.media,
        extra: {
          GroupSubject: kind !== "direct" ? channelDisplay || roomLabel : undefined,
          WasMentioned: true,
          ...turn.extra,
        },
      }),
  };
}

export async function buildMattermostEventPlan(
  monitor: MattermostMonitorContext,
  params: MattermostEventRouteParams & { dropLabel: string },
  cfg = monitor.readConfig?.() ?? monitor.cfg,
) {
  const channelInfo =
    params.channelInfo ?? (await monitor.resources.resolveChannelInfo(params.channelId));
  const channelType = channelInfo?.type?.trim() || params.channelTypeFallback?.trim();
  if (!channelType) {
    monitor.logVerboseMessage(
      `mattermost: drop ${params.dropLabel} (cannot resolve channel type for ${params.channelId})`,
    );
    return null;
  }
  const plan = planMattermostEventRoute(
    { ...monitor, cfg },
    { ...params, channelInfo, channelType },
  );
  return {
    ...plan,
    channelInfo,
    createReplyPlan: () => ({
      textLimit: monitor.core.channel.text.resolveTextChunkLimit(
        monitor.cfg,
        "mattermost",
        monitor.account.accountId,
        { fallbackLimit: monitor.account.textChunkLimit ?? 4000 },
      ),
      tableMode: monitor.core.channel.text.resolveMarkdownTableMode({
        cfg: monitor.cfg,
        channel: "mattermost",
        accountId: monitor.account.accountId,
      }),
      replyPipeline: {
        typing: {
          start: () =>
            monitor.resources.sendTypingIndicator(params.channelId, plan.thread.effectiveReplyToId),
          onStartError: (error: unknown) => {
            logTypingFailure({
              log: monitor.logDebugMessage,
              channel: "mattermost",
              target: params.channelId,
              error,
            });
          },
        },
      },
      replyOptions: {
        disableBlockStreaming:
          monitor.account.blockStreaming === undefined
            ? undefined
            : !monitor.account.blockStreaming,
      },
    }),
  };
}

export type MattermostEventPlan = NonNullable<Awaited<ReturnType<typeof buildMattermostEventPlan>>>;
