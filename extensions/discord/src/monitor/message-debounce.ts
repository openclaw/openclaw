import { resolveDiscordGuildEntry } from "./allow-list.js";
import { resolveDiscordReferencedReplyMessage } from "./message-forwarded.js";
import { hydrateDiscordMessageIfNeeded } from "./message-handler.hydration.js";
import { resolveDiscordPreflightChannelContext } from "./message-handler.preflight-channel-context.js";
import { resolveDiscordMessageLocation } from "./message-handler.preflight-thread.js";
import type { DiscordMessagePreflightParams } from "./message-handler.preflight.types.js";
import { resolveDiscordWebhookId } from "./sender-identity.js";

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
    "client" | "data" | "guildEntries" | "botUserId" | "abortSignal"
  >,
  messageChannelId: string,
) {
  const { data, botUserId } = params;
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
  return {
    source,
    separate: Boolean(
      location &&
      resolveDiscordPreflightChannelContext({ ...location, guildInfo }).ignoreOtherMentions,
    ),
  };
}
