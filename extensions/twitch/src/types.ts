import type { z } from "zod";
import type { TwitchAccountSchema, TwitchRoleSchema } from "./config-schema.js";

export type TwitchRole = z.input<typeof TwitchRoleSchema>;

export type TwitchAccountConfig = z.input<typeof TwitchAccountSchema>;

export interface TwitchChatMessage {
  username: string;
  userId?: string;
  message: string;
  channel: string;
  displayName?: string;
  id: string;
  timestamp?: number;
  isMod?: boolean;
  isOwner?: boolean;
  isVip?: boolean;
  isSub?: boolean;
  chatType?: "group";
}

export type {
  ChannelAccountSnapshot,
  ChannelLogSink,
  ChannelOutboundAdapter,
  ChannelResolveKind,
  ChannelResolveResult,
  ChannelPlugin,
  ChannelOutboundContext,
  OutboundDeliveryResult,
} from "../runtime-api.js";
