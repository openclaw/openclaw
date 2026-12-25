import { resolveGlobalMap } from "openclaw/plugin-sdk/global-singleton";
import type { ChannelType } from "../internal/discord.js";

export type DiscordChannelInfo = {
  type: ChannelType;
  name?: string;
  topic?: string;
  parentId?: string;
  ownerId?: string;
};

export const discordChannelInfoCacheState = {
  // Shared like the policy bindings: the tool-policy resolver reads what message ingress stored.
  entries: resolveGlobalMap<string, { value: DiscordChannelInfo | null; expiresAt: number }>(
    Symbol.for("openclaw.discord.channel-info"),
    "close-and-restart",
  ),
};
