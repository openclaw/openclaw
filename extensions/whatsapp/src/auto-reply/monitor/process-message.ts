import type { AckReactionHandle } from "openclaw/plugin-sdk/channel-feedback";
import {
  type buildChannelInboundEventContext,
  type ChannelInboundTurnPlan,
  formatMediaPlaceholderText,
  runChannelInboundEvent,
} from "openclaw/plugin-sdk/channel-inbound";
import { bindIngressLifecycleToReplyOptions } from "openclaw/plugin-sdk/channel-outbound";
import {
  createInternalHookEvent,
  deriveInboundMessageHookContext,
  fireAndForgetBoundedHook,
  toInternalMessageReceivedContext,
  toPluginMessageContext,
  toPluginMessageReceivedEvent,
  triggerInternalHook,
} from "openclaw/plugin-sdk/hook-runtime";
import { formatAudioTranscriptForAgent } from "openclaw/plugin-sdk/media-understanding-runtime";
import { getGlobalHookRunner } from "openclaw/plugin-sdk/plugin-runtime";
import { resolveBatchedReplyThreadingPolicy } from "openclaw/plugin-sdk/reply-reference";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import {
  getIdentityAliasIds,
  getPrimaryIdentityId,
  getSelfIdentity,
  getSenderIdentity,
} from "../../identity.js";
import {
  resolveWhatsAppCommandAuthorized,
  resolveWhatsAppInboundPolicy,
} from "../../inbound-policy.js";
import type { WhatsAppInboundAdmission } from "../../inbound/admission.js";
import { resolveWhatsAppIngressLifecycle } from "../../inbound/ingress-lifecycle.js";
import type { AdmittedWebInboundMessage } from "../../inbound/types.js";
import { formatError } from "../../session.js";
import { deliverWebReply } from "../deliver-reply.js";
import { whatsappInboundLog } from "../loggers.js";
import { maybeSendAckReaction, maybeSendJoinedReaction } from "./ack-reaction.js";
import { hasWhatsAppAudioBody, transcribeWhatsAppAudioMessage } from "./audio-preflight.js";
import {
  groupHistoryScope,
  renderGroupHistoryBody,
  isWhatsAppGroupHistorySenderVisible,
  resolveVisibleWhatsAppGroupHistory,
  resolveVisibleWhatsAppReplyContext,
  restoreGroupHistory,
  snapshotGroupHistory,
  type GroupHistoryEntry,
} from "./inbound-context.js";
import {
  buildWhatsAppInboundTransportContext,
  createWhatsAppReplyPlan,
  prepareWhatsAppInboundContext,
  resolveWhatsAppDmRouteTarget,
  updateWhatsAppMainLastRoute,
} from "./inbound-dispatch.js";
import { trackBackgroundTask, updateLastRouteInBackground } from "./last-route.js";
import { formatInboundEnvelope as formatWhatsAppInboundEnvelope } from "./message-line.runtime.js";
import {
  buildHistoryContextFromEntries,
  createChannelMessageReplyPipeline,
  formatInboundEnvelope,
  logVerbose,
  normalizeE164,
  resolveChannelContextVisibilityMode,
  resolveInboundSessionEnvelopeContextAsync,
  resolveIdentityNamePrefix,
  resolvePinnedMainDmOwnerFromAllowlist,
  isControlCommandMessage,
  shouldComputeCommandAuthorized,
  shouldLogVerbose,
  type getChildLogger,
  type getReplyFromConfig,
  type LoadConfigFn,
  type resolveAgentRoute,
} from "./runtime-api.js";
import {
  createWhatsAppStatusReactionController,
  type StatusReactionController,
} from "./status-reaction.js";

function mapWhatsAppIngressToTurnAdmission(ingress: WhatsAppInboundAdmission["ingress"]) {
  const reason = ingress.reasonCode;
  if (ingress.admission === "dispatch") {
    return { kind: "dispatch" as const, reason };
  }
  if (ingress.admission === "observe") {
    return { kind: "observeOnly" as const, reason };
  }
  if (ingress.admission === "skip") {
    return { kind: "handled" as const, reason };
  }
  return { kind: "drop" as const, reason, recordHistory: false };
}

