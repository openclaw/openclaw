import { normalizeE164 } from "openclaw/plugin-sdk/account-core";
import type { AckReactionHandle } from "openclaw/plugin-sdk/channel-feedback";
import {
  type buildChannelInboundEventContext,
  type ChannelInboundTurnPlan,
  resolveGroupThreadConfig,
  resolveGroupThreadMentionFacts,
  runGroupThread,
} from "openclaw/plugin-sdk/channel-inbound";
import {
  implicitMentionKindWhen,
  resolveInboundMentionDecision,
} from "openclaw/plugin-sdk/channel-mention-gating";
import { hasControlCommand } from "openclaw/plugin-sdk/command-detection";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  ensureConfiguredBindingRouteReady,
  resolveConfiguredBindingRoute,
} from "openclaw/plugin-sdk/conversation-binding-runtime";
import { createDedupeCache } from "openclaw/plugin-sdk/dedupe-runtime";
import { parseActivationCommand } from "openclaw/plugin-sdk/group-activation";
import { formatAudioTranscriptForAgent } from "openclaw/plugin-sdk/media-understanding-runtime";
import { createChannelHistoryWindow } from "openclaw/plugin-sdk/reply-history";
import type { getReplyFromConfig, MsgContext } from "openclaw/plugin-sdk/reply-runtime";
import {
  resolveAgentRoute,
  buildGroupHistoryKey,
  buildAgentSessionKey,
  deriveLastRoutePolicy,
  buildAgentMainSessionKey,
  DEFAULT_MAIN_KEY,
} from "openclaw/plugin-sdk/routing";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { resolveWhatsAppAccount } from "../../accounts.js";
import { resolveWhatsAppGroupsConfigPath } from "../../group-config-path.js";
import { resolveWhatsAppGroupSessionRoute } from "../../group-session-key.js";
import {
  getPrimaryIdentityId,
  getReplyContext,
  getSelfIdentity,
  getSenderIdentity,
  identitiesOverlap,
} from "../../identity.js";
import { resolveWhatsAppInboundPolicy } from "../../inbound-policy.js";
import { resolveWhatsAppAdmissionChannelIngress } from "../../inbound/admission.js";
import { resolveWhatsAppIngressLifecycle } from "../../inbound/ingress-lifecycle.js";
import { groupText, type AdmittedWebInboundMessage } from "../../inbound/types.js";
import { normalizeWhatsAppIngressPhone } from "../../phone-identity.js";
import { cacheInboundMessageEdit } from "../../quoted-message.js";
import { formatError } from "../../session.js";
import { jidToE164 } from "../../targets-runtime.js";
import { whatsappInboundLog } from "../loggers.js";
import { buildMentionConfig, isBotMentioned, resolveOwnerList } from "../mentions.js";
import { maybeSendAckReaction } from "./ack-reaction.js";
import { hasWhatsAppAudioBody, transcribeWhatsAppAudioMessage } from "./audio-preflight.js";
import { resolveGroupActivationFor } from "./group-activation.js";
import { noteGroupMember } from "./group-members.js";
import { warnWhatsAppGroupNotRegistered } from "./group-registry-warning.js";
import {
  editGroupHistory,
  snapshotGroupHistory,
  type GroupHistoryEntry,
} from "./inbound-context.js";
import { updateLastRouteInBackground } from "./last-route.js";
import { processMessage } from "./process-message.js";
import {
  createWhatsAppStatusReactionController,
  type StatusReactionController,
} from "./status-reaction.js";

function resolvePeerId(msg: AdmittedWebInboundMessage) {
  const admission = msg.admission;
  if (admission.conversation.kind === "group") {
    return admission.conversation.id;
  }
  const sender = getSenderIdentity(msg);
  if (sender.e164) {
    return sender.e164;
  }
  const conversationId = admission.conversation.id;
  if (conversationId.includes("@")) {
    return jidToE164(conversationId) ?? conversationId;
  }
  return normalizeE164(conversationId);
}

