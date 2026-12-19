import { setTimeout as delay } from "node:timers/promises";
import {
  buildChannelApprovalExpiredText,
  buildChannelApprovalResolvedText,
  type ChannelApprovalKind,
  createChannelApprovalNativeRuntimeAdapterAsync,
  resolvePreparedApprovalAccountId,
} from "openclaw/plugin-sdk/approval-handler-runtime";
import { buildChannelApprovalNativeTargetKey } from "openclaw/plugin-sdk/approval-native-runtime";
import {
  buildApprovalNativeControlsPromptText,
  buildApprovalReactionPendingContent,
} from "openclaw/plugin-sdk/approval-reaction-runtime";
import type { ExecApprovalReplyDecision } from "openclaw/plugin-sdk/approval-reply-runtime";
import { createActionGate } from "openclaw/plugin-sdk/channel-actions";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createLazyRuntimeNamedExport } from "openclaw/plugin-sdk/lazy-runtime";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { resolveIMessageAccount } from "./accounts.js";
import { getIMessageApprovalApprovers } from "./approval-auth.js";
import {
  buildApprovalPollOptions,
  iMessageApprovalPollTargets,
  mapSentPollOptionsToDecisions,
} from "./approval-polls.js";
import {
  buildIMessageApprovalConversationKeyForTarget,
  registerIMessageApprovalReactionTarget,
  unregisterIMessageApprovalReactionTarget,
  type IMessageApprovalConversationKey,
} from "./approval-reactions.js";
import { DEFAULT_IMESSAGE_SEND_TIMEOUT_MS } from "./constants.js";
import { extractMarkdownFormatRuns } from "./markdown-format.js";
import { normalizeIMessageMessageId } from "./message-guid.js";
import { sendWithIMessageBridgeEcho } from "./monitor/persisted-echo-cache.js";
import { normalizeIMessageMessagingTarget } from "./normalize.js";
import { getCachedIMessagePrivateApiStatus } from "./private-api-status.js";
import { sendMessageIMessage } from "./send.js";
import { parseIMessageTarget } from "./targets.js";

const log = createSubsystemLogger("imessage/approvals");

const loadIMessageActionsRuntime = createLazyRuntimeNamedExport(
  () => import("./actions.runtime.js"),
  "imessageActionsRuntime",
);

const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const APPROVAL_POLL_ORDERING_DELAY_MS = 1_100;

type IMessagePendingDelivery = {
  text: string;
  pollText: string;
  allowedDecisions: readonly ExecApprovalReplyDecision[];
};
type PreparedIMessageApprovalTarget = {
  to: string;
  accountId?: string;
};
type IMessageApprovalPromptBinding = NonNullable<
  Parameters<typeof sendMessageIMessage>[2]["approvalPrompt"]
>;
type PendingIMessageApprovalEntry = {
  accountId?: string;
  to: string;
  conversation: IMessageApprovalConversationKey;
  messageId: string;
  hintMessageId?: string;
  reactionFallbackVisible?: boolean;
  poll?: {
    pollGuid?: string;
    optionDecisions: ReadonlyArray<readonly [string, ExecApprovalReplyDecision]>;
  };
};
type IMessageFinalPayload = {
  text: string;
};

type IMessageApprovalTargetTransport = "imessage" | "sms" | "unknown";

function classifyIMessageApprovalTargetTransport(params: {
  cfg: OpenClawConfig;
  target: PreparedIMessageApprovalTarget;
}): IMessageApprovalTargetTransport {
  const account = resolveIMessageAccount({ cfg: params.cfg, accountId: params.target.accountId });
  const parsedTarget = parseIMessageTarget(params.target.to);
  if (parsedTarget.kind === "handle") {
    if (parsedTarget.service === "imessage" || parsedTarget.service === "sms") {
      return parsedTarget.service;
    }
    return account.config.service === "imessage" || account.config.service === "sms"
      ? account.config.service
      : "unknown";
  }
  const conversationId =
    parsedTarget.kind === "chat_guid"
      ? parsedTarget.chatGuid
      : parsedTarget.kind === "chat_identifier"
        ? parsedTarget.chatIdentifier
        : "";
  if (/^iMessage;/i.test(conversationId)) {
    return "imessage";
  }
  if (/^SMS;/i.test(conversationId)) {
    return "sms";
  }
  return "unknown";
}