export async function processMessage(params: {
  cfg: ReturnType<LoadConfigFn>;
  msg: AdmittedWebInboundMessage;
  route: ReturnType<typeof resolveAgentRoute>;
  groupHistoryKey: string;
  groupHistories: Map<string, GroupHistoryEntry[]>;
  groupMemberNames: Map<string, Map<string, string>>;
  connectionId: string;
  verbose: boolean;
  maxMediaBytes: number;
  replyResolver: typeof getReplyFromConfig;
  replyLogger: ReturnType<typeof getChildLogger>;
  backgroundTasks: Set<Promise<unknown>>;
  groupHistory?: ReturnType<typeof snapshotGroupHistory> | null;
  groupHistoryLimit?: number;
  ackAlreadySent?: boolean;
  ackReaction?: AckReactionHandle | null;
  statusReactionController?: StatusReactionController | null;
  isBroadcast?: boolean;
  preflightAudioTranscript?: string | null;
  buildContext: typeof buildChannelInboundEventContext;
  dispatchReplyFromConfig?: NonNullable<ChannelInboundTurnPlan["dispatchReplyFromConfig"]>;
  onDirectDispatch?: () => void;
}) {
  const admission = params.msg.admission;
  if (admission.ingress.admission !== "dispatch" && admission.ingress.admission !== "observe") {
    return false;
  }
  const ingressLifecycle = resolveWhatsAppIngressLifecycle(params.msg);
  const ingressHistory = ingressLifecycle?.groupHistory;
  const admittedGroupHistory =
    params.groupHistory !== null ? ingressHistory?.read(params.route.sessionKey) : undefined;
  const conversationId = admission.conversation.id;
  const conversationKind = admission.conversation.kind;
  const self = getSelfIdentity(params.msg);
  const inboundPolicy = resolveWhatsAppInboundPolicy({
    cfg: params.cfg,
    accountId: params.route.accountId ?? admission.accountId,
    selfE164: self.e164 ?? null,
  });
  const account = inboundPolicy.account;
  const contextVisibilityMode = resolveChannelContextVisibilityMode({
    cfg: params.cfg,
    channel: "whatsapp",
    accountId: account.accountId,
  });
  const { storePath, envelopeOptions, previousTimestamp } =
    await resolveInboundSessionEnvelopeContextAsync({
      cfg: params.cfg,
      agentId: params.route.agentId,
      sessionKey: params.route.sessionKey,
    });
  let audioTranscript: string | undefined = params.preflightAudioTranscript ?? undefined;
  if (
    params.preflightAudioTranscript === undefined &&
    hasWhatsAppAudioBody(params.msg) &&
    params.msg.payload.media?.path
  ) {
    try {
      audioTranscript = await transcribeWhatsAppAudioMessage(params.cfg, params.msg, params.route);
    } catch {
      if (shouldLogVerbose()) {
        logVerbose("whatsapp: audio preflight transcription failed, keeping structured audio");
      }
    }
  }

  const msgForAgent: AdmittedWebInboundMessage =
    audioTranscript !== undefined
      ? {
          ...params.msg,
          payload: {
            ...params.msg.payload,
            body: formatAudioTranscriptForAgent(audioTranscript),
          },
        }
      : params.msg;
  const visibleReplyTo = resolveVisibleWhatsAppReplyContext({
    msg: params.msg,
    authDir: account.authDir,
    mode: contextVisibilityMode,
    groupPolicy: inboundPolicy.groupPolicy,
    groupAllowFrom: inboundPolicy.groupAllowFrom,
  });

  let replyContext: string | null = null;
  if (visibleReplyTo?.body) {
    const replySender =
      visibleReplyTo.sender?.label ?? visibleReplyTo.sender?.e164 ?? "unknown sender";
    const idPart = visibleReplyTo.id ? ` id:${visibleReplyTo.id}` : "";
    replyContext = `[Replying to ${replySender}${idPart}]\n${visibleReplyTo.body}\n[/Replying]`;
  }
  const envelopeSender = getSenderIdentity(msgForAgent);
  let combinedBody = formatWhatsAppInboundEnvelope({
    channel: "WhatsApp",
    from: conversationKind === "group" ? conversationId : conversationId.replace(/^whatsapp:/, ""),
    timestamp: msgForAgent.event.timestamp,
    body: `${msgForAgent.payload.body}${replyContext ? `\n\n${replyContext}` : ""}`,
    chatType: conversationKind,
    sender: {
      name: envelopeSender.name ?? undefined,
      e164: envelopeSender.e164 ?? undefined,
      id: getPrimaryIdentityId(envelopeSender) ?? undefined,
    },
    previousTimestamp,
    envelope: envelopeOptions,
    fromMe: msgForAgent.platform.fromMe,
  });
  using snapshot =
    conversationKind === "group" && params.groupHistory === undefined
      ? snapshotGroupHistory(
          params.groupHistories,
          params.groupHistoryKey,
          admission.ingress.admission === "dispatch",
        )
      : undefined;
  const historySnapshot = params.groupHistory ?? snapshot;
  const unread = historySnapshot?.entries ?? [];
  const historyLimit = params.groupHistoryLimit ?? 0;
  const historyVisibility = {
    mode: contextVisibilityMode,
    groupPolicy: inboundPolicy.groupPolicy,
    groupAllowFrom: [...inboundPolicy.groupAllowFrom],
    authDir: account.authDir,
  };
  const eligibleRows =
    conversationKind === "group" && historyLimit > 0
      ? resolveVisibleWhatsAppGroupHistory({
          history: admittedGroupHistory
            ? [...unread, ...restoreGroupHistory(admittedGroupHistory)]
            : unread,
          ...historyVisibility,
        })
      : [];
  const visibleRows = conversationKind === "group" ? eligibleRows.slice(-historyLimit) : undefined;
  const visibleGroupHistory = visibleRows?.map(({ entry }) => entry);
  if (conversationKind === "group") {
    const history = visibleGroupHistory ?? [];
    if (history.length > 0) {
      combinedBody = buildHistoryContextFromEntries({
        entries: history,
        currentMessage: combinedBody,
        excludeLast: false,
        formatEntry: (entry) => {
          return formatInboundEnvelope({
            channel: "WhatsApp",
            from: conversationId,
            timestamp: entry.timestamp,
            body: [renderGroupHistoryBody(entry), formatMediaPlaceholderText(entry.media ?? [])]
              .filter(Boolean)
              .join("\n"),
            chatType: "group",
            senderLabel: entry.sender,
            envelope: envelopeOptions,
          });
        },
      });
    }
  }

  const statusReactionController =
    params.statusReactionController ??
    (params.cfg.messages?.statusReactions?.enabled === true && !params.ackAlreadySent
      ? await createWhatsAppStatusReactionController({
          cfg: params.cfg,
          msg: params.msg,
          agentId: params.route.agentId,
          sessionKey: params.route.sessionKey,
          verbose: params.verbose,
        })
      : null);

  if (statusReactionController && !params.statusReactionController) {
    void statusReactionController.setQueued();
  }

  let ackReaction = params.ackReaction;
  if (!statusReactionController && !ackReaction && params.ackAlreadySent !== true) {
    ackReaction = await maybeSendAckReaction({
      cfg: params.cfg,
      msg: params.msg,
      agentId: params.route.agentId,
      sessionKey: params.route.sessionKey,
      verbose: params.verbose,
      warn: params.replyLogger.warn.bind(params.replyLogger),
    });
  }

  const kindLabel = params.msg.payload.media?.type ? `, ${params.msg.payload.media?.type}` : "";
  whatsappInboundLog.info(
    `Inbound message ${conversationId} -> ${params.msg.platform.recipientJid} (${conversationKind}${kindLabel}, ${combinedBody.length} chars)`,
  );

  const sender = getSenderIdentity(params.msg);
  const commandBody = params.msg.payload.commandBody ?? params.msg.payload.body;
  const dmRouteTarget = resolveWhatsAppDmRouteTarget({
    msg: params.msg,
    senderE164: sender.e164 ?? undefined,
    normalizeE164,
  });
  const shouldCheckCommandAuth =
    !params.msg.forwarded && shouldComputeCommandAuthorized(commandBody, params.cfg);
  const isTextCommand = !params.msg.forwarded && isControlCommandMessage(commandBody, params.cfg);
  const commandAuthorized = shouldCheckCommandAuth
    ? await resolveWhatsAppCommandAuthorized({
        cfg: params.cfg,
        msg: params.msg,
        policy: inboundPolicy,
        authDir: account.authDir,
      })
    : undefined;
  const { onModelSelected, ...replyPipeline } = createChannelMessageReplyPipeline({
    cfg: params.cfg,
    agentId: params.route.agentId,
    channel: "whatsapp",
    accountId: params.route.accountId,
  });
  const configuredResponsePrefix = params.cfg.messages?.responsePrefix;
  const responsePrefix =
    replyPipeline.responsePrefix ??
    (configuredResponsePrefix === "auto"
      ? resolveIdentityNamePrefix(params.cfg, params.route.agentId)
      : configuredResponsePrefix) ??
    (conversationKind !== "group" && inboundPolicy.isSelfChat
      ? resolveIdentityNamePrefix(params.cfg, params.route.agentId)
      : undefined);
  const replyThreading = resolveBatchedReplyThreadingPolicy(
    account.replyToMode ?? "off",
    params.msg.event.isBatched === true,
  );

  const conversationPrompts = conversationKind === "group" ? account.groups : account.direct;
  const promptTargetId =
    conversationKind === "group" ? conversationId : (dmRouteTarget ?? conversationId);
  const selectedPrompt = promptTargetId
    ? (conversationPrompts?.[promptTargetId]?.systemPrompt ??
      conversationPrompts?.["*"]?.systemPrompt)
    : undefined;
  const conversationSystemPrompt = selectedPrompt?.trim() || undefined;

  const prepared = await prepareWhatsAppInboundContext({
    authDir: account.authDir,
    bodyForAgent: msgForAgent.payload.body,
    combinedBody,
    command: {
      kind: isTextCommand ? "text-slash" : "normal",
      body: commandBody,
      ...(commandAuthorized !== undefined ? { authorized: commandAuthorized } : {}),
    },
    groupHistory: visibleGroupHistory,
    groupHistoryLimit: params.groupHistoryLimit,
    groupMemberRoster: params.groupMemberNames.get(params.groupHistoryKey),
    groupSystemPrompt: conversationSystemPrompt,
    msg: params.msg,
    rawBody: commandBody,
    route: params.route,
    buildContext: params.buildContext,
    sender: {
      id: getPrimaryIdentityId(sender) ?? undefined,
      aliases: getIdentityAliasIds(sender),
      name: sender.name ?? undefined,
      e164: sender.e164 ?? undefined,
    },
    ...(audioTranscript !== undefined ? { transcript: audioTranscript } : {}),
    ...(audioTranscript !== undefined ? { mediaTranscribedIndexes: [0] } : {}),
    replyThreading,
    visibleReplyTo: visibleReplyTo ?? undefined,
    suppressMessageReceivedHooks: true,
  });
  const { inbound, turnInput, ctxPayload } = prepared;
  const turnAdmission = mapWhatsAppIngressToTurnAdmission(
    inbound.channelIngress?.ingress ?? admission.ingress,
  );
  const transport = buildWhatsAppInboundTransportContext(params.msg);
  const turnAdoptionLifecycle = ingressLifecycle
    ? bindIngressLifecycleToReplyOptions(ingressLifecycle).turnAdoptionLifecycle
    : undefined;
  const hookConfig = params.cfg;
  const hookAccountId = params.route.accountId;
  const hookSessionKey = params.route.sessionKey;
  const channelConfig = hookConfig.channels?.whatsapp;
  const accountConfig = hookAccountId ? channelConfig?.accounts?.[hookAccountId] : undefined;
  if (
    accountConfig?.pluginHooks?.messageReceived ??
    channelConfig?.pluginHooks?.messageReceived ??
    false
  ) {
    const hookLimits = {
      maxConcurrency: 8,
      maxQueue: 128,
      timeoutMs: resolveTimeoutMs("plugin.whatsapp.message-received-hook", 2_000, hookConfig),
    };
    const canonical = deriveInboundMessageHookContext(ctxPayload);
    const hookRunner = getGlobalHookRunner();
    if (hookRunner?.hasHooks("message_received")) {
      fireAndForgetBoundedHook(
        () =>
          hookRunner.runMessageReceived(
            toPluginMessageReceivedEvent(canonical),
            toPluginMessageContext(canonical),
          ),
        "whatsapp: message_received plugin hook failed",
        undefined,
        hookLimits,
      );
    }
    fireAndForgetBoundedHook(
      () =>
        triggerInternalHook(
          createInternalHookEvent(
            "message",
            "received",
            hookSessionKey,
            toInternalMessageReceivedContext(canonical),
          ),
        ),
      "whatsapp: message_received internal hook failed",
      undefined,
      hookLimits,
    );
  }

  const pinnedMainDmRecipient = resolvePinnedMainDmOwnerFromAllowlist({
    dmScope: params.cfg.session?.dmScope,
    allowFrom: inboundPolicy.configuredAllowFrom,
    normalizeEntry: normalizeE164,
  });
  updateWhatsAppMainLastRoute({
    backgroundTasks: params.backgroundTasks,
    cfg: params.cfg,
    ctx: ctxPayload,
    dmRouteTarget,
    pinnedMainDmRecipient,
    route: params.route,
    updateLastRoute: updateLastRouteInBackground,
    warn: params.replyLogger.warn.bind(params.replyLogger),
  });
  let finalizeReply: ReturnType<typeof createWhatsAppReplyPlan>["finalize"] | undefined;

  const turnResult = await runChannelInboundEvent({
    channel: "whatsapp",
    accountId: params.route.accountId,
    raw: inbound,
    ...(turnAdoptionLifecycle ? { turnAdoptionLifecycle } : {}),
    adapter: {
      ingest: () => turnInput,
      preflight: () => ({ admission: turnAdmission }),
      onFinalize: async (result) => {
        await ingressHistory?.settled();
        if (!result.dispatched || turnAdmission.kind !== "dispatch") {
          return;
        }
        const dispatch = result.dispatchResult;
        if (
          dispatch.commandReply ||
          dispatch.queueCapRejected ||
          dispatch.collaborativeSteeringRefused ||
          dispatch.beforeAgentRunBlocked
        ) {
          if (admittedGroupHistory && visibleGroupHistory?.length) {
            historySnapshot?.keepUnread(visibleGroupHistory, historyLimit);
          }
          return;
        }
        historySnapshot?.markConsumed();
      },
      resolveTurn: () => {
        const { finalize, ...replyPlan } = createWhatsAppReplyPlan({
          cfg: params.cfg,
          connectionId: params.connectionId,
          context: ctxPayload,
          deliverReply: deliverWebReply,
          maxMediaBytes: params.maxMediaBytes,
          conversationId,
          onModelSelected,
          replyLogger: params.replyLogger,
          replyPipeline: {
            ...replyPipeline,
            responsePrefix,
          },
          replyResolver: params.replyResolver,
          route: params.route,
          statusReactionController,
          transport,
          turnAdoptionLifecycle,
        });
        finalizeReply = finalize;
        return {
          cfg: params.cfg,
          channel: "whatsapp",
          accountId: params.route.accountId,
          route: { agentId: params.route.agentId, sessionKey: params.route.sessionKey },
          ctxPayload,
          dispatchReplyFromConfig: params.dispatchReplyFromConfig,
          record: {
            onRecordError: (err) => {
              params.replyLogger.warn(
                {
                  error: formatError(err),
                  storePath,
                  sessionKey: params.route.sessionKey,
                },
                "failed updating session meta",
              );
            },
            trackSessionMetaTask: (task) => {
              trackBackgroundTask(params.backgroundTasks, task);
            },
          },
          ...replyPlan,
          replyOptions: {
            ...replyPlan.replyOptions,
            ...(params.groupHistory !== null &&
            visibleRows &&
            turnAdmission.kind === "dispatch" &&
            (historyLimit > 0 || ingressHistory !== undefined || visibleReplyTo !== null)
              ? {
                  pendingGroupHistory: {
                    ...groupHistoryScope(
                      params.groupHistories,
                      params.groupHistoryKey,
                      account.authDir,
                      inbound.message.inboundHistory ?? [],
                      visibleRows,
                      visibleReplyTo,
                      admittedGroupHistory?.replyTarget,
                    ),
                    truncated:
                      admittedGroupHistory &&
                      historyLimit > 0 &&
                      (admittedGroupHistory.truncated || eligibleRows.length > historyLimit),
                    limit: historyLimit,
                    capture: ingressHistory
                      ? (history) => {
                          const checkpoint = ingressHistory.capture(
                            params.route.sessionKey,
                            history,
                            params.msg.event.revision ? [ingressHistory.ingressId] : undefined,
                          );
                          trackBackgroundTask(params.backgroundTasks, checkpoint);
                          return checkpoint;
                        }
                      : undefined,
                    rowCount: visibleRows.length,
                    includesSender: isWhatsAppGroupHistorySenderVisible.bind(
                      null,
                      historyVisibility,
                    ),
                  },
                }
              : {}),
          },
        };
      },
    },
  });
  if (!turnResult.dispatched) {
    return false;
  }
  if (turnResult.admission.kind === "dispatch" && conversationKind === "direct") {
    params.onDirectDispatch?.();
  }
  const { dispatchResult } = turnResult;
  if (
    dispatchResult.deferredToActiveRun === "steer" &&
    turnResult.admission.kind === "dispatch" &&
    !dispatchResult.sendPolicyDenied &&
    dispatchResult.sourceReplyDeliveryMode !== "message_tool_only" &&
    !statusReactionController &&
    !params.isBroadcast
  ) {
    void maybeSendJoinedReaction({
      cfg: params.cfg,
      msg: params.msg,
      verbose: params.verbose,
      ackReaction,
    });
  }
  return finalizeReply?.(dispatchResult) ?? false;
}
