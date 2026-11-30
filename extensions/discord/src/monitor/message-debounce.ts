import { resolveDiscordGuildEntry, resolveDiscordMentionPolicy } from "./allow-list.js";
import { discordRouteMentionRegexes, resolveDiscordMessageAddress } from "./message-address.js";
import { resolveDiscordReferencedReplyMessage } from "./message-forwarded.js";
import { hydrateDiscordMessageIfNeeded } from "./message-handler.hydration.js";
import { resolveDiscordPreflightChannelContext } from "./message-handler.preflight-channel-context.js";
import { resolveDiscordPreflightPluralKitInfo } from "./message-handler.preflight-pluralkit.js";
import { resolveDiscordMessageLocation } from "./message-handler.preflight-thread.js";
import type { DiscordMessagePreflightParams } from "./message-handler.preflight.types.js";
import { resolveDiscordPreflightRoute } from "./message-handler.routing-preflight.js";
import { resolveDiscordMessageText } from "./message-text.js";
import { resolveDiscordSenderIdentity, resolveDiscordWebhookId } from "./sender-identity.js";

export function hasDiscordOtherAddress(
  message: DiscordMessagePreflightParams["data"]["message"],
  botId?: string,
) {
  const users = message.mentionedUsers ?? [];
  if (users.some((user) => user.id === botId)) {
    return false;
  }
  const referenced = resolveDiscordReferencedReplyMessage(message);
  return (
    users.length > 0 ||
    (message.mentionedRoles?.length ?? 0) > 0 ||
    Boolean(
      botId &&
      referenced?.author?.bot &&
      referenced.author.id !== botId &&
      !resolveDiscordWebhookId(referenced),
    )
  );
}

/** A possible other addressee needs its own preflight, not a different FIFO lane. */
export async function prepareDiscordDebounceSource(
  params: Pick<
    DiscordMessagePreflightParams,
    | "client"
    | "data"
    | "guildEntries"
    | "botUserId"
    | "abortSignal"
    | "cfg"
    | "discordConfig"
    | "accountId"
  > & { author: NonNullable<DiscordMessagePreflightParams["data"]["author"]> },
  messageChannelId: string,
) {
  const { data, author, botUserId } = params;
  const guildInfo = resolveDiscordGuildEntry({
    guild: data.guild,
    guildId: data.guild_id,
    guildEntries: params.guildEntries,
  });
  if (
    !guildInfo ||
    !(
      guildInfo.ignoreOtherMentions ||
      Object.values(guildInfo.channels ?? {}).some((channel) => channel.ignoreOtherMentions)
    )
  ) {
    return undefined;
  }
  const source = await hydrateDiscordMessageIfNeeded({
    client: params.client,
    message: data.message,
    messageChannelId,
  });
  params.abortSignal?.throwIfAborted();
  if (!hasDiscordOtherAddress(source.message, botUserId)) {
    return { source, separate: false };
  }
  const location = await resolveDiscordMessageLocation(params, source.message, messageChannelId);
  if (!location) {
    return { source, separate: false };
  }
  const { ignoreOtherMentions, channelConfig } = resolveDiscordPreflightChannelContext({
    ...location,
    guildInfo,
  });
  if (!ignoreOtherMentions) {
    return { source, separate: false };
  }
  const message = source.message;
  const route = await resolveDiscordPreflightRoute({
    preflight: params,
    author,
    ...location,
    earlyThreadParentId: location.threadParentId,
    memberRoleIds: data.rawMember?.roles ?? [],
  });
  const pluralkitInfo = await resolveDiscordPreflightPluralKitInfo({
    message,
    webhookId: resolveDiscordWebhookId(message),
    config: params.discordConfig?.pluralkit,
    abortSignal: params.abortSignal,
  });
  const { isPluralKit: senderIsPluralKit } = resolveDiscordSenderIdentity({
    author,
    member: data.member,
    pluralkitInfo,
  });
  const { mentionDecision } = resolveDiscordMessageAddress({
    preflight: params,
    location,
    route,
    message,
    author,
    hydratedSources: [source],
    senderIsPluralKit,
    requiresActiveBotMention:
      author.bot === true && !senderIsPluralKit && params.discordConfig?.allowBots === "mentions",
    mentionRegexes: discordRouteMentionRegexes(
      params,
      route.effectiveRoute.agentId,
      messageChannelId,
    ),
    mentionText: message.content?.trim()
      ? resolveDiscordMessageText(message, { includeForwarded: false })
      : "",
    mentionPolicy: resolveDiscordMentionPolicy({
      isGuildMessage: location.isGuildMessage,
      isThread: Boolean(location.threadChannel),
      botId: botUserId,
      threadOwnerId: location.threadChannel?.ownerId ?? location.channelInfo?.ownerId,
      channelConfig,
      guildInfo,
    }),
    allowTextCommands: false,
    hasControlCommand: false,
    commandAuthorized: false,
  });
  return { source, separate: !mentionDecision.effectiveWasMentioned };
}
