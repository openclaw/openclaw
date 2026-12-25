import type { webhook } from "@line/bot-sdk";
import { firstDefined } from "openclaw/plugin-sdk/allow-from";
import {
  buildMentionRegexes,
  logInboundDrop,
  matchesMentionPatterns,
  implicitMentionKindWhen,
  type ChannelInboundMediaInput,
} from "openclaw/plugin-sdk/channel-inbound";
import {
  resolveChannelImplicitMentions,
  type ChannelIngressContextBinding,
  type ResolvedChannelMessageIngress,
} from "openclaw/plugin-sdk/channel-ingress-runtime";
import { reportChannelRoomJoin } from "openclaw/plugin-sdk/channel-join-intro-runtime";
import { createChannelPairingChallengeIssuer } from "openclaw/plugin-sdk/channel-pairing";
import { resolveChannelGroupsConfigPath } from "openclaw/plugin-sdk/channel-policy";
import { hasControlCommand } from "openclaw/plugin-sdk/command-auth-native";
import type { GroupPolicy, OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  readChannelAllowFromStore,
  resolvePairingIdLabel,
  upsertChannelPairingRequest,
} from "openclaw/plugin-sdk/conversation-runtime";
import { toErrorObject } from "openclaw/plugin-sdk/error-runtime";
import {
  DEFAULT_GROUP_HISTORY_LIMIT,
  createChannelHistoryWindow,
} from "openclaw/plugin-sdk/reply-history";
import type { GetReplyOptions } from "openclaw/plugin-sdk/reply-runtime";
import { resolveAgentRoute } from "openclaw/plugin-sdk/routing";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime";
import { danger, logVerbose } from "openclaw/plugin-sdk/runtime-env";
import {
  resolveAllowlistProviderRuntimeGroupPolicy,
  resolveDefaultGroupPolicy,
  warnMissingProviderGroupPolicyFallbackOnce,
} from "openclaw/plugin-sdk/runtime-group-policy";
import {
  normalizeOptionalString,
  normalizeStringEntries,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { lineIngressIdentity } from "./bot-access.js";
import {
  buildLineMessageContext,
  buildLinePostbackContext,
  getLineSourceInfo,
  readLineTextMessageBody,
  prepareLineInboundRoute,
  type LineInboundContext,
  type LineInboundMentionAccess,
  type PreparedLineInboundRoute,
} from "./bot-message-context.js";
import { downloadLineMedia, isRetryableLineInboundMediaError } from "./download.js";
import {
  editLineGroupHistory,
  reserveLineGroupHistory,
  type LineHistoryEntry,
} from "./group-history.js";
import { resolveLineGroupConfigEntry } from "./group-keys.js";
import { hasAnyLineMention, isLineBotMentioned } from "./mentions.js";
import { quotesLineBotMessage } from "./outbound-message-log.js";
import {
  isLineQuestionPostbackData,
  parseLineQuestionPostbackData,
  resolveLineQuestionPostback,
} from "./question-postback.js";
import { getLineRuntime } from "./runtime.js";
import { canFallbackAfterLineReplyFailure } from "./send-retry.js";
import { getLineGroupName, getUserDisplayName, pushMessageLine, replyMessageLine } from "./send.js";
import type { ResolvedLineAccount } from "./types.js";
import type { LineWebhookTurnAdoptionLifecycle } from "./webhook-spool.js";

type JoinEvent = webhook.JoinEvent;
type MessageEvent = webhook.MessageEvent;
type PostbackEvent = webhook.PostbackEvent;

type MediaRef = Pick<ChannelInboundMediaInput, "contentType" | "fileName"> & { path: string };

const LINE_DOWNLOADABLE_MESSAGE_TYPES: ReadonlySet<string> = new Set([
  "image",
  "video",
  "audio",
  "file",
]);

function isDownloadableLineMessageType(
  messageType: MessageEvent["message"]["type"],
): messageType is "image" | "video" | "audio" | "file" {
  return LINE_DOWNLOADABLE_MESSAGE_TYPES.has(messageType);
}

interface LineHandlerContext {
  cfg: OpenClawConfig;
  account: ResolvedLineAccount;
  runtime: RuntimeEnv;
  mediaMaxBytes: number;
  processMessage: (
    ctx: LineInboundContext,
    control: {
      cfg: OpenClawConfig;
      pendingGroupHistory?: GetReplyOptions["pendingGroupHistory"];
      turnAdoptionLifecycle?: LineWebhookTurnAdoptionLifecycle;
    },
  ) => Promise<void>;
  turnAdoptionLifecycle?: LineWebhookTurnAdoptionLifecycle;
  missingParts?: number;
  groupHistories?: Map<string, LineHistoryEntry[]>;
  historyLimit?: number;
}

async function sendLineHandlerText(params: {
  context: LineHandlerContext;
  text: string;
  replyToken?: string;
  pushTarget?: string;
  logLabel: string;
  authorize?: () => boolean | Promise<boolean>;
}): Promise<void> {
  const { context, logLabel, text } = params;
  const sendOptions = {
    cfg: context.cfg,
    accountId: context.account.accountId,
    channelAccessToken: context.account.channelAccessToken,
    ...(params.authorize ? { authorize: params.authorize } : {}),
  };
  if (params.replyToken) {
    if (params.authorize && !(await params.authorize())) {
      return;
    }
    try {
      await replyMessageLine(params.replyToken, [{ type: "text", text }], sendOptions);
      return;
    } catch (err) {
      logVerbose(`${logLabel}: ${String(err)}`);
      if (!canFallbackAfterLineReplyFailure(err)) {
        return;
      }
    }
  }
  if (!params.pushTarget || (params.authorize && !(await params.authorize()))) {
    return;
  }
  try {
    await pushMessageLine(params.pushTarget, text, sendOptions);
  } catch (err) {
    logVerbose(`${logLabel}: ${String(err)}`);
  }
}

async function sendLinePairingReply(params: {
  senderId: string;
  replyToken?: string;
  authorizeRecovery?: () => Promise<boolean>;
  context: LineHandlerContext;
}): Promise<void> {
  const { senderId, replyToken, context } = params;
  const idLabel = (() => {
    try {
      return resolvePairingIdLabel("line");
    } catch {
      return "lineUserId";
    }
  })();
  const senderIdLine = `Your ${idLabel}: ${senderId}`;
  const sendPairingReply = (text: string) =>
    sendLineHandlerText({
      context,
      text,
      replyToken,
      pushTarget: params.authorizeRecovery ? undefined : `line:${senderId}`,
      authorize: params.authorizeRecovery,
      logLabel: `line pairing reply failed for ${senderId}`,
    });

  let pendingCode: string | undefined;
  await createChannelPairingChallengeIssuer({
    channel: "line",
    accountId: context.account.accountId,
    upsertPairingRequest: async ({ id, meta }) => {
      const request = await upsertChannelPairingRequest({
        channel: "line",
        id,
        accountId: context.account.accountId,
        meta,
      });
      if (params.authorizeRecovery && !request.created && !request.refused) {
        pendingCode = request.code;
      }
      return request;
    },
  })({
    senderId,
    senderIdLine,
    onCreated: () => {
      logVerbose(`line pairing request sender=${senderId}`);
    },
    sendPairingReply,
  });
  if (pendingCode) {
    await sendPairingReply(
      getLineRuntime().channel.pairing.buildPairingReply({
        channel: "line",
        idLine: senderIdLine,
        code: pendingCode,
      }),
    );
  }
}

function isLineEventAdmitted(access: ResolvedChannelMessageIngress): boolean {
  return (
    access.senderAccess.decision === "allow" &&
    (access.ingress.admission === "dispatch" ||
      access.ingress.admission === "observe" ||
      access.ingress.admission === "skip")
  );
}

async function resolveLineEventAdmission(
  event: MessageEvent | webhook.MessageEditedEvent | PostbackEvent | JoinEvent,
  context: LineHandlerContext,
) {
  const { cfg, account } = context;
  const { userId, groupId, roomId, isGroup } = getLineSourceInfo(event.source);
  const senderId = userId ?? "";
  const groupConfig = resolveLineGroupConfigEntry(account.config.groups, { groupId, roomId });
  if (isGroup && groupConfig?.enabled === false) {
    logVerbose(`Blocked line group ${groupId ?? roomId ?? "unknown"} (group disabled)`);
    return null;
  }
  const rawText = event.type === "messageEdited" ? "" : resolveEventRawText(event);
  const kind = event.type === "messageEdited" ? "message" : event.type;
  const requireMention = isGroup ? groupConfig?.requireMention !== false : false;
  const dmPolicy = account.config.dmPolicy ?? "pairing";
  const { groupPolicy: runtimeGroupPolicy, providerMissingFallbackApplied } =
    resolveAllowlistProviderRuntimeGroupPolicy({
      providerConfigPresent: cfg.channels?.line !== undefined,
      groupPolicy: account.config.groupPolicy,
      defaultGroupPolicy: resolveDefaultGroupPolicy(cfg),
    });
  const groupPolicy: GroupPolicy =
    runtimeGroupPolicy === "disabled"
      ? "disabled"
      : groupConfig?.allowFrom !== undefined
        ? "allowlist"
        : runtimeGroupPolicy;
  const groupAllowFrom = normalizeStringEntries(
    firstDefined(groupConfig?.allowFrom, account.config.groupAllowFrom),
  );
  let preparedRoute: PreparedLineInboundRoute | undefined;
  let mentionFacts: LineInboundMentionAccess | undefined;
  const resolveAccess = async (contextBinding?: ChannelIngressContextBinding) =>
    await getLineRuntime().channel.inbound.ingress.resolveStable({
      channelId: "line",
      accountId: account.accountId,
      identity: lineIngressIdentity,
      cfg,
      readStoreAllowFrom: () => readChannelAllowFromStore("line", undefined, account.accountId),
      subject: event.type === "join" ? {} : { stableId: senderId },
      conversation: {
        kind: isGroup ? "group" : "direct",
        id: (groupId ?? roomId ?? senderId) || "unknown",
      },
      ...(contextBinding ? { contextBinding } : {}),
      mentionFacts,
      event: { kind: kind === "join" ? "system" : kind },
      dmPolicy,
      groupPolicy,
      policy: {
        groupAllowFromFallbackToAllowFrom: false,
        activation: {
          requireMention: isGroup && event.type === "message" && requireMention,
          allowTextCommands: true,
          implicitMentions: resolveChannelImplicitMentions({
            cfg,
            channel: "line",
            accountId: account.accountId,
          }),
        },
      },
      allowFrom: normalizeStringEntries(account.config.allowFrom),
      groupAllowFrom,
      command: {
        hasControlCommand: event.type !== "messageEdited" && hasControlCommand(rawText, cfg),
        groupOwnerAllowFrom: "none",
      },
    });
  let access = await resolveAccess();
  if (isGroup && event.type === "message" && isLineEventAdmitted(access)) {
    preparedRoute = await prepareLineInboundRoute({ source: event.source, cfg, account });
    const mentionRegexes = buildMentionRegexes(cfg, preparedRoute.mentionAgentId);
    const wasMentionedByNative = isLineBotMentioned(event.message);
    const wasMentionedByPattern =
      event.message.type === "text" ? matchesMentionPatterns(rawText, mentionRegexes) : false;
    mentionFacts = {
      canDetectMention: event.message.type === "text",
      wasMentioned: wasMentionedByNative || wasMentionedByPattern,
      explicitlyMentionedBot: wasMentionedByNative,
      hasAnyMention: hasAnyLineMention(event.message),
      implicitMentionKinds: implicitMentionKindWhen(
        "quoted_bot",
        quotesLineBotMessage(account.accountId, resolveLineQuotedMessageId(event.message)),
      ),
    };
    access = await resolveAccess();
  }
  warnMissingProviderGroupPolicyFallbackOnce({
    providerMissingFallbackApplied,
    providerKey: "line",
    accountId: account.accountId,
    log: (message) => logVerbose(message),
  });

  if (event.type === "join") {
    const roomAllowed =
      groupPolicy !== "disabled" &&
      (groupPolicy !== "allowlist" || access.state.allowlists.group.hasMatchableEntries);
    return roomAllowed ? { access, resolveBoundAccess: resolveAccess } : null;
  }

  if (isLineEventAdmitted(access)) {
    const mentions = mentionFacts
      ? {
          ...mentionFacts,
          wasMentioned: access.activationAccess.effectiveWasMentioned ?? mentionFacts.wasMentioned,
          requireMention,
        }
      : undefined;
    return { access, resolveBoundAccess: resolveAccess, mentions, preparedRoute };
  }

  if (access.senderAccess.decision === "allow") {
    logVerbose(`Blocked line event (${access.ingress.reasonCode})`);
    return null;
  }

  if (isGroup) {
    if (groupConfig?.allowFrom !== undefined) {
      if (!senderId) {
        logVerbose("Blocked line group message (group allowFrom override, no sender ID)");
        return null;
      }
      if (access.senderAccess.reasonCode !== "group_policy_allowed") {
        logVerbose(`Blocked line group sender ${senderId} (group allowFrom override)`);
        return null;
      }
    }
    if (access.senderAccess.reasonCode === "group_policy_disabled") {
      logVerbose("Blocked line group message (groupPolicy: disabled)");
    } else if (!senderId && groupPolicy === "allowlist") {
      logVerbose("Blocked line group message (no sender ID, groupPolicy: allowlist)");
    } else if (access.senderAccess.reasonCode === "group_policy_empty_allowlist") {
      logVerbose("Blocked line group message (groupPolicy: allowlist, no groupAllowFrom)");
    } else {
      logVerbose(`Blocked line group message from ${senderId} (groupPolicy: allowlist)`);
    }
    return null;
  }

  if (access.senderAccess.reasonCode === "dm_policy_disabled") {
    logVerbose("Blocked line sender (dmPolicy: disabled)");
    return null;
  }

  if (access.senderAccess.decision === "pairing") {
    if (!senderId) {
      logVerbose("Blocked line sender (dmPolicy: pairing, no sender ID)");
      return null;
    }
    const recover =
      event.type === "message" &&
      event.source?.type === "user" &&
      event.message.type === "text" &&
      event.message.text === "OPENCLAW PAIRING CODE";
    if (recover && (event.mode !== "active" || !event.replyToken)) {
      return null;
    }
    await sendLinePairingReply({
      senderId,
      authorizeRecovery: recover
        ? async () => (await resolveAccess()).senderAccess.decision === "pairing"
        : undefined,
      replyToken: "replyToken" in event ? event.replyToken : undefined,
      context,
    });
    return null;
  }

  logVerbose(
    `Blocked line sender ${senderId || "unknown"} (dmPolicy: ${
      account.config.dmPolicy ?? "pairing"
    })`,
  );
  return null;
}

function resolveLineQuotedMessageId(message: MessageEvent["message"]): string | undefined {
  return message.type === "text" || message.type === "sticker"
    ? message.quotedMessageId
    : undefined;
}

function resolveEventRawText(event: MessageEvent | PostbackEvent | JoinEvent): string {
  if (event.type === "message") {
    const msg = event.message;
    if (msg.type === "text") {
      return readLineTextMessageBody(msg);
    }
    return "";
  }
  if (event.type === "postback") {
    return event.postback?.data?.trim() ?? "";
  }
  return "";
}

function lineQuestionOutcomeNotice(status: "already-terminal" | "failed"): string {
  if (status === "already-terminal") {
    return "That question is no longer waiting for an answer.";
  }
  return "Could not record that answer. Reply with the option text instead.";
}

function orderedLineSetMessages(
  message: MessageEvent["message"],
  setParts: readonly MessageEvent[],
): readonly MessageEvent["message"][] {
  const messages = [message, ...setParts.map((partEvent) => partEvent.message)];
  const indexOf = (part: (typeof messages)[number]) =>
    part.type === "image" ? (part.imageSet?.index ?? Number.MAX_SAFE_INTEGER) : 0;
  return messages.toSorted((left, right) => indexOf(left) - indexOf(right));
}

export async function handleLineWebhookEvents(
  events: readonly webhook.Event[],
  context: LineHandlerContext,
): Promise<void> {
  const [event, ...setParts] = events;
  if (!event) {
    return;
  }
  try {
    switch (event.type) {
      case "messageEdited": {
        const { source, message } = event;
        if (
          context.groupHistories &&
          source?.type === "group" &&
          source.userId &&
          message?.type === "text" &&
          message.id &&
          typeof message.text === "string" &&
          (await resolveLineEventAdmission(event, context))
        ) {
          editLineGroupHistory(
            context.groupHistories,
            source.groupId,
            source.userId,
            message.id,
            event.timestamp,
            readLineTextMessageBody(message),
          );
        }
        return;
      }
      case "message": {
        const messageSetParts = setParts.filter(
          (part): part is MessageEvent => part.type === "message",
        );
        const { cfg, account, runtime, mediaMaxBytes, processMessage } = context;
        const message = event.message;

        const decision = await resolveLineEventAdmission(event, context);
        if (!decision) {
          return;
        }

        const { isGroup, groupId, roomId, userId } = getLineSourceInfo(event.source);
        if (isGroup && decision.access.activationAccess.shouldSkip) {
          const rawText = message.type === "text" ? readLineTextMessageBody(message) : "";
          const historyKey = groupId ?? roomId;
          const groupsConfigPath = resolveChannelGroupsConfigPath({
            cfg,
            channel: "line",
            accountId: account.accountId,
            groups: account.config.groups,
          });
          logInboundDrop({
            log: runtime.log,
            channel: "line",
            reason: "no mention",
            target: historyKey,
            onceKey: JSON.stringify([account.accountId, historyKey]),
            hint: `Mention patterns can be derived from the agent identity name. Set ${groupsConfigPath}[${JSON.stringify(historyKey)}].requireMention=false to process messages without a mention. Preserve existing groups entries; when adding the first groups map, include "*": {} to keep other chats admitted.`,
          });
          const senderId = userId ?? "unknown";
          if (historyKey && context.groupHistories) {
            const displayName = userId
              ? await getUserDisplayName(userId, {
                  cfg,
                  accountId: account.accountId,
                  channelAccessToken: account.channelAccessToken,
                  groupId,
                  roomId,
                })
              : senderId;
            const sender = displayName === senderId ? senderId : `${displayName} (${senderId})`;
            createChannelHistoryWindow({ historyMap: context.groupHistories }).record({
              historyKey,
              limit: context.historyLimit ?? DEFAULT_GROUP_HISTORY_LIMIT,
              entry: {
                sender,
                body: rawText || `<${message.type}>`,
                ...(groupId && userId && message.type === "text"
                  ? { line: { userId, messageId: message.id } }
                  : {}),
                timestamp: event.timestamp,
              },
            });
          }
          return;
        }

        const groupHistoryKey = isGroup ? (groupId ?? roomId) : undefined;
        const historyReservation = reserveLineGroupHistory(
          context.groupHistories,
          groupHistoryKey,
          context.historyLimit ?? DEFAULT_GROUP_HISTORY_LIMIT,
        );

        try {
          const allMedia: MediaRef[] = [];
          let mediaUnavailable = false;
          const abortSignal = context.turnAdoptionLifecycle?.abortSignal;
          for (const part of orderedLineSetMessages(message, messageSetParts)) {
            if (!isDownloadableLineMessageType(part.type)) {
              continue;
            }
            try {
              const originalFilename =
                part.type === "file" ? normalizeOptionalString(part.fileName) : undefined;
              const media = await downloadLineMedia(
                part.id,
                account.channelAccessToken,
                mediaMaxBytes,
                {
                  originalFilename,
                  ...(abortSignal ? { signal: abortSignal } : {}),
                },
              );
              abortSignal?.throwIfAborted();
              allMedia.push({
                path: media.path,
                contentType: media.contentType,
                ...(originalFilename ? { fileName: originalFilename } : {}),
              });
            } catch (err) {
              if (abortSignal?.aborted) {
                throw abortSignal.reason;
              }
              if (isRetryableLineInboundMediaError(err)) {
                throw err;
              }
              mediaUnavailable = true;
              const errMsg = String(err);
              if (errMsg.includes("exceeds") && errMsg.includes("limit")) {
                logVerbose(`line: media exceeds size limit for message ${part.id}`);
              } else {
                runtime.error?.(danger(`line: failed to download media: ${errMsg}`));
              }
            }
          }

          const answerAs = messageSetParts.reduce(
            (freshest, part) => (part.timestamp > freshest.timestamp ? part : freshest),
            event,
          );

          const messageContext = await buildLineMessageContext({
            event: answerAs,
            allMedia,
            mediaUnavailable,
            ...(context.missingParts === undefined ? {} : { missingParts: context.missingParts }),
            cfg,
            account,
            preparedRoute: decision.preparedRoute,
            commandAuthorized: decision.access.commandAccess.authorized,
            resolveChannelIngress: decision.resolveBoundAccess,
            inboundHistory: historyReservation.inboundHistory,
            mentions: decision.mentions,
          });
          if (messageContext) {
            await processMessage(messageContext, {
              cfg: context.cfg,
              pendingGroupHistory: historyReservation.pendingGroupHistory,
              ...(context.turnAdoptionLifecycle
                ? { turnAdoptionLifecycle: context.turnAdoptionLifecycle }
                : {}),
            });
            historyReservation.commit();
          }
        } finally {
          historyReservation.release();
        }
        break;
      }
      case "follow":
      case "unfollow":
        break;
      case "join": {
        const { groupId, roomId, isGroup } = getLineSourceInfo(event.source);
        const conversationId = groupId ?? roomId;
        if (!isGroup || !conversationId) {
          return;
        }
        logVerbose(`line: bot joined ${groupId ? `group ${groupId}` : `room ${roomId}`}`);
        const { cfg, account } = context;
        const roomAllowed = Boolean(await resolveLineEventAdmission(event, context));
        await reportChannelRoomJoin({
          cfg,
          channel: "line",
          accountId: account.accountId,
          conversationId,
          deliverTo: conversationId,
          route: resolveAgentRoute({
            cfg,
            channel: "line",
            accountId: account.accountId,
            peer: { kind: "group", id: conversationId },
          }),
          roomAllowed,
          resolveRoomContext: async () => {
            const roomContext = { historyUnavailable: true };
            const title = groupId
              ? await getLineGroupName(groupId, {
                  cfg,
                  accountId: account.accountId,
                  channelAccessToken: account.channelAccessToken,
                })
              : undefined;
            return title ? { ...roomContext, title } : roomContext;
          },
        });
        break;
      }
      case "leave": {
        const { groupId, roomId } = getLineSourceInfo(event.source);
        logVerbose(`line: bot left ${groupId ? `group ${groupId}` : `room ${roomId}`}`);
        break;
      }
      case "postback": {
        const data = event.postback.data;

        const decision = await resolveLineEventAdmission(event, context);
        if (!decision) {
          return;
        }

        const question = parseLineQuestionPostbackData(data ?? "");
        if (question) {
          const { userId, groupId, roomId } = getLineSourceInfo(event.source);
          const authorize = async () => isLineEventAdmitted(await decision.resolveBoundAccess());
          const outcome = await resolveLineQuestionPostback({
            cfg: context.cfg,
            callback: question,
            accountId: context.account.accountId,
            ...(userId ? { senderId: userId } : {}),
            authorize,
          });
          const pushTarget = groupId ?? roomId ?? (userId ? `line:${userId}` : undefined);
          if (outcome.status === "answered" || outcome.status === "denied" || !pushTarget) {
            return;
          }
          await sendLineHandlerText({
            context,
            replyToken: event.replyToken,
            pushTarget,
            logLabel: "line: question answer notice failed",
            text: lineQuestionOutcomeNotice(outcome.status),
            authorize,
          });
          return;
        }

        if (isLineQuestionPostbackData(data ?? "")) {
          return;
        }

        const postbackContext = await buildLinePostbackContext({
          event,
          cfg: context.cfg,
          account: context.account,
          commandAuthorized: decision.access.commandAccess.authorized,
          resolveChannelIngress: decision.resolveBoundAccess,
        });
        if (!postbackContext) {
          return;
        }

        await context.processMessage(postbackContext, {
          cfg: context.cfg,
          ...(context.turnAdoptionLifecycle
            ? { turnAdoptionLifecycle: context.turnAdoptionLifecycle }
            : {}),
        });
        break;
      }
      default:
        logVerbose(`line: unhandled event type: ${event.type}`);
    }
  } catch (err) {
    context.runtime.error?.(danger(`line: event handler failed: ${String(err)}`));
    throw toErrorObject(err, "Non-Error thrown");
  }
}
