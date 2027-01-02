import type {
  buildChannelInboundEventContext,
  ChannelInboundTurnPlan,
} from "openclaw/plugin-sdk/channel-inbound";
import type { OpenClawConfig, ReplyToMode } from "openclaw/plugin-sdk/config-contracts";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import type { TelegramBotInfo } from "./bot-info.js";
import type { TelegramTransport } from "./fetch.js";

export type TelegramBotOptions = {
  token: string;
  accountId?: string;
  ownerAgentId?: string;
  runtime?: RuntimeEnv;
  buildContext: typeof buildChannelInboundEventContext;
  dispatchReplyFromConfig?: NonNullable<ChannelInboundTurnPlan["dispatchReplyFromConfig"]>;
  requireMention?: boolean;
  allowFrom?: Array<string | number>;
  groupAllowFrom?: Array<string | number>;
  mediaMaxMb?: number;
  replyToMode?: ReplyToMode;
  proxyFetch?: typeof fetch;
  config?: OpenClawConfig;
  botInfo?: TelegramBotInfo;
  fetchAbortSignal?: AbortSignal;
  accountAbortSignal?: AbortSignal;
  mediaAbortSignal?: AbortSignal;
  updateOffset?: {
    lastUpdateId?: number | null;
    persistenceFloorUpdateId?: number | null;
    onUpdateId?: (updateId: number) => void | Promise<void>;
  };
  testTimings?: {
    mediaGroupFlushMs?: number;
    textFragmentGapMs?: number;
  };
  telegramTransport?: TelegramTransport;
};
