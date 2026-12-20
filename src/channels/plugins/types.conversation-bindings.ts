import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { SessionBindingRecord } from "../../infra/outbound/session-binding.types.js";
import type { PluginHookChannelContext } from "../../plugins/hook-channel-context.types.js";

export type ChannelConversationBindingSupport = {
  prepareFork?: (params: {
    cfg: OpenClawConfig;
    accountId: string;
    source: { conversationId: string; parentConversationId?: string; threadId?: string };
    sourceMessageId?: string;
    channelContext?: PluginHookChannelContext;
    isGroup: boolean;
    senderId?: string;
    title?: string;
    assertCurrent: () => void;
    signal?: AbortSignal;
  }) => Promise<
    | { ok: false; reason: string }
    | {
        ok: true;
        assertCurrent?: () => void;
        formatRecap?: (text: string) => Pick<ReplyPayload, "text" | "channelData" | "presentation">;
        /** Restore immutable routing fields after presentation hooks, before queue acceptance. */
        bindRecapDelivery?: (
          payload: Readonly<ReplyPayload>,
        ) => NonNullable<ReplyPayload["channelData"]>;
        create: (targetSessionKey: string) => Promise<{
          binding: SessionBindingRecord;
          url?: string;
          notice?: string;
        }>;
      }
  >;
  supportsCurrentConversationBinding?: boolean;
  isCurrentConversationBindingSupported?: (params: { accountId: string }) => boolean;
  bindingStore?: "adapter";
  defaultTopLevelPlacement?: "current" | "child";
  resolveConversationRef?: (params: {
    accountId?: string | null;
    conversationId: string;
    parentConversationId?: string;
    threadId?: string | number | null;
  }) => {
    conversationId: string;
    parentConversationId?: string;
  } | null;
  buildBoundReplyPayload?: (params: {
    operation: "acp-spawn";
    placement: "current" | "child";
    conversation: {
      channel: string;
      accountId?: string | null;
      conversationId: string;
      parentConversationId?: string;
    };
  }) =>
    | Pick<ReplyPayload, "channelData" | "delivery" | "presentation">
    | null
    | Promise<Pick<ReplyPayload, "channelData" | "delivery" | "presentation"> | null>;
  buildModelOverrideParentCandidates?: (params: {
    parentConversationId?: string | null;
  }) => string[] | null | undefined;
  shouldStripThreadFromAnnounceOrigin?: (params: {
    requester: {
      channel?: string;
      to?: string;
      threadId?: string | number;
    };
    entry: {
      channel?: string;
      to?: string;
      threadId?: string | number;
    };
  }) => boolean;
  /** @deprecated Use setIdleTimeoutBySessionKeyAsync; final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
  setIdleTimeoutBySessionKey?: (params: {
    targetSessionKey: string;
    accountId?: string | null;
    idleTimeoutMs: number;
  }) => Array<{
    boundAt: number;
    lastActivityAt: number;
    idleTimeoutMs?: number;
    maxAgeMs?: number;
  }>;
  /** @deprecated Use setMaxAgeBySessionKeyAsync; final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
  setMaxAgeBySessionKey?: (params: {
    targetSessionKey: string;
    accountId?: string | null;
    maxAgeMs: number;
  }) => ReturnType<NonNullable<ChannelConversationBindingSupport["setIdleTimeoutBySessionKey"]>>;
  setIdleTimeoutBySessionKeyAsync?: (
    params: Parameters<
      NonNullable<ChannelConversationBindingSupport["setIdleTimeoutBySessionKey"]>
    >[0],
  ) => Promise<
    ReturnType<NonNullable<ChannelConversationBindingSupport["setIdleTimeoutBySessionKey"]>>
  >;
  setMaxAgeBySessionKeyAsync?: (
    params: Parameters<NonNullable<ChannelConversationBindingSupport["setMaxAgeBySessionKey"]>>[0],
  ) => Promise<ReturnType<NonNullable<ChannelConversationBindingSupport["setMaxAgeBySessionKey"]>>>;
  createManager?: (params: { cfg: OpenClawConfig; accountId?: string | null }) =>
    | {
        stop: () => void | Promise<void>;
      }
    | Promise<{
        stop: () => void | Promise<void>;
      }>;
};
