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
import { resolveDiscordMessageMentionDocuments } from "./message-text.js";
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
  message: DiscordMessagePreflightParams["data"]["message"];
  author: NonNullable<DiscordMessagePreflightParams["data"]["author"]>;
  route: Awaited<ReturnType<typeof resolveDiscordPreflightRoute>>;
  senderIsPluralKit: boolean;
  requiresActiveBotMention: boolean;
  mentionRegexes: RegExp[];
  mentionText: string;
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
    mentionText,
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
  const { message, author } = params;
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
    return {
      documents,
      explicitlyMentioned,
      activeNativeMention:
        explicitlyMentioned && (source.type !== MessageType.Reply || hasRawMention),
    };
  });
  const explicitlyMentioned = mentionSources.some((source) => source.explicitlyMentioned);
  const hasUserOrRoleMention =
    !isDirectMessage &&
    ((message.mentionedUsers?.length ?? 0) > 0 || (message.mentionedRoles?.length ?? 0) > 0);
  const hasAnyMention =
    hasUserOrRoleMention ||
    (!isDirectMessage && message.mentionedEveryone && (!author.bot || senderIsPluralKit));

  const { implicitMentionKinds, wasMentioned: wasNormallyMentioned } = resolveDiscordMentionState({
    botId,
    authorIsBot: Boolean(author.bot),
    hasAnyMention,
    isDirectMessage,
    isExplicitlyMentioned: explicitlyMentioned,
    mentionRegexes,
    mentionText,
    mentionedEveryone: message.mentionedEveryone,
    referencedAuthorId: message.referencedMessage?.author?.id,
    senderIsPluralKit,
    transcript: preflightTranscript,
  });
  const hasActiveBotMention =
    requiresActiveBotMention &&
    !isDirectMessage &&
    (mentionSources.some(
      (source) =>
        source.activeNativeMention ||
        source.documents.some((text) => matchesActiveDiscordMentionPatterns(text, mentionRegexes)),
    ) ||
      matchesActiveDiscordMentionPatterns(preflightTranscript ?? "", mentionRegexes));
  const groupThread = resolveGroupThreadMentionFacts({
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
    text: mentionText || preflightTranscript || "",
    sessionKey: boundSessionKey || effectiveRoute.sessionKey,
    acpBinding: Boolean(configuredBinding),
  });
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
    hasActiveBotMention,
    wasMentioned,
    canDetectMention,
    mentionDecision,
  };
}
