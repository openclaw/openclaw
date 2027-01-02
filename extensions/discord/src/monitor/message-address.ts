import {
  buildMentionRegexes,
  resolveGroupThreadMentionFacts,
  resolveInboundMentionDecision,
} from "openclaw/plugin-sdk/channel-inbound";
import { MessageType, type User } from "../internal/discord.js";
import type { resolveDiscordMentionPolicy } from "./allow-list.js";
import type { DiscordMessageHydrationOutcome } from "./message-handler.hydration.js";
import {
  hasRawDiscordUserMention,
  matchesActiveDiscordMentionPatterns,
  resolveDiscordMentionState,
} from "./message-handler.preflight-helpers.js";
import type { resolveDiscordMessageLocation } from "./message-handler.preflight-thread.js";
import type { DiscordMessagePreflightParams } from "./message-handler.preflight.types.js";
import type { resolveDiscordPreflightRoute } from "./message-handler.routing-preflight.js";
import {
  resolveDiscordMessageMentionDocuments,
  resolveDiscordMessageText,
} from "./message-text.js";
import { buildDiscordRoutePeer } from "./route-resolution.js";

type MentionContext = Pick<DiscordMessagePreflightParams, "cfg" | "discordConfig" | "botUserId">;

export function discordRouteMentionRegexes(
  params: MentionContext,
  agentId: string,
  messageChannelId: string,
) {
  return buildMentionRegexes(params.cfg, agentId, {
    provider: "discord",
    conversationId: messageChannelId,
    providerPolicy: params.discordConfig?.mentionPatterns,
  });
}

export function resolveDiscordMessageAddress(params: {
  preflight: MentionContext;
  location: NonNullable<Awaited<ReturnType<typeof resolveDiscordMessageLocation>>>;
  hydratedSources: readonly DiscordMessageHydrationOutcome[];
  author: NonNullable<DiscordMessagePreflightParams["data"]["author"]>;
  route: Awaited<ReturnType<typeof resolveDiscordPreflightRoute>>;
  senderIsPluralKit: boolean;
  requiresActiveBotMention: boolean;
  mentionRegexes: RegExp[];
  transcript?: string;
  mentionPolicy: ReturnType<typeof resolveDiscordMentionPolicy>;
  allowTextCommands: boolean;
  hasControlCommand: boolean;
  commandAuthorized: boolean;
}) {
  const {
    hydratedSources,
    requiresActiveBotMention,
    mentionRegexes,
    transcript: preflightTranscript,
    senderIsPluralKit,
    mentionPolicy,
    allowTextCommands,
    hasControlCommand: hasControlCommandInMessage,
    commandAuthorized,
  } = params;
  const { messageChannelId, threadParentId, isDirectMessage, isGroupDm, isGuildMessage } =
    params.location;
  const { cfg, botUserId: botId } = params.preflight;
  const { boundSessionKey, effectiveRoute, configuredBinding } = params.route;
  const { author } = params;
  const groupContext = {
    cfg,
    channel: "discord",
    peerId: isDirectMessage
      ? buildDiscordRoutePeer({
          isDirectMessage,
          isGroupDm,
          directUserId: author.id,
          conversationId: messageChannelId,
        }).id
      : cfg.broadcast?.[`discord:${messageChannelId}`] !== undefined
        ? messageChannelId
        : (threadParentId ?? messageChannelId),
    sessionKey: boundSessionKey || effectiveRoute.sessionKey,
    acpBinding: Boolean(configuredBinding),
  };
  const mentionSources = hydratedSources.map(({ message: source, kind }) => {
    const documents = resolveDiscordMessageMentionDocuments(source);
    const hasRawMention =
      (kind === "unavailable" || (requiresActiveBotMention && source.type === MessageType.Reply)) &&
      documents.some((text) => hasRawDiscordUserMention(text, botId));
    const explicitlyMentioned = Boolean(
      botId &&
      (source.mentionedUsers?.some((user: User) => user.id === botId) ||
        (kind === "unavailable" && hasRawMention)),
    );
    const hasAnyMention =
      !isDirectMessage &&
      ((source.mentionedUsers?.length ?? 0) > 0 ||
        (source.mentionedRoles?.length ?? 0) > 0 ||
        (source.mentionedEveryone && (!author.bot || senderIsPluralKit)));
    const mentionText = source.content?.trim()
      ? resolveDiscordMessageText(source, { includeForwarded: false })
      : "";
    const { wasMentioned, implicitMentionKinds } = resolveDiscordMentionState({
      botId,
      authorIsBot: Boolean(author.bot),
      hasAnyMention,
      isDirectMessage,
      isExplicitlyMentioned: explicitlyMentioned,
      mentionRegexes,
      mentionText,
      mentionedEveryone: source.mentionedEveryone,
      referencedAuthorId: source.referencedMessage?.author?.id,
      senderIsPluralKit,
      transcript: preflightTranscript,
    });
    const activeBotMention =
      requiresActiveBotMention &&
      !isDirectMessage &&
      ((explicitlyMentioned && (source.type !== MessageType.Reply || hasRawMention)) ||
        documents.some((text) => matchesActiveDiscordMentionPatterns(text, mentionRegexes)) ||
        matchesActiveDiscordMentionPatterns(preflightTranscript ?? "", mentionRegexes));
    return {
      wasMentioned,
      implicitMentionKinds,
      hasAnyMention,
      activeBotMention,
      groupThread: resolveGroupThreadMentionFacts({
        ...groupContext,
        text: mentionText || preflightTranscript || "",
      }),
    };
  });
  const wasNormallyMentioned = mentionSources.some((source) => source.wasMentioned);
  const hasAnyMention = mentionSources.some((source) => source.hasAnyMention);
  const hasActiveBotMention = mentionSources.some((source) => source.activeBotMention);
  const implicitMentionKinds = mentionSources.flatMap((source) => source.implicitMentionKinds);
  const groupThread = mentionSources[0]?.groupThread;
  if (groupThread && mentionSources.length > 1) {
    const mentioned = new Set(
      mentionSources.flatMap((source) => source.groupThread?.mentionedAgentIds ?? []),
    );
    groupThread.mentionedAgentIds = groupThread.group.agents.filter((id) => mentioned.has(id));
  }
  const wasMentioned =
    wasNormallyMentioned || hasActiveBotMention || Boolean(groupThread?.mentionedAgentIds.length);

  const canDetectMention = Boolean(groupThread) || Boolean(botId) || mentionRegexes.length > 0;
  const mentionDecision = resolveInboundMentionDecision({
    facts: {
      canDetectMention,
      wasMentioned,
      hasAnyMention,
      implicitMentionKinds,
    },
    policy: {
      isGroup: isGuildMessage,
      requireMention: mentionPolicy.requireMention,
      allowedImplicitMentionKinds: mentionPolicy.allowedImplicitMentionKinds,
      allowTextCommands,
      hasControlCommand: hasControlCommandInMessage,
      commandAuthorized,
    },
  });
  return {
    groupThread,
    hasAnyMention,
    meetsBotMentionRequirement:
      !requiresActiveBotMention ||
      isDirectMessage ||
      hasActiveBotMention ||
      mentionDecision.matchedImplicitMentionKinds.some((kind) => kind !== "reply_to_bot"),
    wasMentioned,
    canDetectMention,
    mentionDecision,
  };
}
