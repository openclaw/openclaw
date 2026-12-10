import {
  buildChannelOutboundSessionRoute,
  buildThreadAwareOutboundSessionRoute,
  createChatChannelPlugin,
} from "openclaw/plugin-sdk/channel-core";
import type { ChannelPlugin } from "openclaw/plugin-sdk/channel-core";
import {
  createChannelMessageAdapterFromOutbound,
  createMessageReceiptFromOutboundResults,
  defineChannelMessageAdapter,
} from "openclaw/plugin-sdk/channel-outbound";
import {
  createComputedAccountStatusAdapter,
  createDefaultChannelRuntimeState,
} from "openclaw/plugin-sdk/status-helpers";
import {
  CLICKCLACK_CHANNEL_ID,
  clickClackConfigAdapter,
  clickClackMeta,
  DEFAULT_ACCOUNT_ID,
} from "./channel-config.js";
import { clickClackConfigSchema } from "./config-schema.js";
import { startClickClackGatewayAccount } from "./gateway.js";
import {
  reconcileClickClackUnknownSend,
  sendClickClackMedia,
  sendClickClackText,
} from "./outbound.js";
import { collectRuntimeConfigAssignments, secretTargetRegistryEntries } from "./secret-contract.js";
import { clickClackSetupContract } from "./setup-core.js";
import { clickClackSetupWizard } from "./setup-surface.js";
import { buildClickClackTarget, parseClickClackTarget } from "./target.js";
import type { CoreConfig, ResolvedClickClackAccount } from "./types.js";

const CHANNEL_ID = CLICKCLACK_CHANNEL_ID;

function normalizeClickClackTargetSafe(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return undefined;
  }
  try {
    return buildClickClackTarget(parseClickClackTarget(trimmed));
  } catch {
    return undefined;
  }
}

const clickClackTextMessageAdapter = createChannelMessageAdapterFromOutbound<CoreConfig>({
  outbound: {
    sendText: async (ctx) => ({
      channel: CHANNEL_ID,
      ...(await sendClickClackText(ctx)),
    }),
  },
});

const clickClackMessageAdapter = defineChannelMessageAdapter({
  id: CHANNEL_ID,
  durableFinal: {
    capabilities: {
      text: true,
      media: true,
      replyTo: true,
      thread: true,
      messageSendingHooks: true,
      reconcileUnknownSend: true,
    },
    reconcileUnknownSendKinds: { text: true, media: true },
    reconcileUnknownSend: reconcileClickClackUnknownSend,
  },
  send: {
    ...clickClackTextMessageAdapter.send,
    media: async (ctx) => {
      const messageId = await sendClickClackMedia({
        ...ctx,
        cfg: ctx.cfg as CoreConfig,
      });
      const threadId = ctx.threadId == null ? undefined : String(ctx.threadId);
      const replyToId = ctx.replyToId ?? undefined;
      return {
        messageId,
        receipt: createMessageReceiptFromOutboundResults({
          results: [{ channel: CHANNEL_ID, messageId }],
          threadId,
          replyToId,
          kind: "media",
        }),
      };
    },
  },
});

