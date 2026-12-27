import type { ChannelCommandSource } from "openclaw/plugin-sdk/channel-inbound";
import type { ChannelMessageSendTextContext } from "openclaw/plugin-sdk/channel-outbound";
import type { OutboundMediaAccess } from "openclaw/plugin-sdk/media-runtime";
import type { z } from "zod";
import type {
  ZalouserAccountSchema,
  ZalouserConfigSchema,
  ZalouserGroupConfigSchema,
} from "./config-schema.js";
import type { Style } from "./zca-constants.js";

export type ZcaFriend = {
  userId: string;
  displayName: string;
  avatar?: string;
};

export type ZaloGroup = {
  groupId: string;
  name: string;
  memberCount?: number;
};

export type ZaloGroupMember = ZcaFriend;

export type ZaloEventMessage = {
  msgId: string;
  cliMsgId: string;
  uidFrom: string;
  idTo: string;
  msgType: string;
  st: number;
  at: number;
  cmd: number;
  ts: string | number;
};

export type ZaloInboundMessage = {
  threadId: string;
  isGroup: boolean;
  senderId: string;
  senderName?: string;
  groupName?: string;
  content: string;
  commandContent?: string;
  commandInvocationText?: string;
  commandSource?: ChannelCommandSource;
  timestampMs: number;
  msgId?: string;
  cliMsgId?: string;
  hasAnyMention?: boolean;
  wasExplicitlyMentioned?: boolean;
  canResolveExplicitMention?: boolean;
  implicitMention?: boolean;
  quotedGlobalMsgId?: string;
  quotedBody?: string;
  eventMessage?: ZaloEventMessage;
  attachment?: {
    kind: "image" | "video" | "document";
    url: string;
    fileName?: string;
  };
};

export type ZcaUserInfo = ZcaFriend;

export type ZaloSendHandoff = Pick<
  ChannelMessageSendTextContext,
  "signal" | "assertDirectAdapterHandoff" | "onPlatformSendDispatch"
>;

export type ZaloSendOptions = ZaloSendHandoff & {
  cfg?: ChannelMessageSendTextContext["cfg"];
  mediaMaxBytes?: number;
  profile?: string;
  mediaUrl?: string;
  caption?: string;
  isGroup?: boolean;
  mediaAccess?: OutboundMediaAccess;
  mediaLocalRoots?: readonly string[];
  mediaReadFile?: (filePath: string) => Promise<Buffer>;
  textMode?: "markdown" | "plain";
  textChunkMode?: "length" | "newline";
  textChunkLimit?: number;
  textStyles?: Style[];
};

export type ZaloGroupContext = {
  name?: string;
  members?: string[];
};

export type ZaloAuthStatus = {
  connected: boolean;
  message: string;
};

export type ZalouserGroupConfig = z.input<typeof ZalouserGroupConfigSchema>;
export type ZalouserAccountConfig = z.input<typeof ZalouserAccountSchema>;
export type ZalouserConfig = z.input<typeof ZalouserConfigSchema>;

export type ResolvedZalouserAccount = {
  mediaMaxBytes?: number;
  accountId: string;
  name?: string;
  enabled: boolean;
  profile: string;
  authenticated: boolean;
  config: ZalouserAccountConfig;
};
