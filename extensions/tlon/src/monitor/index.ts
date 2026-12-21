import { resolveHumanDelayConfig } from "openclaw/plugin-sdk/agent-runtime";
import {
  createChannelInboundEnvelopeBuilderAsync,
  formatInboundMediaUnavailableText,
} from "openclaw/plugin-sdk/channel-inbound";
import {
  bindIngressLifecycleToReplyOptions,
  waitUntilAbort,
} from "openclaw/plugin-sdk/channel-outbound";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import type { PluginServiceSchedulerV1 } from "openclaw/plugin-sdk/plugin-entry";
import { hasExplicitReplyTarget } from "openclaw/plugin-sdk/reply-reference";
import type { GetReplyOptions, ReplyPayload } from "openclaw/plugin-sdk/reply-runtime";
import { retryAsync } from "openclaw/plugin-sdk/retry-runtime";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime";
import { sleepWithAbort } from "openclaw/plugin-sdk/runtime-env";
import {
  asFiniteNumber,
  asNullableRecord as asRecord,
  readStringField as readString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import type { OpenClawConfig } from "../../runtime-api.js";
import { createLoggerBackedRuntime } from "../../runtime-api.js";
import { getTlonRuntime } from "../runtime.js";
import { createSettingsManager, type PendingApproval, putTlonSetting } from "../settings.js";
import {
  TLON_CLUB_ID_RE,
  isTlonDmPost,
  normalizeShip,
  normalizeTlonChatPostId,
  normalizeTlonPostId,
  parseChannelNest,
  resolveTlonReplyTransport,
  resolveTlonThreadRoot,
} from "../targets.js";
import { resolveTlonAccount } from "../types.js";
import { authenticate } from "../urbit/auth.js";
import { ssrfPolicyFromDangerouslyAllowPrivateNetwork } from "../urbit/context.js";
import type { DmInvite, Foreigns } from "../urbit/foreigns.js";
import { sendClubMessage, sendDm, sendGroupMessage } from "../urbit/send.js";
import { UrbitSSEClient } from "../urbit/sse-client.js";
import { createTlonApprovalRuntime } from "./approval-runtime.js";
import { createPendingApproval } from "./approval.js";
import { resolveChannelAuthorization } from "./authorization.js";
import { isCitedNestInScope, resolveTlonCitations } from "./cites.js";
import { fetchInitData } from "./discovery.js";
import { createChannelHistoryCache, fetchThreadHistory } from "./history.js";
import {
  createTlonIngressMonitor,
  decodeTlonChannelsEvent,
  decodeTlonChatEvent,
  type TlonIngressLifecycle,
} from "./ingress.js";
import { buildTlonInboundMediaPrompt, downloadMessageImages } from "./media.js";
import { prepareTlonGroupAdmission } from "./mentions.js";
import {
  applyTlonSettingsOverrides,
  buildTlonSettingsMigrations,
  createTlonSettingsInstaller,
  mergeUniqueStrings,
  shouldMigrateTlonSetting,
} from "./settings-helpers.js";
import { createActiveSnapshotTracker, createParticipatedThreadTracker } from "./tracking.js";
import {
  readTlonShip,
  extractMessageText,
  formatModelName,
  formatSummarizationHistoryText,
  isDmAllowedWithIngress,
  isGroupInviteAllowed,
  isSummarizationRequest,
  resolveTlonCommandAuthorizationWithIngress,
  resolveTlonMessageIngress,
  stripBotMention,
} from "./utils.js";

type MonitorTlonOpts = {
  scheduler: PluginServiceSchedulerV1;
  runtime?: RuntimeEnv;
  abortSignal?: AbortSignal;
  accountId?: string | null;
};

export async function monitorTlonProvider(opts: MonitorTlonOpts): Promise<void> {
  const discoveryScheduler = opts.scheduler.scope();
  const core = getTlonRuntime();
  const cfg = core.config.current() as OpenClawConfig;
  if (cfg.channels?.tlon?.enabled === false) {
    return;
  }

  const logger = core.logging.getChildLogger({ module: "tlon-auto-reply" });
  const runtime: RuntimeEnv =
    opts.runtime ??
    createLoggerBackedRuntime({
      logger,
    });

  const account = resolveTlonAccount(cfg, opts.accountId);
  if (!account.enabled) {
    return;
  }
  if (!account.ship || !account.url || !account.code) {
    throw new Error("Tlon account not configured (ship/url/code required)");
  }

  const botShipName = normalizeShip(account.ship);
  runtime.log?.(`[tlon] Starting monitor for ${botShipName}`);

  const ssrfPolicy = ssrfPolicyFromDangerouslyAllowPrivateNetwork(
    account.dangerouslyAllowPrivateNetwork,
  );

  const accountUrl = account.url;
  const accountCode = account.code;

  async function authenticateWithRetry(maxAttempts = 10): Promise<string> {
    let authAttempt = 0;
    return await retryAsync(
      async () => {
        authAttempt += 1;
        if (opts.abortSignal?.aborted) {
          throw new Error("Aborted while waiting to authenticate");
        }
        try {
          runtime.log?.(`[tlon] Attempting authentication to ${accountUrl}...`);
          return await authenticate(accountUrl, accountCode, { ssrfPolicy });
        } catch (error: unknown) {
          runtime.error?.(
            `[tlon] Failed to authenticate (attempt ${authAttempt}): ${formatErrorMessage(error)}`,
          );
          throw error;
        }
      },
      {
        attempts: Math.max(1, maxAttempts),
        minDelayMs: 0,
        shouldRetry: () => !opts.abortSignal?.aborted,
        delayMs: ({ attempt }) => Math.min(30_000, 1_000 * 2 ** (attempt - 1)),
        onRetry: ({ delayMs }) => {
          runtime.log?.(`[tlon] Retrying authentication in ${delayMs}ms...`);
        },
        sleep: (delayMs) => sleepWithAbort(delayMs, opts.abortSignal),
      },
    );
  }

  const cookie = await authenticateWithRetry();
  const api = new UrbitSSEClient(account.url, cookie, {
    ship: botShipName,
    ssrfPolicy,
    logger: {
      log: (message) => runtime.log?.(message),
      error: (message) => runtime.error?.(message),
    },
    onReconnect: async (client) => {
      runtime.log?.("[tlon] Re-authenticating on SSE reconnect...");
      const newCookie = await authenticateWithRetry(5);
      client.updateCookie(newCookie);
      runtime.log?.("[tlon] Re-authentication successful");
    },
  });

  let botNickname: string | null = null;

  const settingsManager = createSettingsManager(api, {
    log: (msg) => runtime.log?.(msg),
    error: (msg) => runtime.error?.(msg),
  });

  const settingsState = applyTlonSettingsOverrides({ account, currentSettings: {} });
  const installSettings = createTlonSettingsInstaller(settingsState, account, (message) =>
    runtime.log?.(message),
  );

  const participatedThreads = createParticipatedThreadTracker();
  const channelHistory = createChannelHistoryCache();

  const dmSendersBySession = new Map<string, Set<string>>();
  let sharedSessionWarningSent = false;

  try {
    const selfProfile = await api.scry("/contacts/v1/self.json");
    if (selfProfile && typeof selfProfile === "object") {
      const profile = selfProfile as { nickname?: { value?: string } };
      botNickname = profile.nickname?.value || null;
      if (botNickname) {
        runtime.log?.(`[tlon] Bot nickname: ${botNickname}`);
      }
    }
  } catch (error: unknown) {
    runtime.log?.(`[tlon] Could not fetch nickname: ${formatErrorMessage(error)}`);
  }

  settingsState.currentSettings = await settingsManager.load();
  const migrations = buildTlonSettingsMigrations(account, settingsState.currentSettings);

  for (const { key, fileValue, settingsValue } of migrations) {
    if (shouldMigrateTlonSetting(fileValue, settingsValue)) {
      try {
        await putTlonSetting(api, key, fileValue);
        runtime.log?.(`[tlon] Migrated ${key} from config to settings store`);
      } catch (err) {
        runtime.log?.(`[tlon] Failed to migrate ${key}: ${String(err)}`);
      }
    }
  }
  installSettings(settingsState.currentSettings);
  runtime.log?.(
    "[tlon] Group DMs require club enablement; dmAllowlist applies only to verified 1:1 DMs. Approve an enablement request or configure clubRules.",
  );

  const { channels, foreigns: initForeigns } = settingsState.effectiveAutoDiscoverChannels
    ? await fetchInitData(api, runtime)
    : { channels: [], foreigns: null };
  const watchedChannels = new Set([...channels, ...settingsState.explicitChannels]);
  if (account.groupChannels.length > 0) {
    runtime.log?.(
      `[tlon] Added ${account.groupChannels.length} manual groupChannels to monitoring`,
    );
  }

  if (watchedChannels.size > 0) {
    runtime.log?.(
      `[tlon] Monitoring ${watchedChannels.size} group channel(s): ${[...watchedChannels].join(", ")}`,
    );
  } else {
    runtime.log?.("[tlon] No group channels to monitor (DMs only)");
  }

  function isOwner(ship: string): boolean {
    if (!settingsState.effectiveOwnerShip) {
      return false;
    }
    return normalizeShip(ship) === settingsState.effectiveOwnerShip;
  }

  type Ingress = Parameters<typeof resolveTlonMessageIngress>[0];
  const createPeer = (
    senderShip: string,
    {
      channelNest,
      clubId,
    }: { channelNest: string; clubId?: never } | { clubId?: string; channelNest?: never },
    getAccess: (senderId: string, group: boolean) => Pick<Ingress, "allowFrom" | "groupPolicy">,
  ) => {
    const clubTarget = clubId === undefined ? undefined : `club:${clubId}`;
    const groupId = channelNest ?? clubTarget;
    const senderId = clubTarget ? `${clubTarget}:${senderShip}` : senderShip;
    const conversation: Ingress["conversation"] = groupId
      ? { kind: "group", id: groupId }
      : { kind: "direct", id: senderShip };
    return {
      senderShip,
      senderId,
      channelNest,
      clubId,
      conversation,
      resolveIngress: (contextBinding?: Ingress["contextBinding"], scope = conversation) =>
        resolveTlonMessageIngress({
          senderShip: senderId,
          accountId: account.accountId,
          conversation: scope,
          ...getAccess(senderId, conversation.kind === "group"),
          contextBinding,
        }),
    };
  };

  const processMessage = async ({
    peer,
    message,
    citationText = "",
    isAdmissionAllowed,
    turnAdoptionLifecycle,
  }: {
    peer: ReturnType<typeof createPeer>;
    message: NonNullable<PendingApproval["originalMessage"]>;
    citationText?: string;
    isAdmissionAllowed?: () => boolean;
    turnAdoptionLifecycle?: TlonIngressLifecycle;
  }) => {
    const { senderShip, senderId, channelNest, clubId, conversation } = peer;
    const { messageId, messageContent, timestamp } = message;
    const parentId =
      message.isThreadReply && message.parentId
        ? channelNest
          ? normalizeTlonPostId(message.parentId)
          : normalizeTlonChatPostId(message.parentId)
        : undefined;
    if (
      message.isThreadReply &&
      (!parentId || (!channelNest && !clubId && !isTlonDmPost(parentId, senderShip, botShipName)))
    ) {
      runtime.log?.("[tlon] Skipping a thread reply with no valid parent post.");
      return;
    }
    const groupConversation = conversation.kind === "group";
    const conversationId = conversation.id;
    let messageText = citationText + message.messageText;

    const { attachments, unavailableCount: unavailableMediaCount } = await downloadMessageImages(
      messageContent,
      account.mediaMaxBytes,
      turnAdoptionLifecycle?.abortSignal,
    );
    if (attachments.length > 0) {
      runtime.log?.(`[tlon] Downloaded ${attachments.length} image(s) from message`);
    }

    if (channelNest && parentId) {
      const threadHistory = await fetchThreadHistory(api, channelNest, parentId, runtime);
      if (threadHistory.length > 0) {
        const threadContext = threadHistory
          .slice(-10)
          .map((msg) => `${msg.author}: ${msg.content}`)
          .join("\n");

        const contextNote = `[Thread conversation - ${threadHistory.length} previous replies. You are participating in this thread. Only respond if relevant or helpful - you don't need to reply to every message.]`;
        messageText = `${contextNote}\n\n[Previous messages]\n${threadContext}\n\n[Current message]\n${messageText}`;
        runtime.log?.(`[tlon] Added thread context (${threadHistory.length} replies) to message`);
      }
    }

    const groupTarget = channelNest ? parseChannelNest(channelNest) : null;
    const groupSendContext = groupTarget && { api, fromShip: botShipName, ...groupTarget };

    const recordParticipation = (root: string | undefined, expected = parentId) => {
      if (channelNest && expected && normalizeTlonPostId(root) === expected) {
        participatedThreads.add(channelNest, expected);
        runtime.log?.(`[tlon] Now tracking thread for future replies: ${expected}`);
      }
    };

    if (channelNest && isSummarizationRequest(message.messageText)) {
      const sendSummaryNotice = async (text: string) => {
        if (groupSendContext && isAdmissionAllowed?.() !== false) {
          const sent = await sendGroupMessage({ ...groupSendContext, text, replyToId: parentId });
          recordParticipation(sent.receipt.threadId);
        }
      };
      try {
        const history = await channelHistory.getChannelHistory(api, channelNest, runtime);
        if (history.length === 0) {
          await sendSummaryNotice(
            "I couldn't fetch any messages for this channel. It might be empty or there might be a permissions issue.",
          );
          return;
        }

        const historyText = formatSummarizationHistoryText(history, cfg);

        messageText =
          `Please summarize this channel conversation (${history.length} recent messages):\n\n${historyText}\n\n` +
          "Provide a concise summary highlighting:\n" +
          "1. Main topics discussed\n" +
          "2. Key decisions or conclusions\n" +
          "3. Action items if any\n" +
          "4. Notable participants";
      } catch (error: unknown) {
        await sendSummaryNotice(
          `Sorry, I encountered an error while fetching the channel history: ${formatErrorMessage(error)}`,
        );
        return;
      }
    }

    const route = core.channel.routing.resolveAgentRoute({
      cfg,
      channel: "tlon",
      accountId: opts.accountId,
      peer: conversation,
    });
    // The host rebuilds both thread fields from the admitted conversation.
    const scope = parentId
      ? { ...conversation, threadId: parentId, parentId: conversationId }
      : conversation;
    const channelIngress = await peer.resolveIngress(
      {
        agentId: route.agentId,
        sessionKey: route.sessionKey,
        messageId,
        inboundEventKind: "user_request",
      },
      scope,
    );
    if (!channelIngress.senderAccess.allowed) {
      runtime.log?.(`[tlon] Authorization changed before dispatch for ${senderShip}`);
      return;
    }

    if (!groupConversation) {
      const sessionKey = route.sessionKey;
      if (!dmSendersBySession.has(sessionKey)) {
        dmSendersBySession.set(sessionKey, new Set());
      }
      const senders = dmSendersBySession.get(sessionKey)!;
      if (senders.size > 0 && !senders.has(senderShip)) {
        runtime.log?.(
          `[tlon] ⚠️ SECURITY: Multiple users sharing DM session. ` +
            `Configure "session.dmScope: per-channel-peer" in OpenClaw config.`,
        );

        if (!sharedSessionWarningSent && settingsState.effectiveOwnerShip) {
          sharedSessionWarningSent = true;
          const warningMsg =
            `⚠️ Security Warning: Multiple users are sharing a DM session with this bot. ` +
            `This can leak conversation context between users.\n\n` +
            `Fix: Add to your OpenClaw config:\n` +
            `session:\n  dmScope: "per-channel-peer"\n\n` +
            `Docs: https://docs.openclaw.ai/concepts/session#dm-isolation`;

          sendDm({
            api,
            fromShip: botShipName,
            toShip: settingsState.effectiveOwnerShip,
            text: warningMsg,
          }).catch((err: unknown) =>
            runtime.error?.(
              `[tlon] Failed to send security warning to owner: ${formatErrorMessage(err)}`,
            ),
          );
        }
      }
      senders.add(senderShip);
    }

    const senderRole = clubId === undefined && isOwner(senderShip) ? "owner" : "user";
    const fromLabel = channelNest
      ? `${senderShip} [${senderRole}] in ${channelNest}`
      : clubId !== undefined
        ? `${senderShip} (unverified) [${senderRole}] in group DM ${clubId}`
        : `${senderShip} [${senderRole}]`;

    // A fetched reply or a citation is prompt context, never the sender's command.
    const commandBody = channelNest
      ? stripBotMention(message.messageText, botShipName)
      : message.messageText;
    const shouldComputeAuth = core.channel.commands.shouldComputeCommandAuthorized(
      commandBody,
      cfg,
    );
    let commandAuthorized = false;

    if (shouldComputeAuth && clubId === undefined) {
      const commandAccess = await resolveTlonCommandAuthorizationWithIngress({
        senderShip: senderId,
        ownerShip: settingsState.effectiveOwnerShip,
      });
      commandAuthorized = commandAccess.commandAccess.authorized;

      if (!commandAuthorized) {
        console.log(
          `[tlon] Command attempt denied: ${senderShip} is not owner (owner=${settingsState.effectiveOwnerShip ?? "not configured"})`,
        );
      }
    }

    const promptMedia = buildTlonInboundMediaPrompt(messageText, attachments);

    const body = (await createChannelInboundEnvelopeBuilderAsync({ cfg, route }))({
      channel: "Tlon",
      from: fromLabel,
      timestamp,
      body: promptMedia.body,
    });

    const promptText = channelNest ? stripBotMention(messageText, botShipName) : messageText;
    const bodyForAgent =
      unavailableMediaCount > 0
        ? formatInboundMediaUnavailableText({
            body: promptText,
            notice: `[tlon ${unavailableMediaCount > 1 ? `${unavailableMediaCount} attachments` : "attachment"} unavailable]`,
          })
        : promptText;
    const ctxPayload = core.channel.inbound.buildContext({
      channel: "tlon",
      accountId: route.accountId,
      messageId,
      timestamp,
      from: channelNest ? `tlon:group:${channelNest}` : `tlon:${conversationId}`,
      sender: { id: senderId, name: senderId, roles: [senderRole] },
      conversation: { ...scope, label: fromLabel },
      route: {
        agentId: route.agentId,
        dmScope: route.dmScope,
        accountId: route.accountId,
        routeSessionKey: route.sessionKey,
      },
      reply: {
        to: `tlon:${botShipName}`,
        // Deferred replies use the admitted conversation. The inbound To is the bot itself.
        originatingTo: `tlon:${conversationId}`,
        replyToId: parentId,
        messageThreadId: scope.threadId,
        threadParentId: scope.parentId,
      },
      message: {
        body,
        bodyForAgent,
        rawBody: messageText,
        commandBody,
      },
      channelIngress,
      extra: {
        GroupSubject: undefined,
        SenderRole: senderRole,
        CommandAuthorized: commandAuthorized,
        CommandSource: "text" as const,
        ...(attachments.length > 0 && { Attachments: attachments }),
        ReplyThreading: { implicitCurrentMessage: "deny" as const },
      },
    });

    const dispatchStartTime = Date.now();

    const humanDelay = resolveHumanDelayConfig(cfg, route.agentId);

    const prepareReplyPayload = (input: ReplyPayload): ReplyPayload | null => {
      const replyToIsExplicit = hasExplicitReplyTarget(input);
      const transport = resolveTlonReplyTransport({
        to: conversationId,
        threadId: parentId,
        currentMessageId: messageId,
        replyToId: input.replyToId,
        replyToIsExplicit,
        replyToCurrent: input.replyToCurrent,
      });
      const selected = transport?.replyToId ?? input.replyToId;
      let replyToId: string | undefined;
      try {
        replyToId =
          channelNest && groupTarget
            ? resolveTlonThreadRoot({ kind: "group", nest: channelNest, ...groupTarget }, selected)
            : channelNest
              ? selected
              : resolveTlonThreadRoot(
                  clubId !== undefined
                    ? { kind: "club", clubId }
                    : { kind: "dm", ship: senderShip },
                  transport?.threadId,
                  selected,
                  botShipName,
                  replyToIsExplicit ? "explicit" : "implicit",
                );
      } catch (error) {
        // A throw during preparation is counted as a possible send. Suppress
        // the invalid destination before custody or either sender takes it.
        runtime.error?.(`[tlon] reply not sent: ${formatErrorMessage(error)}`);
        return null;
      }
      const payload = replyToId === input.replyToId ? input : { ...input, replyToId };
      const replyText = payload.text;
      if (!replyText || !settingsState.effectiveShowModelSig) {
        return payload;
      }
      const extPayload = payload as {
        metadata?: { model?: string };
        model?: string;
      };
      const defaultModel = cfg.agents?.defaults?.model;
      const modelInfo =
        extPayload.metadata?.model ||
        extPayload.model ||
        (typeof defaultModel === "string" ? defaultModel : defaultModel?.primary);
      return {
        ...payload,
        text: `${replyText}\n\n_[Generated by ${formatModelName(modelInfo)}]_`,
      };
    };

    let replyOptions: GetReplyOptions | undefined;
    if (turnAdoptionLifecycle) {
      replyOptions = bindIngressLifecycleToReplyOptions(turnAdoptionLifecycle);
    }
    if (promptMedia.media.length > 0) {
      replyOptions = { ...replyOptions, media: promptMedia.media };
    }
    if (isAdmissionAllowed?.() === false) {
      return;
    }
    await core.channel.inbound.dispatch({
      channel: "tlon",
      accountId: route.accountId,
      cfg,
      route: { agentId: route.agentId, dmScope: route.dmScope, sessionKey: route.sessionKey },
      ctxPayload,
      replyPipeline: {},
      delivery: {
        preparePayload: prepareReplyPayload,
        durable: conversationId
          ? (payload) => {
              const root = payload.replyToId ?? parentId;
              return { to: conversationId, replyToId: root, threadId: root };
            }
          : false,
        deliver: async (payload: ReplyPayload) => {
          const replyText = payload.text;
          if (!replyText) {
            return { visibleReplySent: false };
          }

          if (channelNest) {
            if (!groupSendContext) {
              return { visibleReplySent: false };
            }
            const sent = await sendGroupMessage({
              ...groupSendContext,
              text: replyText,
              replyToId: payload.replyToId ?? parentId,
            });
            return { visibleReplySent: true, replyToId: sent.receipt.threadId };
          }

          const outgoing = {
            api,
            fromShip: botShipName,
            text: replyText,
            parentId: payload.replyToId ?? parentId,
          };
          const sent =
            clubId !== undefined
              ? await sendClubMessage({ ...outgoing, clubId })
              : await sendDm({ ...outgoing, toShip: senderShip });
          return { visibleReplySent: true, replyToId: sent.receipt.threadId };
        },
        onDelivered: (payload, _info, result) => {
          if (result?.visibleReplySent) {
            recordParticipation(result.threadId ?? result.replyToId, payload.replyToId ?? parentId);
          }
        },
        onError: (err, info) => {
          runtime.error?.(
            `[tlon] ${info.kind} reply failed after ${Date.now() - dispatchStartTime}ms: ${String(err)}`,
          );
        },
      },
      dispatcherOptions: {
        humanDelay,
      },
      ...(replyOptions && { replyOptions }),
      record: {
        onRecordError: (err) => {
          runtime.error?.(`[tlon] failed updating session meta: ${String(err)}`);
        },
      },
    });
  };

  const citationScope = (sourceNest?: string) => (nest: string) =>
    isCitedNestInScope(nest, settingsState, account.crossChannelCitations !== false, sourceNest);

  const addWatchedChannels = (nests: readonly string[], logPrefix?: string): number => {
    const previousCount = watchedChannels.size;
    for (const channelNest of nests) {
      if (!watchedChannels.has(channelNest)) {
        watchedChannels.add(channelNest);
        if (logPrefix) {
          runtime.log?.(`${logPrefix}${channelNest}`);
        }
      }
    }
    return watchedChannels.size - previousCount;
  };

  const refreshWatchedChannels = async () =>
    addWatchedChannels((await fetchInitData(api, runtime)).channels);

  const { queueApprovalRequest, handleApprovalResponse, handleAdminCommand } =
    createTlonApprovalRuntime({
      api,
      runtime,
      botShipName,
      state: settingsState,
      processApprovedMessage: async (approval) => {
        const { originalMessage, requestingShip, type, channelNest, clubId } = approval;
        if (!originalMessage) {
          return;
        }
        // The approval runtime only replays channels with a nest and DMs with known provenance.
        const target = type === "channel" && channelNest ? { channelNest } : { clubId };
        await processMessage({
          peer: createPeer(requestingShip, target, (senderId, group) => ({
            allowFrom: [senderId],
            groupPolicy: group ? "allowlist" : "open",
          })),
          message: originalMessage,
        });
      },
      refreshWatchedChannels,
    });

  function readMessageText(content: unknown): string {
    try {
      return extractMessageText(content);
    } catch (error: unknown) {
      runtime.log?.(`[tlon] Failed to extract message text: ${formatErrorMessage(error)}`);
      return "";
    }
  }

  const handleChannelsFirehose = async (
    event: unknown,
    turnAdoptionLifecycle?: TlonIngressLifecycle,
  ) => {
    try {
      const message = decodeTlonChannelsEvent(event);
      if (!message || !watchedChannels.has(message.nest)) {
        return;
      }
      const { nest, messageId, content, parentId } = message;

      const senderShip = readTlonShip(content.author);
      if (!senderShip || senderShip === botShipName) {
        return;
      }

      const rawText = readMessageText(content.content);
      if (!rawText) {
        return;
      }

      const sentAt = asFiniteNumber(content.sent) ?? Date.now();

      channelHistory.cacheMessage(nest, {
        author: senderShip,
        content: rawText,
        timestamp: sentAt,
      });

      const { allowedShips, senderAllowed, mentionDecision, isAdmissionAllowed } =
        await prepareTlonGroupAdmission({
          cfg,
          account,
          api,
          channelNest: nest,
          senderShip,
          isOwner,
          botShipName,
          botNickname,
          messageContent: content.content,
          parentId,
          hasParticipatedInThread: (id) => participatedThreads.has(nest, id),
          getSettings: () => settingsState.currentSettings,
          runtime,
        });

      if (mentionDecision.shouldSkip) {
        return;
      }

      const originalMessage = {
        messageId,
        messageText: rawText,
        messageContent: content.content,
        timestamp: sentAt,
        parentId,
        isThreadReply: parentId !== undefined,
      };
      if (!senderAllowed) {
        if (settingsState.effectiveOwnerShip) {
          const approval = createPendingApproval({
            type: "channel",
            requestingShip: senderShip,
            channelNest: nest,
            messagePreview: rawText,
            originalMessage,
          });
          await queueApprovalRequest(approval);
        } else {
          runtime.log?.(
            `[tlon] Access denied: ${senderShip} in ${nest} (allowed: ${allowedShips.join(", ")})`,
          );
        }
        return;
      }

      await processMessage({
        message: originalMessage,
        citationText: await resolveTlonCitations(
          content.content,
          citationScope(nest),
          api,
          runtime,
        ),
        turnAdoptionLifecycle,
        isAdmissionAllowed,
        peer: createPeer(senderShip, { channelNest: nest }, () => {
          const { mode, allowedShips: currentAllowedShips } = resolveChannelAuthorization(
            cfg,
            nest,
            settingsState.currentSettings,
          );
          const allowFrom = currentAllowedShips.map(normalizeShip);
          if (settingsState.effectiveOwnerShip) {
            allowFrom.push(settingsState.effectiveOwnerShip);
          }
          return { allowFrom, groupPolicy: mode === "restricted" ? "allowlist" : "open" };
        }),
      });
    } catch (error: unknown) {
      runtime.error?.(`[tlon] Error handling channel firehose event: ${formatErrorMessage(error)}`);
      throw error;
    }
  };

  const processedDmInvites = createActiveSnapshotTracker();

  const handleChatFirehose = async (
    event: unknown,
    turnAdoptionLifecycle?: TlonIngressLifecycle,
  ) => {
    try {
      if (Array.isArray(event)) {
        const ships = processedDmInvites.beginSnapshot(
          (event as DmInvite[]).map((invite) => normalizeShip(invite.ship || "")).filter(Boolean),
        );

        for (const ship of ships) {
          if (processedDmInvites.has(ship)) {
            continue;
          }

          const ownerInvite = isOwner(ship);
          const allowed =
            ownerInvite || (await isDmAllowedWithIngress(ship, settingsState.effectiveDmAllowlist));
          if (ownerInvite || (settingsState.effectiveAutoAcceptDmInvites && allowed)) {
            await api.poke({
              app: "chat",
              mark: "chat-dm-rsvp",
              json: { ship, ok: true },
            });
            processedDmInvites.add(ship);
            runtime.log?.(
              ownerInvite
                ? `[tlon] Auto-accepted DM invite from owner ${ship}`
                : `[tlon] Auto-accepted DM invite from ${ship}`,
            );
            continue;
          }

          if (settingsState.effectiveOwnerShip && !allowed) {
            const approval = createPendingApproval({
              type: "dm",
              requestingShip: ship,
              messagePreview: "(DM invite - no message yet)",
            });
            processedDmInvites.addIfAccepted(ship, await queueApprovalRequest(approval));
          }
        }
        return;
      }
      const message = decodeTlonChatEvent(event, botShipName);
      if (!message) {
        return;
      }
      const { whom, messageId, essay, parentId } = message;

      const authorShip = readTlonShip(essay.author);
      const partnerShip = readTlonShip(whom);
      const senderShip = partnerShip || authorShip;
      let clubId: string | undefined;
      if (!partnerShip) {
        if (typeof whom !== "string" || !TLON_CLUB_ID_RE.test(whom)) {
          runtime.log?.("[tlon] Dropped chat event without a valid DM peer or club ID");
          return;
        }
        clubId = whom;
      }

      if (authorShip === botShipName || !senderShip || senderShip === botShipName) {
        return;
      }

      if (authorShip && partnerShip && authorShip !== partnerShip) {
        runtime.log?.(
          `[tlon] DM ship mismatch (author=${authorShip}, partner=${partnerShip}) - routing to partner`,
        );
      }

      const rawText = readMessageText(essay.content);
      if (!rawText) {
        return;
      }
      const originalMessage = () => ({
        messageId,
        messageText: rawText,
        messageContent: essay.content,
        timestamp: asFiniteNumber(essay.sent) ?? Date.now(),
        ...(parentId ? { parentId, isThreadReply: true } : {}),
      });
      const ownerDm = clubId === undefined && isOwner(senderShip);
      const peer = createPeer(senderShip, { clubId }, () => ({
        allowFrom:
          clubId !== undefined ? [] : ownerDm ? [senderShip] : settingsState.effectiveDmAllowlist,
      }));

      if (clubId !== undefined) {
        const policy = settingsState.effectiveClubPolicy;
        const rule = settingsState.effectiveClubRules[clubId];
        if (policy === "disabled" || rule === "deny") {
          runtime.log?.(`[tlon] Dropped disabled group DM ${clubId}`);
          return;
        }
        if (policy === "approve-each" || rule !== "allow") {
          if (settingsState.effectiveOwnerShip) {
            await queueApprovalRequest(
              createPendingApproval({
                type: "club",
                clubId,
                clubMode: policy === "approve-each" ? "message" : "once",
                requestingShip: senderShip,
                messagePreview: rawText,
                originalMessage: originalMessage(),
              }),
            );
          } else {
            runtime.log?.(
              `[tlon] Group DM ${clubId} needs enablement: set channels.tlon.clubRules["${clubId}"] to "allow", or configure ownerShip for approval`,
            );
          }
          return;
        }
      } else if (ownerDm) {
        if (await handleApprovalResponse(rawText)) {
          runtime.log?.("[tlon] Processed approval response from owner");
          return;
        }
        if (await handleAdminCommand(rawText)) {
          runtime.log?.("[tlon] Processed admin command from owner");
          return;
        }
      } else if (!(await peer.resolveIngress()).senderAccess.allowed) {
        if (settingsState.effectiveOwnerShip) {
          const approval = createPendingApproval({
            type: "dm",
            requestingShip: senderShip,
            messagePreview: rawText,
            verifiedDirect: true,
            originalMessage: originalMessage(),
          });
          await queueApprovalRequest(approval);
        } else {
          runtime.log?.(`[tlon] Blocked DM from ${senderShip}: not in allowlist`);
        }
        return;
      }

      const inScope = citationScope();
      const citationText = await resolveTlonCitations(
        essay.content,
        clubId === undefined ? (nest) => isOwner(senderShip) || inScope(nest) : inScope,
        api,
        runtime,
      );
      if (ownerDm) {
        runtime.log?.(`[tlon] Processing DM from owner ${senderShip}`);
      }
      await processMessage({
        peer,
        message: originalMessage(),
        citationText,
        turnAdoptionLifecycle,
      });
    } catch (error: unknown) {
      runtime.error?.(`[tlon] Error handling chat firehose event: ${formatErrorMessage(error)}`);
      throw error;
    }
  };

  const firehoses = { channels: handleChannelsFirehose, chat: handleChatFirehose };
  const ingress = createTlonIngressMonitor({
    botShipName,
    accountId: account.accountId,
    runtime,
    abortSignal: opts.abortSignal,
    dispatch: (source, event, turnAdoptionLifecycle) =>
      firehoses[source](event, turnAdoptionLifecycle),
  });

  const subscriptionLogHandlers = (errorLabel: string, endedLabel: string) => ({
    err: (error: unknown) => {
      runtime.error?.(`[tlon] ${errorLabel} error: ${String(error)}`);
    },
    quit: () => {
      runtime.log?.(`[tlon] ${endedLabel} ended`);
    },
  });

  try {
    runtime.log?.("[tlon] Subscribing to firehose updates...");

    for (const [source, path, label] of [
      ["channels", "/v2", "Channels"],
      ["chat", "/v3", "Chat"],
    ] as const) {
      await api.subscribe({
        app: source,
        path,
        event: async (event) => {
          const result = await ingress.receive({ source, event });
          if (result.kind === "ignored") {
            await firehoses[source](event);
          }
        },
        ...subscriptionLogHandlers(`${label} firehose`, `${label} firehose subscription`),
      });
      runtime.log?.(`[tlon] Subscribed to ${source} firehose (${path})`);
    }

    await api.subscribe({
      app: "contacts",
      path: "/v1/news",
      event: (event: unknown) => {
        try {
          const eventRecord = asRecord(event);
          if (eventRecord?.self) {
            const selfUpdate = asRecord(eventRecord.self);
            const contact = asRecord(selfUpdate?.contact);
            const nickname = asRecord(contact?.nickname);
            if (nickname && "value" in nickname) {
              const newNickname = readString(nickname, "value") ?? null;
              if (newNickname !== botNickname) {
                botNickname = newNickname;
                runtime.log?.(`[tlon] Nickname updated: ${botNickname}`);
              }
            }
          }
        } catch (error: unknown) {
          runtime.error?.(`[tlon] Error handling contacts event: ${formatErrorMessage(error)}`);
        }
      },
      ...subscriptionLogHandlers("Contacts subscription", "Contacts subscription"),
    });
    runtime.log?.("[tlon] Subscribed to contacts updates (/v1/news)");

    try {
      await settingsManager.startSubscription((newSettings) => {
        addWatchedChannels(
          newSettings.groupChannels ?? [],
          "[tlon] Settings: now watching channel ",
        );

        installSettings(newSettings);
      });
    } catch (err) {
      runtime.log?.(`[tlon] Settings subscription not available: ${String(err)}`);
    }

    try {
      await api.subscribe({
        app: "groups",
        path: "/groups/ui",
        event: async (event: unknown) => {
          try {
            const eventRecord = asRecord(event);
            if (!eventRecord) {
              return;
            }

            const join = asRecord(eventRecord.join);
            const joinedChannels = Array.isArray(join?.channels) ? join.channels : [];
            const discoveredChannels = mergeUniqueStrings(
              Object.keys(asRecord(eventRecord.channels) ?? {}),
              joinedChannels.filter((channel): channel is string => typeof channel === "string"),
            ).filter((channel) => channel.startsWith("chat/"));

            addWatchedChannels(discoveredChannels, "[tlon] Auto-detected new channel: ");

            if (!settingsState.effectiveAutoAcceptGroupInvites) {
              return;
            }
            const settingsSnapshot = settingsState.currentSettings;
            const currentChannels = settingsSnapshot.groupChannels ?? [];
            const unpersistedChannels = discoveredChannels.filter(
              (channel) => !currentChannels.includes(channel),
            );
            if (unpersistedChannels.length === 0) {
              return;
            }
            const updatedChannels = mergeUniqueStrings(currentChannels, unpersistedChannels);
            await putTlonSetting(api, "groupChannels", updatedChannels);
            if (settingsState.currentSettings === settingsSnapshot) {
              installSettings({ ...settingsSnapshot, groupChannels: updatedChannels }, true);
            }
            runtime.log?.(`[tlon] Persisted ${unpersistedChannels.join(", ")} to settings store`);
          } catch (error: unknown) {
            runtime.error?.(`[tlon] Error handling groups-ui event: ${formatErrorMessage(error)}`);
            throw error;
          }
        },
        ...subscriptionLogHandlers("Groups-ui subscription", "Groups-ui subscription"),
      });
      runtime.log?.("[tlon] Subscribed to groups-ui for real-time channel detection");
    } catch (err) {
      runtime.log?.(`[tlon] Groups-ui subscription failed (will rely on polling): ${String(err)}`);
    }

    {
      const processedGroupInvites = new Set<string>();

      const processPendingInvites = async (foreigns: Foreigns, propagateWriteFailures = false) => {
        if (!foreigns || typeof foreigns !== "object") {
          return;
        }

        let firstWriteError: Error | undefined;
        for (const [groupFlag, foreign] of Object.entries(foreigns)) {
          const validInvite = foreign.invites?.find((invite) => invite.valid);
          if (foreign.progress === "done" || !validInvite) {
            processedGroupInvites.delete(groupFlag);
            continue;
          }
          if (processedGroupInvites.has(groupFlag)) {
            continue;
          }

          const inviterShip = validInvite.from;
          const ownerInvite = isOwner(inviterShip);
          const shouldAccept =
            ownerInvite ||
            (settingsState.effectiveAutoAcceptGroupInvites &&
              isGroupInviteAllowed(inviterShip, settingsState.effectiveGroupInviteAllowlist));
          if (shouldAccept) {
            try {
              await api.poke({
                app: "groups",
                mark: "group-join",
                json: {
                  flag: groupFlag,
                  "join-all": true,
                },
              });
              processedGroupInvites.add(groupFlag);
              runtime.log?.(
                ownerInvite
                  ? `[tlon] Auto-accepted group invite from owner: ${groupFlag}`
                  : `[tlon] Auto-accepted group invite: ${groupFlag} (from ${inviterShip})`,
              );
            } catch (err) {
              runtime.error?.(
                ownerInvite
                  ? `[tlon] Failed to accept group invite from owner: ${String(err)}`
                  : `[tlon] Failed to auto-accept group ${groupFlag}: ${String(err)}`,
              );
              if (propagateWriteFailures && firstWriteError === undefined) {
                firstWriteError = err instanceof Error ? err : new Error(formatErrorMessage(err));
              }
            }
            continue;
          }

          if (settingsState.effectiveOwnerShip) {
            const approval = createPendingApproval({
              type: "group",
              requestingShip: inviterShip,
              groupFlag,
            });
            if (await queueApprovalRequest(approval)) {
              processedGroupInvites.add(groupFlag);
            }
            continue;
          }

          if (settingsState.effectiveAutoAcceptGroupInvites) {
            runtime.log?.(
              `[tlon] Rejected group invite from ${inviterShip} (not in groupInviteAllowlist): ${groupFlag}`,
            );
            processedGroupInvites.add(groupFlag);
          }
        }

        if (firstWriteError !== undefined) {
          throw firstWriteError;
        }
      };

      if (initForeigns) {
        try {
          await processPendingInvites(initForeigns);
        } catch (error: unknown) {
          runtime.error?.(`[tlon] Error handling initial foreigns: ${formatErrorMessage(error)}`);
        }
      }

      try {
        await api.subscribe({
          app: "groups",
          path: "/v1/foreigns",
          event: async (data: unknown) => {
            try {
              await processPendingInvites(data as Foreigns, true);
            } catch (error: unknown) {
              runtime.error?.(`[tlon] Error handling foreigns event: ${formatErrorMessage(error)}`);
              throw error;
            }
          },
          ...subscriptionLogHandlers("Foreigns subscription", "Foreigns subscription"),
        });
        runtime.log?.(
          "[tlon] Subscribed to foreigns (/v1/foreigns) for auto-accepting group invites",
        );
      } catch (err) {
        runtime.log?.(`[tlon] Foreigns subscription failed: ${String(err)}`);
      }
    }

    if (settingsState.effectiveAutoDiscoverChannels) {
      await refreshWatchedChannels();
      runtime.log?.(`[tlon] Watching ${watchedChannels.size} channel(s)`);
    }

    for (const channelNest of watchedChannels) {
      runtime.log?.(`[tlon] Watching channel: ${channelNest}`);
    }

    runtime.log?.("[tlon] All subscriptions registered, connecting to SSE stream...");
    await api.connect();
    if (discoveryScheduler.signal.aborted) {
      return;
    }
    ingress.start();
    runtime.log?.("[tlon] Connected! Firehose subscriptions active");

    discoveryScheduler.schedule({
      id: "channel-discovery",
      delayMs: 2 * 60 * 1000,
      everyMs: 2 * 60 * 1000,
      run: async () => {
        if (!settingsState.effectiveAutoDiscoverChannels) {
          return;
        }
        const { channels: discoveredChannels } = await fetchInitData(api, runtime);
        if (discoveryScheduler.signal.aborted) {
          return;
        }
        addWatchedChannels(discoveredChannels, "[tlon] Now watching new channel: ");
      },
    });
    await waitUntilAbort(opts.abortSignal);
  } finally {
    discoveryScheduler.beginClose();
    api.stopReceiving();
    await discoveryScheduler.stop();
    await ingress.stop();
    try {
      await api.close();
    } catch (error: unknown) {
      runtime.error?.(`[tlon] Cleanup error: ${formatErrorMessage(error)}`);
    }
  }
}