export const clickClackPlugin: ChannelPlugin<ResolvedClickClackAccount> = createChatChannelPlugin({
  base: {
    id: CHANNEL_ID,
    meta: clickClackMeta,
    capabilities: {
      chatTypes: ["direct", "group"],
      threads: true,
      media: true,
      blockStreaming: true,
    },
    reload: { configPrefixes: ["channels.clickclack"] },
    configSchema: clickClackConfigSchema,
    config: clickClackConfigAdapter,
    setupContract: clickClackSetupContract,
    setupWizard: clickClackSetupWizard,
    secrets: {
      secretTargetRegistryEntries,
      collectRuntimeConfigAssignments,
    },
    messaging: {
      targetPrefixes: ["clickclack", "cc"],
      normalizeTarget: (raw) => buildClickClackTarget(parseClickClackTarget(raw)),
      inferTargetChatType: ({ to }) => parseClickClackTarget(to).chatType,
      targetResolver: {
        looksLikeId: (raw) => raw.trim().length > 0,
        hint: "<channel:name|dm:usr_id|thread:msg_id>",
      },
      resolveOutboundSessionRoute: ({
        cfg,
        agentId,
        accountId,
        target,
        replyToId,
        threadId,
        currentSessionKey,
      }) => {
        const parsed = parseClickClackTarget(target);
        const baseRoute = buildChannelOutboundSessionRoute({
          cfg,
          agentId,
          channel: CHANNEL_ID,
          accountId,
          recipientSessionExact: parsed.kind === "dm",
          peer: {
            kind: parsed.chatType === "direct" ? "direct" : "channel",
            id: buildClickClackTarget(parsed),
          },
          chatType: parsed.chatType,
          from: `clickclack:${accountId ?? DEFAULT_ACCOUNT_ID}`,
          to: buildClickClackTarget(parsed),
        });
        return buildThreadAwareOutboundSessionRoute({
          route: baseRoute,
          replyToId,
          threadId: threadId ?? (parsed.kind === "thread" ? parsed.id : undefined),
          currentSessionKey,
          useSuffix: false,
          canRecoverCurrentThread: () => true,
        });
      },
      resolveSessionConversation: ({ rawId }) => {
        const parsed = parseClickClackTarget(rawId);
        if (parsed.kind === "dm") {
          return null;
        }
        return {
          id: parsed.id,
          threadId: parsed.kind === "thread" ? parsed.id : undefined,
          baseConversationId: parsed.id,
          parentConversationCandidates: [parsed.id],
        };
      },
    },
    status: createComputedAccountStatusAdapter<ResolvedClickClackAccount>({
      defaultRuntime: createDefaultChannelRuntimeState(DEFAULT_ACCOUNT_ID),
      buildChannelSummary: ({ snapshot }) => ({
        ok: snapshot.configured,
        label: snapshot.configured ? "configured" : "missing config",
        detail: snapshot.baseUrl ?? "",
      }),
      resolveAccountSnapshot: ({ account }) => ({
        accountId: account.accountId,
        name: account.name,
        enabled: account.enabled,
        configured: account.configured,
        extra: {
          baseUrl: account.baseUrl,
          tokenSource: account.tokenSource,
          tokenStatus: account.tokenStatus,
        },
      }),
    }),
    gateway: {
      startAccount: startClickClackGatewayAccount,
    },
    threading: {
      resolveAutoThreadId: ({ to, toolContext, replyToId }) => {
        if (replyToId || !toolContext?.currentThreadTs) {
          return undefined;
        }
        const currentProvider = toolContext.currentChannelProvider?.trim();
        if (currentProvider && currentProvider !== CHANNEL_ID) {
          return undefined;
        }
        const normalizedTo = normalizeClickClackTargetSafe(to);
        if (!normalizedTo) {
          return undefined;
        }
        const matchesCurrentTarget = [
          toolContext.currentMessagingTarget,
          toolContext.currentChannelId,
        ].some((candidate) => normalizeClickClackTargetSafe(candidate) === normalizedTo);
        return matchesCurrentTarget ? toolContext.currentThreadTs : undefined;
      },
    },
    message: clickClackMessageAdapter,
  },
  outbound: {
    base: {
      deliveryMode: "direct",
    },
    attachedResults: {
      channel: CHANNEL_ID,
      sendText: async (ctx) => ({
        messageId: "",
        ...(await sendClickClackText({ ...ctx, cfg: ctx.cfg as CoreConfig })),
      }),
      sendMedia: async (ctx) => {
        const { mediaUrl, onDeliveryResult } = ctx;
        if (!mediaUrl) {
          throw new Error("ClickClack media send requires mediaUrl");
        }
        const messageId = await sendClickClackMedia({
          ...ctx,
          cfg: ctx.cfg as CoreConfig,
          mediaUrl,
          onDeliveryResult: onDeliveryResult
            ? ({ messageId: acceptedMessageId, receipt }) =>
                onDeliveryResult({ channel: CHANNEL_ID, messageId: acceptedMessageId, receipt })
            : undefined,
        });
        return { messageId };
      },
    },
  },
});
