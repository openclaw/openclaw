import { resolveHumanDelayConfig } from "openclaw/plugin-sdk/agent-runtime";
import type {
  BuiltChannelInboundEventContext,
  ChannelBotLoopProtectionFacts,
  ChannelInboundTurnPlan,
} from "openclaw/plugin-sdk/channel-inbound";
import { bindIngressLifecycleToReplyOptions } from "openclaw/plugin-sdk/channel-outbound";
import { resolveInboundLastRouteSessionKey } from "openclaw/plugin-sdk/routing";
import type { MattermostPost } from "./client.js";
import { normalizeMattermostAllowEntry } from "./ingress-identity.js";
import {
  formatMattermostFinalDeliveryOutcomeLog,
  resolveMattermostReplyRootId,
} from "./monitor-context.js";
import type { MattermostEventPlan } from "./monitor-event-plan.js";
import type { MattermostIngressLifecycle } from "./monitor-ingress.js";
import { createMattermostPreviewTurn } from "./monitor-preview-turn.js";
import type { MattermostMonitorContext } from "./monitor-types.js";
import { deliverMattermostReplyPayload } from "./reply-delivery.js";
import type { HistoryEntry } from "./runtime-api.js";
import { createChannelMessageReplyPipeline } from "./runtime-api.js";
import { sendMessageMattermost } from "./send.js";
import { recordMattermostThreadParticipation } from "./thread-participation.js";

type MattermostInboundTurnParams = {
  post: MattermostPost;
  rawText: string;
  ctxPayload: BuiltChannelInboundEventContext;
  eventPlan: MattermostEventPlan;
  historyKey: string | null;
  historyLimit: number;
  channelHistories: Map<string, HistoryEntry[]>;
  pinnedMainDmOwner: string | null;
  botLoopProtection?: ChannelBotLoopProtectionFacts;
  turnAdoptionLifecycle?: MattermostIngressLifecycle;
};

export async function dispatchMattermostInboundTurn(
  monitor: MattermostMonitorContext,
  params: MattermostInboundTurnParams,
): Promise<void> {
  const { account, cfg, core, runtime } = monitor;
  const {
    botLoopProtection,
    channelHistories,
    ctxPayload,
    eventPlan,
    historyKey,
    historyLimit,
    pinnedMainDmOwner,
    post,
    rawText,
    turnAdoptionLifecycle,
  } = params;
  const { channelId, kind, route, senderId, thread, to } = eventPlan;
  const { effectiveReplyToId } = thread;
  const {
    replyOptions,
    replyPipeline: baseReplyPipeline,
    tableMode,
    textLimit,
  } = eventPlan.createReplyPlan();
  const { onModelSelected, typingCallbacks, resolveResponsePrefix, ...dispatcherPipeline } =
    createChannelMessageReplyPipeline({
      cfg,
      agentId: route.agentId,
      channel: "mattermost",
      accountId: account.accountId,
      typing: baseReplyPipeline.typing,
    });
  const preview = createMattermostPreviewTurn({
    monitor,
    eventPlan,
    tableMode,
    textLimit,
    baseDisableBlockStreaming: replyOptions.disableBlockStreaming,
    resolveResponsePrefix,
    recordThreadParticipation:
      kind !== "direct" && effectiveReplyToId
        ? () =>
            recordMattermostThreadParticipation(account.accountId, channelId, effectiveReplyToId)
        : undefined,
    deliverPayload: async (resolvedPayload) => {
      const deliveryResult = await deliverMattermostReplyPayload({
        core,
        cfg,
        payload: resolvedPayload,
        channelId,
        accountId: account.accountId,
        agentId: route.agentId,
        replyToId: resolveMattermostReplyRootId({
          kind,
          threadRootId: effectiveReplyToId,
          replyToId: resolvedPayload.replyToId,
        }),
        textLimit,
        tableMode,
        sendMessage: sendMessageMattermost,
      });
      const deliveryLog = formatMattermostFinalDeliveryOutcomeLog({
        outcome: deliveryResult.outcome,
        payload: resolvedPayload,
        to,
        accountId: account.accountId,
        agentId: route.agentId,
      });
      if (deliveryLog) {
        runtime.log?.(deliveryLog);
      }
      return deliveryResult;
    },
  });
  const dispatcherOptions: NonNullable<ChannelInboundTurnPlan["dispatcherOptions"]> = {
    ...dispatcherPipeline,
    humanDelay: resolveHumanDelayConfig(cfg, route.agentId),
    typingCallbacks,
  };
  const delivery: ChannelInboundTurnPlan["delivery"] = {
    observeMessageSent: true,
    deliver: preview.deliver,
    onError: (err, info) => {
      runtime.error?.(`mattermost ${info.kind} reply failed: ${String(err)}`);
    },
  };
  const inboundLastRouteSessionKey = resolveInboundLastRouteSessionKey({
    route,
    sessionKey: route.sessionKey,
  });

  try {
    await core.channel.inbound.run({
      channel: "mattermost",
      accountId: route.accountId,
      raw: post,
      log: (event) => {
        if (event.reason === "bot-loop-protection") {
          runtime.log?.(
            `mattermost: drop bot post (bot-loop-protection channel=${channelId} sender=${senderId})`,
          );
        }
      },
      adapter: {
        ingest: () => ({
          id: post.id ?? `${to}:${Date.now()}`,
          timestamp: post.create_at ?? undefined,
          rawText,
          textForAgent: ctxPayload.BodyForAgent,
          textForCommands: ctxPayload.CommandBody,
          raw: post,
        }),
        resolveTurn: () => ({
          cfg,
          channel: "mattermost",
          accountId: route.accountId,
          route: {
            agentId: route.agentId,
            dmScope: route.dmScope,
            sessionKey: route.sessionKey,
          },
          ctxPayload,
          botLoopProtection,
          record: {
            updateLastRoute:
              kind === "direct"
                ? {
                    sessionKey: inboundLastRouteSessionKey,
                    channel: "mattermost",
                    to,
                    accountId: route.accountId,
                    mainDmOwnerPin:
                      inboundLastRouteSessionKey === route.mainSessionKey && pinnedMainDmOwner
                        ? {
                            ownerRecipient: pinnedMainDmOwner,
                            senderRecipient: normalizeMattermostAllowEntry(senderId),
                            onSkip: ({ ownerRecipient, senderRecipient }) => {
                              monitor.logVerboseMessage(
                                `mattermost: skip main-session last route for ${senderRecipient} (pinned owner ${ownerRecipient})`,
                              );
                            },
                          }
                        : undefined,
                  }
                : undefined,
            onRecordError: (err) => {
              monitor.logVerboseMessage(
                `mattermost: failed updating session meta id=${post.id ?? "unknown"}: ${String(err)}`,
              );
            },
          },
          history: {
            isGroup: Boolean(historyKey),
            historyKey: historyKey ?? undefined,
            historyMap: channelHistories,
            limit: historyLimit,
          },
          dispatcherOptions,
          delivery,
          replyOptions: {
            ...(turnAdoptionLifecycle
              ? bindIngressLifecycleToReplyOptions(turnAdoptionLifecycle)
              : {}),
            ...preview.replyOptions,
            onModelSelected,
          },
        }),
      },
    });
  } finally {
    await preview.cleanup();
  }
}
