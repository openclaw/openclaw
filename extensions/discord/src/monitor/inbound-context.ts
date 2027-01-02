import type { MsgContext } from "openclaw/plugin-sdk/reply-runtime";
import {
  resolveDiscordMemberAccessState,
  resolveDiscordOwnerAllowFrom,
  type DiscordChannelConfigResolved,
  type DiscordGuildEntryResolved,
} from "./allow-list.js";

type DiscordSupplementalContextSender = {
  id?: string;
  name?: string;
  tag?: string;
  memberRoleIds?: readonly string[];
};

export function createDiscordSupplementalContextAccessChecker(params: {
  channelConfig?: DiscordChannelConfigResolved | null;
  guildInfo?: DiscordGuildEntryResolved | null;
  allowNameMatching?: boolean;
  isGuild: boolean;
}) {
  return (sender: DiscordSupplementalContextSender): boolean =>
    !params.isGuild ||
    resolveDiscordMemberAccessState({
      ...params,
      memberRoleIds: [...(sender.memberRoleIds ?? [])],
      sender: { ...sender, id: sender.id ?? "" },
    }).memberAllowed;
}

export function buildDiscordGroupSystemPrompt(
  channelConfig?: DiscordChannelConfigResolved | null,
): string | undefined {
  return channelConfig?.systemPrompt?.trim() || undefined;
}

function buildDiscordChannelStructuredContext(params: {
  isGuild: boolean;
  channelTopic?: string;
}): MsgContext["ChannelStructuredContext"] | undefined {
  if (!params.isGuild || typeof params.channelTopic !== "string" || !params.channelTopic.trim()) {
    return undefined;
  }
  return [
    {
      label: "Discord channel metadata",
      source: "discord",
      type: "channel_metadata",
      payload: { topic: params.channelTopic.trim() },
    },
  ];
}

export function buildDiscordInboundAccessContext(params: {
  channelConfig?: DiscordChannelConfigResolved | null;
  guildInfo?: DiscordGuildEntryResolved | null;
  sender: {
    id: string;
    name?: string;
    tag?: string;
  };
  allowNameMatching?: boolean;
  isGuild: boolean;
  channelTopic?: string;
}) {
  return {
    groupSystemPrompt: params.isGuild
      ? buildDiscordGroupSystemPrompt(params.channelConfig)
      : undefined,
    channelStructuredContext: buildDiscordChannelStructuredContext(params),
    ownerAllowFrom: resolveDiscordOwnerAllowFrom(params),
  };
}
