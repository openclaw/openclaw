import { resolveHumanDelayConfig } from "openclaw/plugin-sdk/agent-runtime";
import {
  createCommandTurnContext,
  formatInboundEnvelope,
  resolveEnvelopeFormatOptions,
  runChannelInboundEvent,
} from "openclaw/plugin-sdk/channel-inbound";
import { isDangerousNameMatchingEnabled } from "openclaw/plugin-sdk/dangerous-name-runtime";
import { KeyedAsyncQueue } from "openclaw/plugin-sdk/keyed-async-queue";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { logError } from "openclaw/plugin-sdk/logging-core";
import { resolveMarkdownTableMode } from "openclaw/plugin-sdk/markdown-table-runtime";
import { getAgentScopedMediaLocalRoots } from "openclaw/plugin-sdk/media-runtime";
import type { ResolvedAgentRoute } from "openclaw/plugin-sdk/routing";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { resolvePinnedMainDmOwnerFromAllowlist } from "openclaw/plugin-sdk/security-runtime";
import {
  readSessionUpdatedAtAsync,
  resolveStorePath,
} from "openclaw/plugin-sdk/session-store-runtime";
import { resolveDiscordMaxLinesPerMessage } from "../accounts.js";
import { createDiscordRestClient } from "../client.js";
import { resolveDiscordConversationIdentity } from "../conversation-identity.js";
import {
  replyUnavailableComponentInteraction,
  resolveAgentComponentRoute,
} from "./agent-components-context.js";
import type {
  AgentComponentContext,
  AgentComponentInteraction,
  ComponentInteractionContext,
  DiscordChannelContext,
} from "./agent-components.types.js";
import {
  normalizeDiscordAllowList,
  normalizeDiscordSlug,
  type DiscordChannelConfigResolved,
  type resolveDiscordGuildEntry,
} from "./allow-list.js";
import {
  resolveDiscordDmCommandAccess,
  resolveDiscordTextCommandAccess,
} from "./dm-command-auth.js";
import { formatDiscordUserTag } from "./format.js";
import { buildDiscordInboundAccessContext } from "./inbound-context.js";
import { resolveDiscordChannelInfo } from "./message-channel-info.js";
import { buildDirectLabel, buildGuildLabel } from "./reply-context.js";
import { deliverDiscordReply } from "./reply-delivery.js";
import { buildDiscordRoutePeer } from "./route-resolution.js";

const loadReplyRuntime = createLazyRuntimeModule(() => import("openclaw/plugin-sdk/reply-runtime"));

const loadTypingRuntime = createLazyRuntimeModule(() => import("./typing.js"));

const parentLookups = new KeyedAsyncQueue();

function buildDiscordComponentConversationLabel(
  params: Parameters<typeof dispatchDiscordComponentEvent>[0],
) {
  if (params.interactionCtx.isDirectMessage) {
    return buildDirectLabel(params.interactionCtx.user);
  }
  if (params.interactionCtx.isGroupDm) {
    return `Group DM #${params.channelCtx.channelName ?? params.interactionCtx.channelId} channel id:${params.interactionCtx.channelId}`;
  }
  return buildGuildLabel({
    guild: params.interaction.guild ?? undefined,
    channelName: params.channelCtx.channelName ?? params.interactionCtx.channelId,
    channelId: params.interactionCtx.channelId,
  });
}