const MAX_GROUP_DROP_WARNINGS = 100;
const groupDropWarned = createDedupeCache({
  ttlMs: 0,
  maxSize: MAX_GROUP_DROP_WARNINGS,
});

export function createWebOnMessageHandler(params: {
  cfg: OpenClawConfig;
  loadConfig?: () => OpenClawConfig;
  verbose: boolean;
  connectionId: string;
  maxMediaBytes: number;
  groupHistoryLimit: number;
  groupHistories: Map<string, GroupHistoryEntry[]>;
  groupMemberNames: Map<string, Map<string, string>>;
  backgroundTasks: Set<Promise<unknown>>;
  replyResolver: typeof getReplyFromConfig;
  replyLogger: ReturnType<(typeof import("openclaw/plugin-sdk/runtime-env"))["getChildLogger"]>;
  buildContext: typeof buildChannelInboundEventContext;
  dispatchReplyFromConfig?: NonNullable<ChannelInboundTurnPlan["dispatchReplyFromConfig"]>;
  onDirectDispatch?: () => void;
}) {
  const withDirectSenderPeer = (
    msg: AdmittedWebInboundMessage,
    peerId: string,
  ): AdmittedWebInboundMessage => {
    const admission = msg.admission;
    if (
      admission.conversation.kind === "group" ||
      msg.platform.sender?.e164 ||
      msg.platform.senderE164 ||
      !peerId.startsWith("+")
    ) {
      return msg;
    }
    const normalized = normalizeE164(peerId);
    if (!normalized) {
      return msg;
    }
    return {
      ...msg,
      platform: {
        ...msg.platform,
        sender: { ...msg.platform.sender, e164: normalized },
        senderE164: normalized,
      },
    };
  };

  const processForRoute = async (
    cfg: OpenClawConfig,
    msg: AdmittedWebInboundMessage,
    route: ReturnType<typeof resolveAgentRoute>,
    groupHistoryKey: string,
    opts?: {
      groupHistory?: ReturnType<typeof snapshotGroupHistory> | null;
      preflightAudioTranscript?: string | null;
      ackAlreadySent?: boolean;
      ackReaction?: AckReactionHandle | null;
      statusReactionController?: StatusReactionController | null;
      isBroadcast?: boolean;
    },
  ) => {
    return processMessage({
      ...params,
      cfg,
      msg,
      route,
      groupHistoryKey,
      buildContext: params.buildContext,
      ...opts,
    });
  };

  return async (normalizedMsg: AdmittedWebInboundMessage) => {
    const canRunDirectEarlyAudioPreflight = normalizedMsg.admission.ingress.decision === "allow";
    const cfg = params.loadConfig?.() ?? params.cfg;
    const peerId = resolvePeerId(normalizedMsg);
    const msg = withDirectSenderPeer(normalizedMsg, peerId);
    const admission = msg.admission;
    if (admission.ingress.admission !== "dispatch" && admission.ingress.admission !== "observe") {
      return;
    }
    const conversationId = admission.conversation.id;
    const conversationKind = admission.conversation.kind;
    const baseRoute = resolveAgentRoute({
      cfg,
      channel: "whatsapp",
      accountId: admission.accountId,
      peer: {
        kind: conversationKind,
        id: peerId,
      },
    });
    const baseConversationRoute =
      conversationKind === "group" ? resolveWhatsAppGroupSessionRoute(baseRoute) : baseRoute;
    const routeAccountId = baseConversationRoute.accountId ?? admission.accountId;
    const account = resolveWhatsAppAccount({
      cfg,
      accountId: routeAccountId,
    });
    const baseMentionConfig = buildMentionConfig(cfg);

    const configuredRoute = resolveConfiguredBindingRoute({
      cfg,
      route: baseConversationRoute,
      channel: "whatsapp",
      accountId: routeAccountId,
      conversationId: peerId,
    });
    const route = configuredRoute.route;
    const groupHistoryKey =
      conversationKind === "group"
        ? buildGroupHistoryKey({
            channel: "whatsapp",
            accountId: route.accountId,
            peerKind: "group",
            peerId,
          })
        : route.sessionKey;

    const resolveGroupAccess = (config: OpenClawConfig) => {
      const self = getSelfIdentity(msg, account.authDir);
      const inboundPolicy = resolveWhatsAppInboundPolicy({
        cfg: config,
        accountId: admission.accountId,
        selfE164: self.e164 ?? null,
      });
      const conversationGroupPolicy = inboundPolicy.resolveConversationGroupPolicy(conversationId);
      if (conversationGroupPolicy.allowlistEnabled && !conversationGroupPolicy.allowed) {
        warnWhatsAppGroupNotRegistered({
          cfg: config,
          accountId: inboundPolicy.account.accountId,
          conversationId,
          warn: params.replyLogger.warn.bind(params.replyLogger),
        });
        logVerbose(
          `Dropping message from unregistered WhatsApp group ${conversationId}. Add the group JID to channels.whatsapp.groups, or add "*" there to admit all groups. Sender authorization still applies.`,
        );
        return undefined;
      }

      return { self, inboundPolicy };
    };
    const revision = msg.event.revision ?? (msg.event.isEdit ? "edit" : undefined);
    const revisionId = revision ? msg.event.id : undefined;
    let groupConfig = cfg;
    if (revision) {
      if (
        !revisionId ||
        conversationKind !== "group" ||
        admission.ingress.admission !== "dispatch"
      ) {
        return;
      }
      const access =
        (await resolveWhatsAppAdmissionChannelIngress(admission, {
          agentId: route.agentId,
          sessionKey: route.sessionKey,
          messageId: revisionId,
          inboundEventKind: "user_request",
        })) ?? admission.channelIngress;
      if ((access?.ingress ?? admission.ingress).admission !== "dispatch") {
        return;
      }
      groupConfig = params.loadConfig?.() ?? cfg;
    }
    const groupAccess = conversationKind === "group" ? resolveGroupAccess(groupConfig) : undefined;
    if (conversationKind === "group" && !groupAccess) {
      return;
    }
    function broadcastRoute(agentId: string) {
      const sessionKey = buildAgentSessionKey({
        agentId,
        channel: "whatsapp",
        accountId: route.accountId,
        peer: { kind: conversationKind, id: peerId },
        dmScope: cfg.session?.dmScope,
        identityLinks: cfg.session?.identityLinks,
      });
      const mainSessionKey = buildAgentMainSessionKey({ agentId, mainKey: DEFAULT_MAIN_KEY });
      const agentRoute = {
        ...route,
        agentId,
        sessionKey,
        mainSessionKey,
        lastRoutePolicy: deriveLastRoutePolicy({ sessionKey, mainSessionKey }),
      };
      return conversationKind === "group"
        ? resolveWhatsAppGroupSessionRoute(agentRoute)
        : agentRoute;
    }
    const resolveBroadcast = () =>
      configuredRoute.bindingResolution
        ? undefined
        : resolveGroupThreadConfig({ cfg, channel: "whatsapp", peerId });
    let recoveredBroadcast: ReturnType<typeof resolveBroadcast>;
    const edit = revisionId
      ? {
          messageId: revisionId,
          sender: getSenderIdentity(msg, account.authDir),
          authDir: account.authDir,
        }
      : undefined;
    if (edit) {
      const revoked = revision === "revoke";
      const history = resolveWhatsAppIngressLifecycle(msg)?.groupHistory;
      if (history?.restoredIngressIds && msg.wasMentioned && !revoked) {
        recoveredBroadcast = resolveBroadcast();
        if (recoveredBroadcast) {
          recoveredBroadcast.agents = recoveredBroadcast.agents.filter((agentId) =>
            history.read(broadcastRoute(agentId).sessionKey),
          );
          if (recoveredBroadcast.agents.length === 0) {
            return;
          }
        } else if (!history.read(route.sessionKey)) {
          return;
        }
      } else {
        const matched = await editGroupHistory(
          params.groupHistories,
          groupHistoryKey,
          edit,
          revoked ? null : groupText(msg.payload),
        );
        if (!matched) {
          return;
        }
        cacheInboundMessageEdit(
          admission.accountId,
          msg.platform.chatJid,
          edit.messageId,
          revoked
            ? null
            : {
                body: msg.payload.body,
                participant: msg.platform.senderJid,
              },
        );
        if (revoked || msg.wasMentioned === false || matched === "quote") {
          return;
        }
      }
    }
    const snapshotHistory = () =>
      snapshotGroupHistory(
        params.groupHistories,
        groupHistoryKey,
        admission.ingress.admission === "dispatch",
        edit,
      );
    using editHistory = edit ? snapshotHistory() : undefined;

    let preflightAudioTranscript: string | null | undefined;
    let deferredEcho: typeof import("./audio-preflight.runtime.js").groupAudio | undefined;
    const hasAudioBody = hasWhatsAppAudioBody(msg);
    const canRunEarlyAudioPreflight =
      conversationKind === "group" || canRunDirectEarlyAudioPreflight;
    let ackAlreadySent = false;
    let ackReaction: AckReactionHandle | null = null;
    let statusReactionController: StatusReactionController | null = null;
    let recordAcceptedConfiguredGroupRoute: (() => void) | null = null;
    const clearPreDispatchReaction = async () => {
      try {
        if (statusReactionController) {
          const controller = statusReactionController;
          statusReactionController = null;
          controller.cancelPending();
          await controller.clear();
          return;
        }
        if (ackReaction && (await ackReaction.ackReactionPromise)) {
          await ackReaction.remove();
        }
      } catch (err) {
        params.replyLogger.warn(
          { error: String(err) },
          "whatsapp: failed to clear pre-dispatch reaction after pre-dispatch rejection",
        );
      }
    };
    const transcribeAudioOnce = async () => {
      if (preflightAudioTranscript !== undefined || !hasAudioBody || !msg.payload.media?.path) {
        return;
      }
      try {
        preflightAudioTranscript =
          (await transcribeWhatsAppAudioMessage(deferredEcho?.suppress(cfg) ?? cfg, msg, route)) ??
          null;
      } catch {
        preflightAudioTranscript = null;
      }
    };
    const runAudioPreflightOnce = async () => {
      if (
        preflightAudioTranscript !== undefined ||
        !canRunEarlyAudioPreflight ||
        !hasAudioBody ||
        !msg.payload.media?.path
      ) {
        return;
      }
      if (cfg.messages?.statusReactions?.enabled === true) {
        statusReactionController = await createWhatsAppStatusReactionController({
          cfg,
          msg,
          agentId: route.agentId,
          sessionKey: route.sessionKey,
          verbose: params.verbose,
        });
        if (statusReactionController) {
          await statusReactionController.setQueued();
        }
      } else {
        ackReaction = await maybeSendAckReaction({
          cfg,
          msg,
          agentId: route.agentId,
          sessionKey: route.sessionKey,
          verbose: params.verbose,
          warn: params.replyLogger.warn.bind(params.replyLogger),
        });
        ackAlreadySent = ackReaction !== null;
      }
      await transcribeAudioOnce();
    };

    if (groupAccess) {
      const { self, inboundPolicy } = groupAccess;
      const groupSender = getSenderIdentity(msg, account.authDir);
      const metaCtx = {
        From: conversationId,
        To: msg.platform.recipientJid,
        SessionKey: route.sessionKey,
        AccountId: route.accountId,
        ChatType: conversationKind,
        ConversationLabel: conversationId,
        GroupSubject: msg.group?.subject,
        SenderName: groupSender.name ?? undefined,
        SenderId: getPrimaryIdentityId(groupSender) ?? undefined,
        SenderE164: groupSender.e164 ?? undefined,
        Provider: "whatsapp",
        Surface: "whatsapp",
        OriginatingChannel: "whatsapp",
        OriginatingTo: conversationId,
      } satisfies MsgContext;
      const recordGroupRoute = () =>
        updateLastRouteInBackground({
          cfg,
          backgroundTasks: params.backgroundTasks,
          storeAgentId: route.agentId,
          sessionKey: route.sessionKey,
          to: conversationId,
          accountId: route.accountId,
          ctx: metaCtx,
          warn: params.replyLogger.warn.bind(params.replyLogger),
        });
      recordAcceptedConfiguredGroupRoute = recordGroupRoute;

      function skipGroupMessageAndStoreHistory(verboseMessage: string, body?: string) {
        logVerbose(verboseMessage);
        if (revision) {
          return { shouldProcess: false } as const;
        }
        const senderIdentity = groupSender;
        const sender =
          senderIdentity.name && senderIdentity.e164
            ? `${senderIdentity.name} (${senderIdentity.e164})`
            : (senderIdentity.name ??
              senderIdentity.e164 ??
              getPrimaryIdentityId(senderIdentity) ??
              "Unknown");
        createChannelHistoryWindow({ historyMap: params.groupHistories }).record({
          historyKey: groupHistoryKey,
          limit: params.groupHistoryLimit,
          entry: {
            sender,
            ...(msg.group?.batchedMessages ? { batchedMessages: msg.group.batchedMessages } : {}),
            ...(msg.forwarded ? { forwarded: true as const } : {}),
            ...groupText(msg.payload, body),
            timestamp: msg.event.timestamp,
            id: msg.event.id,
            senderJid: senderIdentity.jid ?? msg.platform.senderJid,
            ...(senderIdentity.lid && senderIdentity.e164
              ? { senderE164: senderIdentity.e164 }
              : {}),
            ...(msg.payload.media
              ? {
                  media: [
                    {
                      path: msg.payload.media.path,
                      url: msg.payload.media.url ?? msg.payload.media.path,
                      contentType: msg.payload.media.type,
                      kind: msg.payload.media.kind ?? undefined,
                    },
                  ],
                }
              : {}),
          },
        });
        if (params.groupHistoryLimit > 0) {
          resolveWhatsAppIngressLifecycle(msg)?.acceptMedia?.();
        }
        return { shouldProcess: false } as const;
      }

      const applyGroupGating = async (mentionText?: string, deferMissingMention = false) => {
        const sender = getSenderIdentity(msg);
        noteGroupMember(
          params.groupMemberNames,
          groupHistoryKey,
          sender.e164 ?? undefined,
          sender.name ?? undefined,
        );

        const ownerMentionConfig = {
          ...baseMentionConfig,
          allowFrom: inboundPolicy.configuredAllowFrom,
        };
        const mentionConfig = {
          ...buildMentionConfig(cfg, route.agentId, {
            provider: "whatsapp",
            conversationId,
            providerPolicy: account.mentionPatterns,
          }),
          allowFrom: inboundPolicy.configuredAllowFrom,
        };
        const mentionMsg: AdmittedWebInboundMessage = {
          ...msg,
          payload: {
            ...msg.payload,
            body:
              mentionText ?? msg.group?.mentionText ?? msg.payload.commandBody ?? msg.payload.body,
          },
        };
        let commandBody = mentionMsg.payload.body;
        const mentionRegexes = mentionConfig.mentionRegexes;
        const selfE164 = self.e164;
        for (const re of mentionRegexes) {
          commandBody = commandBody.replace(re, " ");
        }
        if (selfE164) {
          const digits = selfE164.replace(/\D/g, "");
          if (digits) {
            const pattern = new RegExp(`\\+?${digits}`, "g");
            commandBody = commandBody.replace(pattern, " ");
          }
        }
        commandBody = msg.forwarded ? "" : commandBody.replace(/\s+/g, " ").trim();
        const activationCommand = parseActivationCommand(commandBody);
        const ownerSender = normalizeWhatsAppIngressPhone(
          getSenderIdentity(msg, account.authDir).e164 ?? "",
        );
        const owner = Boolean(
          ownerSender && resolveOwnerList(ownerMentionConfig, selfE164).includes(ownerSender),
        );
        const shouldBypassMention = owner && hasControlCommand(commandBody, cfg);

        if (activationCommand.hasCommand && !owner) {
          return skipGroupMessageAndStoreHistory(
            `Ignoring /activation from non-owner in group ${conversationId}`,
          );
        }

        const wasMentioned = isBotMentioned(mentionMsg, mentionConfig, account.authDir);
        const activation = await resolveGroupActivationFor({
          cfg,
          accountId: inboundPolicy.account.accountId,
          agentId: route.agentId,
          sessionKey: route.sessionKey,
          conversationId,
        });
        const requireMention = activation !== "always";
        const replyContext = getReplyContext(msg, account.authDir);
        const sharedNumberSelfChat = account.selfChatMode === true;
        const implicitReplyToSelf = sharedNumberSelfChat && identitiesOverlap(self, sender);
        const implicitMentionKinds = implicitMentionKindWhen(
          "quoted_bot",
          !implicitReplyToSelf && identitiesOverlap(self, replyContext?.sender),
        );
        const mentionDecision = resolveInboundMentionDecision({
          facts: {
            canDetectMention: true,
            wasMentioned,
            implicitMentionKinds,
          },
          policy: {
            isGroup: true,
            requireMention,
            allowTextCommands: false,
            hasControlCommand: false,
            commandAuthorized: false,
          },
        });
        const effectiveWasMentioned = mentionDecision.effectiveWasMentioned || shouldBypassMention;
        msg.groupMention = { wasMentioned: effectiveWasMentioned, requireMention };
        if (!shouldBypassMention && requireMention && mentionDecision.shouldSkip) {
          if (deferMissingMention) {
            logVerbose(
              `Deferring group mention skip until audio preflight completes in ${conversationId}`,
            );
            return { shouldProcess: false, needsMentionText: true } as const;
          }
          const accountId = inboundPolicy.account.accountId;
          if (!groupDropWarned.check(JSON.stringify([accountId, conversationId, "no mention"]))) {
            const groupsPath = resolveWhatsAppGroupsConfigPath({ cfg, accountId });
            params.replyLogger.warn(
              { conversationId, accountId, groupsPath },
              `WhatsApp group ${conversationId}: skipping messages without a mention. Mention patterns can be derived from the agent identity name. Use /activation always for this session, or set ${groupsPath}[${JSON.stringify(conversationId)}].requireMention=false for the default. Preserve existing groups entries; when adding the first groups map, include "*": {} to keep other chats admitted.`,
            );
          }
          const pendingHistoryBody =
            mentionText === undefined ? undefined : formatAudioTranscriptForAgent(mentionText);
          return skipGroupMessageAndStoreHistory(
            `Group message stored for context (no mention detected) in ${conversationId}`,
            pendingHistoryBody,
          );
        }

        return { shouldProcess: true };
      };
      let gating = await applyGroupGating(
        undefined,
        hasAudioBody && Boolean(msg.payload.media?.path),
      );
      if (
        !gating.shouldProcess &&
        "needsMentionText" in gating &&
        gating.needsMentionText === true
      ) {
        if (cfg.tools?.media?.audio?.echoTranscript) {
          deferredEcho = (await import("./audio-preflight.runtime.js")).groupAudio;
        }
        await runAudioPreflightOnce();
        gating = await applyGroupGating(
          typeof preflightAudioTranscript === "string" ? preflightAudioTranscript : undefined,
        );
      }
      if (!gating.shouldProcess) {
        await clearPreDispatchReaction();
        return;
      }
    }

    if (configuredRoute.bindingResolution) {
      const ensured = await ensureConfiguredBindingRouteReady({
        cfg,
        bindingResolution: configuredRoute.bindingResolution,
      });
      if (!ensured.ok) {
        params.replyLogger.warn(
          `whatsapp: configured ACP binding unavailable for conversation ${configuredRoute.bindingResolution.record.conversation.conversationId}: ${ensured.error}`,
        );
        await clearPreDispatchReaction();
        return;
      }
    }
    if (recordAcceptedConfiguredGroupRoute && !configuredRoute.bindingResolution) {
      recordAcceptedConfiguredGroupRoute();
      recordAcceptedConfiguredGroupRoute = null;
    }

    await runAudioPreflightOnce();
    if (deferredEcho && preflightAudioTranscript) {
      await deferredEcho.send({
        cfg,
        transcript: preflightAudioTranscript,
        accountId: route.accountId,
        originatingTo: conversationId,
      });
    }

    const broadcastGroup = recoveredBroadcast ?? resolveBroadcast();
    const hasBroadcastTargets = broadcastGroup !== undefined;
    if (hasBroadcastTargets && statusReactionController) {
      await clearPreDispatchReaction();
    }
    if (hasBroadcastTargets && !canRunEarlyAudioPreflight) {
      await transcribeAudioOnce();
    }

    if (broadcastGroup) {
      const broadcastAckAlreadySent =
        conversationKind !== "group" && (ackAlreadySent || Boolean(statusReactionController));
      whatsappInboundLog.info(
        `Broadcasting message to ${broadcastGroup.agents.length} agents (${broadcastGroup.strategy})`,
      );
      const isGroupConversation = admission.conversation.kind === "group";
      using snapshot = isGroupConversation && !editHistory ? snapshotHistory() : undefined;

      const text = [msg.payload.body, preflightAudioTranscript].filter(Boolean).join("\n");
      await runGroupThread({
        cfg,
        group: broadcastGroup,
        channel: "whatsapp",
        accountId: route.accountId,
        peerId,
        messageId: msg.event.id,
        text,
        mentionedAgentIds: recoveredBroadcast?.mentionGating
          ? resolveGroupThreadMentionFacts({ cfg, channel: "whatsapp", peerId, text })
              ?.mentionedAgentIds
          : undefined,
        onError: (err, turn) => {
          whatsappInboundLog.error(`Broadcast agent ${turn.agentId} failed: ${formatError(err)}`);
        },
        runTurn: async (turn) => {
          const agentRoute = broadcastRoute(turn.agentId);
          return processForRoute(cfg, msg, agentRoute, groupHistoryKey, {
            isBroadcast: true,
            groupHistory: turn.round === 1 ? (editHistory ?? snapshot ?? null) : null,
            ...(preflightAudioTranscript !== undefined ? { preflightAudioTranscript } : {}),
            ...(broadcastAckAlreadySent || turn.round > 1 ? { ackAlreadySent: true } : {}),
            ...(ackReaction && conversationKind !== "group" && turn.round === 1
              ? { ackReaction }
              : {}),
          });
        },
      });

      return;
    }

    recordAcceptedConfiguredGroupRoute?.();

    await processForRoute(cfg, msg, route, groupHistoryKey, {
      groupHistory: editHistory,
      ...(preflightAudioTranscript !== undefined ? { preflightAudioTranscript } : {}),
      ...(ackAlreadySent ? { ackAlreadySent: true } : {}),
      ...(ackReaction ? { ackReaction } : {}),
      ...(statusReactionController ? { statusReactionController } : {}),
    });
  };
}
