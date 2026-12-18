import { ChannelType } from "discord-api-types/v10";
import type { DiscordLiveTransportIdentity } from "./ingress.js";
import type { DiscordChannelInfoClient } from "./message-channel-info.js";

export type VerifiedDiscordSource = Readonly<{
  version: 1;
  provider: "discord";
  accountId: string;
  senderId: string;
  channelId: string;
  guildId: string;
  channelType: ChannelType;
}>;

export async function resolveVerifiedDiscordSource(params: {
  identity: DiscordLiveTransportIdentity;
  senderId: string;
  channelId: string;
  guildId: string;
  accountId: string;
  client: DiscordChannelInfoClient;
}): Promise<VerifiedDiscordSource | undefined> {
  const { identity, senderId, channelId, guildId, accountId } = params;
  if (
    identity.senderId !== senderId ||
    identity.channelId !== channelId ||
    identity.guildId !== guildId
  ) {
    return undefined;
  }
  try {
    // Use this account's client, not the routing cache shared across clients.
    const channel = (await params.client.fetchChannel(channelId)) as {
      id?: unknown;
      guild_id?: unknown;
      type?: unknown;
    } | null;
    const type = channel?.type;
    if (
      channel?.id !== channelId ||
      channel.guild_id !== guildId ||
      typeof type !== "number" ||
      !(type in ChannelType) ||
      type === ChannelType.DM ||
      type === ChannelType.GroupDM
    ) {
      return undefined;
    }
    return Object.freeze({
      version: 1,
      provider: "discord",
      accountId,
      senderId,
      channelId,
      guildId,
      channelType: type as ChannelType,
    });
  } catch {
    // A missing fact does not change Discord routing or admission.
    return undefined;
  }
}
