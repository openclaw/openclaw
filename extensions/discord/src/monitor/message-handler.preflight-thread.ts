import { ChannelType } from "../internal/discord.js";
import { resolveDiscordChannelNameSafe } from "./channel-access.js";
import { resolveDiscordChannelInfo } from "./message-channel-info.js";
import { loadDiscordThreadingRuntime } from "./message-handler.preflight-runtime.js";
import type { DiscordMessagePreflightParams } from "./message-handler.preflight.types.js";

export async function resolveDiscordMessageLocation(
  params: Pick<DiscordMessagePreflightParams, "client" | "data" | "abortSignal">,
  message: DiscordMessagePreflightParams["data"]["message"],
  messageChannelId: string,
) {
  const isGuildMessage = Boolean(params.data.guild_id);
  const channelInfo = await resolveDiscordChannelInfo(params.client, messageChannelId);
  if (params.abortSignal?.aborted) {
    return null;
  }
  const isGroupDm = channelInfo?.type === ChannelType.GroupDM;
  const isDirectMessage =
    channelInfo?.type === ChannelType.DM ||
    (!isGuildMessage && !isGroupDm && channelInfo?.type == null);
  const channelName =
    channelInfo?.name ??
    (isGuildMessage || isGroupDm
      ? resolveDiscordChannelNameSafe("channel" in message ? message.channel : undefined)
      : undefined);
  const { resolveDiscordThreadChannel, resolveDiscordThreadParentInfo } =
    await loadDiscordThreadingRuntime();
  const threadChannel = resolveDiscordThreadChannel({
    isGuildMessage,
    message,
    messageChannelId,
    channelInfo,
  });
  const parent = threadChannel
    ? await resolveDiscordThreadParentInfo({ client: params.client, threadChannel, channelInfo })
    : undefined;
  return {
    channelInfo,
    isGuildMessage,
    isDirectMessage,
    isGroupDm,
    channelName,
    messageChannelId,
    threadChannel,
    threadParentId: parent?.id,
    threadParentName: parent?.name,
    threadParentType: parent?.type,
  };
}