async function clearIMessageApprovalBindings(entry: PendingIMessageApprovalEntry): Promise<void> {
  const accountId = entry.accountId?.trim();
  if (!accountId) {
    return;
  }
  const deletions: Promise<void>[] = [];
  for (const messageId of [entry.messageId, entry.hintMessageId]) {
    if (messageId && (!entry.poll || entry.reactionFallbackVisible)) {
      deletions.push(
        unregisterIMessageApprovalReactionTarget({
          accountId,
          conversation: entry.conversation,
          messageId,
        }),
      );
    }
  }
  if (entry.poll) {
    deletions.push(
      iMessageApprovalPollTargets.unregister({
        accountId,
        conversation: entry.conversation,
        pollGuid: entry.poll.pollGuid,
        optionDecisions: entry.poll.optionDecisions,
      }),
    );
  }
  await Promise.all(deletions);
}

function shouldThreadApprovalUpdate(to: string): boolean {
  try {
    const parsed = parseIMessageTarget(to);
    if (parsed.kind === "handle" && parsed.service === "sms") {
      return false;
    }
  } catch {
    return true;
  }
  return true;
}

const eagerlyBoundApprovalEntries = new WeakSet<PendingIMessageApprovalEntry>();

async function bindIMessageApprovalEntry(params: {
  entry: PendingIMessageApprovalEntry;
  approvalId: string;
  approvalKind: ChannelApprovalKind;
  allowedDecisions: readonly ExecApprovalReplyDecision[];
  expiresAtMs: number;
  pollTargetWasRegisteredDuringDelivery?: boolean;
}): Promise<true | null> {
  const accountId = params.entry.accountId?.trim();
  if (!accountId) {
    log.error(
      `imessage approvals: refusing to bind reaction target for ${params.approvalId}; missing accountId in prepared entry`,
    );
    return null;
  }
  const ttlMs = params.expiresAtMs - Date.now();
  if (ttlMs <= 0) {
    log.error(
      `imessage approvals: refusing to bind reaction target for ${params.approvalId}; approval already expired at bind time`,
    );
    return null;
  }
  const reactionRegistrations =
    params.entry.poll && !params.entry.reactionFallbackVisible
      ? []
      : [params.entry.messageId, params.entry.hintMessageId]
          .filter((messageId): messageId is string => Boolean(messageId))
          .map((messageId) =>
            registerIMessageApprovalReactionTarget({
              accountId,
              conversation: params.entry.conversation,
              messageId,
              approvalId: params.approvalId,
              approvalKind: params.approvalKind,
              allowedDecisions: params.allowedDecisions,
              ttlMs,
            }),
          );
  const pollRegistration = params.entry.poll
    ? params.pollTargetWasRegisteredDuringDelivery ||
      iMessageApprovalPollTargets.register({
        accountId,
        conversation: params.entry.conversation,
        pollGuid: params.entry.poll.pollGuid,
        approvalId: params.approvalId,
        approvalKind: params.approvalKind,
        optionDecisions: params.entry.poll.optionDecisions,
        expiresAtMs: params.expiresAtMs,
      })
    : false;
  const [reactionTargets, pollBound] = await Promise.all([
    Promise.all(reactionRegistrations),
    pollRegistration,
  ]);
  return reactionTargets.some(Boolean) || pollBound ? true : null;
}

export const imessageApprovalNativeRuntime = createChannelApprovalNativeRuntimeAdapterAsync<
  IMessagePendingDelivery,
  PreparedIMessageApprovalTarget,
  PendingIMessageApprovalEntry,
  true,
  IMessageFinalPayload