export async function dispatchDiscordComponentEvent(params: {
  ctx: AgentComponentContext;
  interaction: AgentComponentInteraction;
  interactionCtx: ComponentInteractionContext;
  channelCtx: DiscordChannelContext;
  guildInfo: ReturnType<typeof resolveDiscordGuildEntry>;
  channelConfig: DiscordChannelConfigResolved | null;
  commandAuthorized: boolean;
  member: { hasAccessRestrictions: boolean; memberAllowed: boolean };
  eventText: string;
  commandSource?: "native";
  replyToId?: string;
  route?: ResolvedAgentRoute;
  routeOverrides?: { sessionKey?: string; agentId?: string; accountId?: string };
}): Promise<void> {
  const { ctx, interaction, interactionCtx, channelCtx, guildInfo, eventText } = params;
  const { channelConfig, commandAuthorized, member } = params;
  const route =
    params.route ??
    resolveAgentComponentRoute({
      ctx,
      ...interactionCtx,
      parentId: channelCtx.parentId,
    });
  const sessionKey = params.routeOverrides?.sessionKey ?? route.sessionKey;
  const agentId = params.routeOverrides?.agentId ?? route.agentId;
  const accountId = params.routeOverrides?.accountId ?? route.accountId;
  const fromLabel = buildDiscordComponentConversationLabel(params);
  const { isDirectMessage, isGroupDm, channelId, userId, user } = interactionCtx;
  const chatType = isDirectMessage ? "direct" : isGroupDm ? "group" : "channel";
  const senderName = user.globalName ?? user.username;
  const senderTag = formatDiscordUserTag(user);
  const sender = { id: user.id, name: user.username, tag: senderTag };
  const groupChannel =
    !isDirectMessage && channelCtx.displayChannelSlug
      ? `#${channelCtx.displayChannelSlug}`
      : undefined;
  const allowNameMatching = isDangerousNameMatchingEnabled(ctx.discordConfig);
  const { ownerAllowFrom, groupSystemPrompt, toolPolicy } = buildDiscordInboundAccessContext({
    cfg: ctx.cfg,
    accountId,
    parentId: channelCtx.parentId,
    channelConfig,
    guildInfo,
    sender,
    senderName,
    senderUsername: user.username,
    allowNameMatching,
    isGuild: !isDirectMessage,
  });
  const pinnedMainDmOwner = isDirectMessage
    ? resolvePinnedMainDmOwnerFromAllowlist({
        dmScope: ctx.cfg.session?.dmScope,
        allowFrom: channelConfig?.users ?? guildInfo?.users,
        normalizeEntry: (entry: string) => {
          const normalized = normalizeDiscordAllowList([entry], ["discord:", "user:", "pk:"]);
          const candidate = normalized?.ids.values().next().value;
          return typeof candidate === "string" && /^\d+$/.test(candidate) ? candidate : undefined;
        },
      })
    : null;
  const storePath = resolveStorePath(ctx.cfg.session?.store, { agentId });
  const envelopeOptions = resolveEnvelopeFormatOptions(ctx.cfg);
  const previousTimestamp = await readSessionUpdatedAtAsync({
    storePath,
    sessionKey,
  });
  const originatingTo = resolveDiscordConversationIdentity({ isDirectMessage, userId, channelId });
  const timestamp = Date.now();
  const combinedBody = formatInboundEnvelope({
    channel: "Discord",
    from: fromLabel,
    timestamp,
    body: eventText,
    chatType,
    senderLabel: senderName,
    previousTimestamp,
    envelope: envelopeOptions,
  });

  const { createReplyReferencePlanner, resolveChunkMode, resolveTextChunkLimit } =
    await loadReplyRuntime();

  const messageId = interaction.rawData.id;
  const conversation = {
    kind: chatType,
    id: channelId,
    parentId: channelCtx.isThread ? channelCtx.parentId : undefined,
    threadId: channelCtx.isThread ? channelId : undefined,
  } as const;
  const ingressParams = {
    accountId,
    cfg: ctx.cfg,
    token: ctx.token,
    sender,
    allowNameMatching,
    conversationId: channelId,
    conversationParentId: conversation.parentId,
    conversationThreadId: conversation.threadId,
    contextBinding: {
      agentId,
      sessionKey,
      nativeChannelId: channelId,
      messageId,
      inboundEventKind: "user_request" as const,
    },
  };
  const channelIngress = isDirectMessage
    ? await resolveDiscordDmCommandAccess({
        ...ingressParams,
        dmPolicy: ctx.dmPolicy ?? "pairing",
        configuredAllowFrom: ctx.allowFrom ?? [],
        eventKind: "button",
      })
    : await resolveDiscordTextCommandAccess({
        ...ingressParams,
        isGroupDm,
        ownerAllowFrom: ctx.allowFrom,
        memberAccessConfigured: member.hasAccessRestrictions,
        memberAllowed: member.memberAllowed,
        allowTextCommands: false,
        hasControlCommand: false,
      });
  let { parentSlug } = channelCtx;
  const { parentId } = channelCtx;
  if (parentId && !parentSlug) {
    const parent = await parentLookups.enqueue(`${ctx.accountId}:${channelId}`, () =>
      resolveDiscordChannelInfo(interaction.client, parentId),
    );
    parentSlug = normalizeDiscordSlug(parent?.name ?? "");
    if (ctx.isPolicyCurrent?.() === false) {
      const notice = "Access policy changed. Send your request again.";
      await replyUnavailableComponentInteraction(interaction, notice);
      return;
    }
  }
  const ctxPayload = ctx.channelRuntime.inbound.buildContext({
    channel: "discord",
    channelIngress,
    accountId,
    messageId,
    timestamp,
    from: `discord:${isDirectMessage ? userId : `${chatType}:${channelId}`}`,
    sender: {
      id: userId,
      name: senderName,
      username: user.username,
      tag: senderTag,
      roles: interactionCtx.memberRoleIds,
    },
    conversation: {
      ...conversation,
      nativeChannelId: channelId,
      routePeer: buildDiscordRoutePeer({
        isDirectMessage,
        isGroupDm,
        directUserId: userId,
        conversationId: channelId,
      }),
      label: fromLabel,
      spaceId: guildInfo?.id ?? guildInfo?.slug ?? interactionCtx.rawGuildId ?? undefined,
    },
    route: { agentId, accountId, routeSessionKey: sessionKey },
    reply: {
      to: `channel:${channelId}`,
      originatingTo: originatingTo ?? `channel:${channelId}`,
    },
    message: { body: combinedBody, rawBody: eventText },
    access: {
      toolPolicy,
      mentions: { canDetectMention: true, wasMentioned: true },
      commands: { authorized: commandAuthorized },
    },
    commandTurn: createCommandTurnContext(params.commandSource ?? "text", {
      authorized: commandAuthorized,
      body: eventText,
    }),
    extra: {
      ReplyThreading: { implicitCurrentMessage: "deny" },
      GroupSubject: groupChannel,
      GroupChannel: groupChannel,
      GroupPolicyChannel: channelCtx.isThread ? parentSlug && `#${parentSlug}` : undefined,
      GroupSystemPrompt: isDirectMessage ? undefined : groupSystemPrompt,
      OwnerAllowFrom: ownerAllowFrom,
      CommandSource: params.commandSource ?? "text",
    },
  });

  const deliverTarget = `channel:${interactionCtx.channelId}`;
  const tableMode = resolveMarkdownTableMode({
    cfg: ctx.cfg,
    channel: "discord",
    accountId,
  });
  const textLimit = resolveTextChunkLimit(ctx.cfg, "discord", accountId, {
    fallbackLimit: 2000,
  });
  const token = ctx.token ?? "";
  const feedbackRest = createDiscordRestClient({
    cfg: ctx.cfg,
    token,
    accountId,
  }).rest;
  const mediaLocalRoots = getAgentScopedMediaLocalRoots(ctx.cfg, agentId);
  const replyToMode =
    ctx.discordConfig?.replyToMode ?? ctx.cfg.channels?.discord?.replyToMode ?? "off";
  const replyReference = createReplyReferencePlanner({
    replyToMode,
    startId: params.replyToId,
  });

  await runChannelInboundEvent({
    channel: "discord",
    accountId,
    raw: interaction,
    adapter: {
      ingest: () => ({
        id: interaction.id,
        rawText: ctxPayload.RawBody ?? "",
        textForAgent: ctxPayload.BodyForAgent,
        textForCommands: ctxPayload.CommandBody,
        raw: interaction,
      }),
      resolveTurn: () => ({
        cfg: ctx.cfg,
        channel: "discord",
        accountId,
        route: { agentId, sessionKey },
        ctxPayload,
        dispatchReplyFromConfig: ctx.channelRuntime?.reply?.dispatchReplyFromConfig,
        record: {
          updateLastRoute: interactionCtx.isDirectMessage
            ? {
                sessionKey,
                channel: "discord",
                to: originatingTo ?? `user:${interactionCtx.userId}`,
                accountId,
                mainDmOwnerPin:
                  sessionKey === route.mainSessionKey && pinnedMainDmOwner
                    ? {
                        ownerRecipient: pinnedMainDmOwner,
                        senderRecipient: interactionCtx.userId,
                        onSkip: ({ ownerRecipient, senderRecipient }) => {
                          logVerbose(
                            `discord: skip main-session last route for ${senderRecipient} (pinned owner ${ownerRecipient})`,
                          );
                        },
                      }
                    : undefined,
              }
            : undefined,
          onRecordError: (err) => {
            logVerbose(`discord: failed updating component session meta: ${String(err)}`);
          },
        },
        delivery: {
          deliverWithProviderMessageSending: async (payload, info) => {
            const replyToId = replyReference.use();
            const result = await deliverDiscordReply({
              cfg: ctx.cfg,
              sessionKey,
              replies: [payload],
              target: deliverTarget,
              token,
              accountId,
              rest: interaction.client.rest,
              replyToId,
              replyToMode,
              textLimit,
              maxLinesPerMessage: resolveDiscordMaxLinesPerMessage({
                cfg: ctx.cfg,
                discordConfig: ctx.discordConfig,
                accountId,
              }),
              tableMode,
              chunkMode: resolveChunkMode(ctx.cfg, "discord", accountId),
              mediaLocalRoots,
              kind: info.kind,
              bindPendingFinalDelivery: info.bindPendingFinalDelivery,
              onPlatformSendDispatch: info.onPlatformSendDispatch,
              assertPlatformSendAuthorized: info.assertPlatformSendAuthorized,
            });
            if (result.visibleReplySent) {
              replyReference.markSent();
            }
            return result;
          },
          onError: (err) => {
            logError(`discord component dispatch failed: ${String(err)}`);
          },
        },
        replyPipeline: {},
        dispatcherOptions: {
          humanDelay: resolveHumanDelayConfig(ctx.cfg, agentId),
          onReplyStart: async () => {
            try {
              const { sendTyping } = await loadTypingRuntime();
              await sendTyping({ rest: feedbackRest, channelId: interactionCtx.channelId });
            } catch (err) {
              logVerbose(`discord: typing failed for component reply: ${String(err)}`);
            }
          },
        },
      }),
    },
  });
}