>({
  eventKinds: ["exec", "plugin", "system-agent"],
  availability: {
    isConfigured: ({ context }) => Boolean(context),
    shouldHandle: ({ context }) => Boolean(context),
  },
  presentation: {
    buildPendingPayload: ({ request, nowMs, view }) => {
      const { reactionPayload } = buildApprovalReactionPendingContent({ request, view, nowMs });
      return {
        text: reactionPayload.text ?? "",
        pollText: buildApprovalNativeControlsPromptText({ view, nowMs }),
        allowedDecisions: reactionPayload.allowedDecisions,
      };
    },
    buildResolvedResult: ({ request, resolved, view }) => ({
      kind: "update",
      payload: { text: buildChannelApprovalResolvedText({ request, resolved, view }) },
    }),
    buildExpiredResult: ({ request, view }) => ({
      kind: "update",
      payload: { text: buildChannelApprovalExpiredText({ request, view }) },
    }),
  },
  transport: {
    prepareTarget: ({ plannedTarget, accountId }) => {
      const to = normalizeIMessageMessagingTarget(plannedTarget.target.to);
      if (!to) {
        return null;
      }
      const prepared: PreparedIMessageApprovalTarget = {
        to,
        accountId: resolvePreparedApprovalAccountId({
          plannedAccountId: (plannedTarget.target as { accountId?: string | null }).accountId,
          contextAccountId: accountId,
        }),
      };
      return {
        dedupeKey: `${prepared.accountId ?? ""}:${buildChannelApprovalNativeTargetKey({
          to: prepared.to,
        })}`,
        target: prepared,
      };
    },
    deliverPending: async ({ cfg, preparedTarget, plannedTarget, pendingPayload, view }) => {
      const canUsePoll = (surface: string): boolean => {
        if (surface !== "origin" && surface !== "approver-dm") {
          return false;
        }
        if (
          buildApprovalPollOptions({ allowedDecisions: pendingPayload.allowedDecisions }).length < 2
        ) {
          return false;
        }
        try {
          const account = resolveIMessageAccount({ cfg, accountId: preparedTarget.accountId });
          if (
            classifyIMessageApprovalTargetTransport({
              cfg,
              target: preparedTarget,
            }) === "sms"
          ) {
            return false;
          }
          if (
            !createActionGate(account.config.actions)("polls") ||
            getIMessageApprovalApprovers({
              cfg,
              accountId: account.accountId,
            }).length === 0
          ) {
            return false;
          }
          const cliPath = account.config.cliPath?.trim() || "imsg";
          const status = getCachedIMessagePrivateApiStatus(cliPath);
          return (
            status?.available === true &&
            status?.selectors?.pollPayloadMessage === true &&
            status.cliCapabilities?.pollSendSupportsNoComment === true
          );
        } catch {
          return false;
        }
      };
      const expectPoll = canUsePoll(plannedTarget.surface);
      const conversation = buildIMessageApprovalConversationKeyForTarget(preparedTarget.to);
      if (!conversation) {
        return null;
      }
      const accountId = resolveIMessageAccount({
        cfg,
        accountId: preparedTarget.accountId,
      }).accountId;
      const targetTransport = expectPoll
        ? classifyIMessageApprovalTargetTransport({ cfg, target: preparedTarget })
        : "unknown";
      const reactionFallbackVisible = !expectPoll || targetTransport !== "imessage";
      const promptText = reactionFallbackVisible ? pendingPayload.text : pendingPayload.pollText;
      const approvalPrompt: IMessageApprovalPromptBinding = {
        approvalId: view.approvalId,
        approvalKind: view.approvalKind,
        allowedDecisions: pendingPayload.allowedDecisions,
      };
      const result = await sendMessageIMessage(preparedTarget.to, promptText, {
        config: cfg,
        ...(reactionFallbackVisible ? { approvalPrompt } : {}),
        conversationReadOrigin: "direct-operator",
        ...(preparedTarget.accountId ? { accountId: preparedTarget.accountId } : {}),
      });
      if (!result.guid) {
        return null;
      }
      const confirmedTransport =
        result.service ??
        (result.chatGuid && /^iMessage;/i.test(result.chatGuid)
          ? "imessage"
          : result.chatGuid && /^SMS;/i.test(result.chatGuid)
            ? "sms"
            : targetTransport);
      const poll =
        expectPoll && confirmedTransport === "imessage"
          ? await (async () => {
              const { approvalId, approvalKind, expiresAtMs } = view;
              const { pollText: question, allowedDecisions } = pendingPayload;
              const options = buildApprovalPollOptions({ allowedDecisions });
              try {
                const account = resolveIMessageAccount({
                  cfg,
                  accountId: preparedTarget.accountId,
                });
                const cliOptions = {
                  cliPath: account.config.cliPath?.trim() || "imsg",
                  dbPath: account.config.dbPath?.trim() || undefined,
                  timeoutMs: account.config.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
                };
                const target = parseIMessageTarget(preparedTarget.to);
                let chatGuid: string | null;
                if (target.kind === "chat_guid") {
                  chatGuid = target.chatGuid;
                } else {
                  const runtime = await loadIMessageActionsRuntime();
                  chatGuid = await runtime.resolveChatGuidForTarget({
                    target:
                      target.kind === "handle"
                        ? {
                            kind: "chat_identifier",
                            chatIdentifier: `${target.service === "sms" ? "SMS" : "iMessage"};-;${target.to}`,
                          }
                        : target,
                    options: cliOptions,
                    conversationReadOrigin: "direct-operator",
                  });
                }
                if (!chatGuid || /^SMS;/i.test(chatGuid)) {
                  return null;
                }
                await delay(APPROVAL_POLL_ORDERING_DELAY_MS);
                const runtime = await loadIMessageActionsRuntime();
                const sent = await sendWithIMessageBridgeEcho(
                  {
                    accountId: account.accountId,
                    chatGuid,
                    sendTimeoutMs: Math.max(
                      account.config.probeTimeoutMs ?? 0,
                      DEFAULT_IMESSAGE_SEND_TIMEOUT_MS,
                    ),
                  },
                  () =>
                    runtime.sendPoll({
                      chatGuid,
                      question: extractMarkdownFormatRuns(question).text,
                      choices: options.map((option) => option.text),
                      suppressComment: true,
                      options: cliOptions,
                    }),
                );
                const pollGuid = normalizeIMessageMessageId(sent.messageId);
                const optionDecisions = mapSentPollOptionsToDecisions({
                  requested: options,
                  sent: sent.pollOptions,
                });
                if (optionDecisions.length !== options.length) {
                  log.error(
                    "imessage approvals: imsg poll response did not return a complete option mapping",
                  );
                  await iMessageApprovalPollTargets.registerTombstone({
                    accountId: account.accountId,
                    conversation: { chatGuid },
                    ...(pollGuid ? { pollGuid } : {}),
                    optionIds: sent.pollOptions.map((option) => option.id),
                    approvalId,
                  });
                  return null;
                }
                const registered = await iMessageApprovalPollTargets.register({
                  accountId: account.accountId,
                  conversation: { chatGuid },
                  ...(pollGuid ? { pollGuid } : {}),
                  approvalId,
                  approvalKind,
                  optionDecisions,
                  expiresAtMs,
                });
                if (!registered) {
                  await iMessageApprovalPollTargets.registerTombstone({
                    accountId: account.accountId,
                    conversation: { chatGuid },
                    ...(pollGuid ? { pollGuid } : {}),
                    optionIds: optionDecisions.map(([optionId]) => optionId),
                    approvalId,
                  });
                  log.error("imessage approvals: poll target could not be registered");
                  return null;
                }
                return {
                  ...(pollGuid ? { pollGuid } : {}),
                  chatGuid,
                  optionDecisions,
                };
              } catch (error) {
                log.warn(
                  `imessage approvals: poll send failed, falling back to tapbacks: ${String(error)}`,
                );
                return null;
              }
            })()
          : null;
      let hintMessageId: string | undefined;
      if (expectPoll && !poll && !reactionFallbackVisible) {
        try {
          const fallback = await sendMessageIMessage(preparedTarget.to, pendingPayload.text, {
            config: cfg,
            approvalPrompt,
            conversationReadOrigin: "direct-operator",
            ...(preparedTarget.accountId ? { accountId: preparedTarget.accountId } : {}),
            replyToId: result.guid,
          });
          hintMessageId = fallback.guid;
        } catch (error) {
          log.error(`imessage approvals: text-fallback recovery failed: ${String(error)}`);
        }
      }
      const entry: PendingIMessageApprovalEntry = {
        accountId,
        to: preparedTarget.to,
        conversation: poll ? { ...conversation, chatGuid: poll.chatGuid } : conversation,
        messageId: result.guid,
        ...(hintMessageId ? { hintMessageId } : {}),
        ...(poll && reactionFallbackVisible ? { reactionFallbackVisible: true } : {}),
        ...(poll
          ? {
              poll: {
                ...(poll.pollGuid ? { pollGuid: poll.pollGuid } : {}),
                optionDecisions: poll.optionDecisions,
              },
            }
          : {}),
      };
      const bound = await bindIMessageApprovalEntry({
        entry,
        approvalId: view.approvalId,
        approvalKind: view.approvalKind,
        allowedDecisions: pendingPayload.allowedDecisions,
        expiresAtMs: view.expiresAtMs,
        pollTargetWasRegisteredDuringDelivery: Boolean(entry.poll),
      });
      if (bound) {
        eagerlyBoundApprovalEntries.add(entry);
      }
      return entry;
    },
    updateEntry: async ({ cfg, entry, payload }) => {
      await sendMessageIMessage(entry.to, payload.text, {
        config: cfg,
        conversationReadOrigin: "direct-operator",
        ...(entry.accountId ? { accountId: entry.accountId } : {}),
        ...(shouldThreadApprovalUpdate(entry.to) ? { replyToId: entry.messageId } : {}),
      });
    },
  },
  interactions: {
    bindPending: ({ entry, request, view, pendingPayload }) => {
      if (eagerlyBoundApprovalEntries.delete(entry)) {
        return true;
      }
      return bindIMessageApprovalEntry({
        entry,
        approvalId: request.id,
        approvalKind: view.approvalKind,
        allowedDecisions: pendingPayload.allowedDecisions,
        expiresAtMs: view.expiresAtMs,
      });
    },
    unbindPending: ({ entry }) => clearIMessageApprovalBindings(entry),
    cancelDelivered: ({ entry }) => clearIMessageApprovalBindings(entry),
  },
  observe: {
    onDeliveryError: ({ error, request }) => {
      log.error(`imessage approvals: failed to send request ${request.id}: ${String(error)}`);
    },
  },
});
