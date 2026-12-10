import type {
  ChannelApprovalCapabilityHandlerContext,
  ChannelApprovalKind,
  PendingApprovalView,
} from "openclaw/plugin-sdk/approval-handler-runtime";
import { createChannelApprovalNativeRuntimeAdapterAsync } from "openclaw/plugin-sdk/approval-handler-runtime";
import { buildChannelApprovalNativeTargetKey } from "openclaw/plugin-sdk/approval-native-runtime";
import {
  buildPluginApprovalPendingReplyPayload,
  buildApprovalPresentationFromActionDescriptors,
  buildExecApprovalPendingReplyPayload,
  formatExecApprovalExpiresIn,
} from "openclaw/plugin-sdk/approval-reply-runtime";
import type { ExecApprovalPendingReplyParams } from "openclaw/plugin-sdk/approval-reply-runtime";
import { buildApprovalPendingReplyPayload } from "openclaw/plugin-sdk/approval-runtime";
import type {
  ExecApprovalRequest,
  PluginApprovalRequest,
  SystemAgentApprovalRequest,
} from "openclaw/plugin-sdk/approval-runtime";
import {
  buildOutboundSessionContext,
  sendDurableMessageBatch,
} from "openclaw/plugin-sdk/channel-outbound";
import { resolveGatewayPublicOrigin } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { buildTelegramApprovalCallbackData } from "./approval-callback-data.js";
import {
  buildTelegramNativeExpiredApprovalText,
  buildTelegramNativeResolvedApprovalText,
} from "./approval-terminal.js";
import { buildTelegramRoutingTarget } from "./bot/helpers.js";
import { normalizeTelegramButtonStyle, resolveTelegramInlineButtons } from "./button-types.js";
import { normalizeControlUiBasePath } from "./control-ui-base-path.js";
import {
  isTelegramExecApprovalHandlerConfigured,
  shouldHandleTelegramExecApprovalRequest,
} from "./exec-approvals.js";
import { escapeTelegramHtml } from "./format.js";
import { parseTelegramThreadId } from "./outbound-params.js";
import {
  editMessageReplyMarkupTelegram,
  editMessageTelegram,
  sendMessageTelegram,
  sendTypingTelegram,
} from "./send.js";
import { normalizeTelegramChatId, parseTelegramTarget } from "./targets.js";
import { resolveTelegramSendThreadSpec } from "./thread-spec.js";

const log = createSubsystemLogger("telegram/approvals");
// Retain one origin notice across all terminal entries for an approval.
// The finalization observer releases it after fan-out; without this lifecycle bound, ids leak.
const terminalizedSystemAgentApprovals = new Set<string>();

type ApprovalRequest = ExecApprovalRequest | PluginApprovalRequest | SystemAgentApprovalRequest;
type TelegramApprovalTarget = {
  chatId: string;
  messageThreadId?: number;
  directMessagesTopicId?: number;
};
type TelegramPendingDelivery = {
  text: string;
  buttons: ReturnType<typeof resolveTelegramInlineButtons>;
};
type TelegramApprovalHandlerContext = {
  token: string;
};

function approvalTargetKey(target: TelegramApprovalTarget): string {
  return buildTelegramRoutingTarget(
    target.chatId,
    resolveTelegramSendThreadSpec({
      messageThreadId: target.messageThreadId,
      targetDirectMessagesTopicId: target.directMessagesTopicId,
      chatType: parseTelegramTarget(target.chatId).chatType,
    }),
  );
}

function resolveHandlerContext(params: ChannelApprovalCapabilityHandlerContext) {
  const context = params.context as TelegramApprovalHandlerContext | undefined;
  const accountId = normalizeOptionalString(params.accountId) ?? "";
  if (!context?.token || !accountId) {
    return null;
  }
  return {
    accountId,
    context,
    options: () => ({ cfg: params.cfg, token: context.token, accountId }),
  };
}

function buildPendingPayload(params: {
  cfg: ChannelApprovalCapabilityHandlerContext["cfg"];
  request: ApprovalRequest;
  approvalKind: ChannelApprovalKind;
  nowMs: number;
  view: PendingApprovalView;
}): TelegramPendingDelivery {
  if (params.approvalKind === "system-agent") {
    const view = params.view;
    if (view.approvalKind !== "system-agent") {
      throw new Error("system-agent approval request and view kinds do not match");
    }
    const origin = resolveGatewayPublicOrigin(params.cfg);
    const reviewUrl =
      origin && params.cfg.gateway?.controlUi?.enabled !== false
        ? `${origin}${normalizeControlUiBasePath(
            params.cfg.gateway?.controlUi?.basePath?.trim() ?? "",
            "one",
          )}/approve/${encodeURIComponent(params.request.id)}`
        : undefined;
    const lines = [
      "🔒 OpenClaw change requires approval",
      `Change: ${view.operationSummary}`,
      `Agent: ${view.agentId ?? "unknown"}`,
      `Expires in: ${formatExecApprovalExpiresIn(params.request.expiresAtMs, params.nowMs)}`,
    ];
    const decisionButtons = view.actions.flatMap((action) => {
      const approvalAction = action.action;
      if (!approvalAction || approvalAction.type !== "approval") {
        return [];
      }
      const callbackData = buildTelegramApprovalCallbackData(approvalAction);
      const style = normalizeTelegramButtonStyle(action.style);
      return callbackData
        ? [{ text: action.label, callback_data: callbackData, ...(style ? { style } : {}) }]
        : [];
    });
    const buttons = decisionButtons.length > 0 ? [decisionButtons] : [];
    return {
      text:
        buildApprovalPendingReplyPayload({
          approvalKind: "system-agent",
          approvalId: params.request.id,
          approvalSlug: params.request.id.slice(0, 8),
          allowedDecisions: view.actions.map((action) => action.decision),
          text: lines.join("\n"),
          explanation: view.explanation,
        }).text ?? "",
      buttons: reviewUrl ? [[{ text: "Review in OpenClaw", url: reviewUrl }], ...buttons] : buttons,
    };
  }
  const execView = params.view.approvalKind === "exec" ? params.view : undefined;
  const payload =
    params.approvalKind === "plugin"
      ? buildPluginApprovalPendingReplyPayload({
          request: params.request as PluginApprovalRequest,
          nowMs: params.nowMs,
          explanation: params.view.explanation,
        })
      : buildExecApprovalPendingReplyPayload({
          approvalId: params.request.id,
          approvalSlug: params.request.id.slice(0, 8),
          approvalCommandId: params.request.id,
          warningText: execView?.warningText ?? undefined,
          explanation: execView?.explanation,
          command: execView?.commandText ?? "",
          cwd: execView?.cwd ?? undefined,
          host: execView?.host === "node" ? "node" : "gateway",
          nodeId: execView?.nodeId ?? undefined,
          scope: execView?.scope ?? undefined,
          allowedDecisions: params.view.actions.map((action) => action.decision),
          expiresAtMs: params.request.expiresAtMs,
          nowMs: params.nowMs,
        } satisfies ExecApprovalPendingReplyParams);
  return {
    text: payload.text ?? "",
    buttons: resolveTelegramInlineButtons({
      presentation: buildApprovalPresentationFromActionDescriptors(params.view.actions),
    }),
  };
}

export const telegramApprovalNativeRuntime = createChannelApprovalNativeRuntimeAdapterAsync<
  TelegramPendingDelivery,
  TelegramApprovalTarget,
  TelegramApprovalTarget & { messageId: string },
  never,
  { text: string }
>({
  eventKinds: ["exec", "plugin", "system-agent"],
  availability: {
    isConfigured: (params) => {
      const resolved = resolveHandlerContext(params);
      return resolved
        ? isTelegramExecApprovalHandlerConfigured({
            cfg: params.cfg,
            accountId: resolved.accountId,
          })
        : false;
    },
    shouldHandle: (params) => {
      const resolved = resolveHandlerContext(params);
      return resolved
        ? shouldHandleTelegramExecApprovalRequest({
            cfg: params.cfg,
            accountId: resolved.accountId,
            request: params.request,
          })
        : false;
    },
  },
  presentation: {
    buildPendingPayload,
    buildResolvedResult: ({ view }) => ({
      kind: "update",
      payload: { text: buildTelegramNativeResolvedApprovalText(view) },
    }),
    buildExpiredResult: ({ view }) => ({
      kind: "update",
      payload: { text: buildTelegramNativeExpiredApprovalText(view) },
    }),
  },
  transport: {
    prepareTarget: ({ plannedTarget }) => {
      const parsedTarget = parseTelegramTarget(plannedTarget.target.to);
      return {
        dedupeKey: buildChannelApprovalNativeTargetKey(plannedTarget.target),
        target: {
          chatId: parsedTarget.chatId,
          messageThreadId:
            typeof plannedTarget.target.threadId === "number"
              ? plannedTarget.target.threadId
              : parsedTarget.messageThreadId,
          directMessagesTopicId: parsedTarget.directMessagesTopicId,
        },
      };
    },
    deliverPending: async ({
      cfg,
      accountId,
      context,
      preparedTarget,
      pendingPayload,
      request,
    }) => {
      const resolved = resolveHandlerContext({ cfg, accountId, context });
      if (!resolved) {
        return null;
      }
      await sendTypingTelegram(preparedTarget.chatId, {
        ...resolved.options(),
        ...(preparedTarget.messageThreadId != null
          ? { messageThreadId: preparedTarget.messageThreadId }
          : {}),
      }).catch(() => {});
      // Core delivery records the prompt in the receiving chat's history; a prompt in the
      // requesting chat stays with that chat's own turn.
      const sent = await sendDurableMessageBatch({
        cfg,
        channel: "telegram",
        to: approvalTargetKey(preparedTarget),
        accountId: resolved.accountId,
        payloads: [
          {
            text: pendingPayload.text,
            channelData: { telegram: { buttons: pendingPayload.buttons } },
          },
        ],
        // A replayed prompt after a restart would carry dead approval buttons.
        skipQueue: true,
        session: buildOutboundSessionContext({
          cfg,
          sessionKey: request.request.sessionKey,
          agentId: request.request.agentId,
        }),
      });
      if (sent.status === "failed" || sent.status === "partial_failed") {
        throw sent.error;
      }
      const result = sent.results.at(-1);
      if (!result?.messageId) {
        return null;
      }
      return {
        ...preparedTarget,
        chatId: result.target?.kind === "chat" ? result.target.id : preparedTarget.chatId,
        messageId: result.messageId,
      };
    },
    updateEntry: async ({
      cfg,
      accountId,
      context,
      entry,
      payload,
      request,
      approvalKind,
      remainingEntries,
    }) => {
      const resolved = resolveHandlerContext({ cfg, accountId, context });
      if (!resolved) {
        return;
      }
      let editError: unknown;
      try {
        await editMessageTelegram(entry.chatId, entry.messageId, escapeTelegramHtml(payload.text), {
          ...resolved.options(),
          textMode: "html",
          buttons: [],
        });
      } catch (error) {
        editError = error;
      }
      if (
        approvalKind === "system-agent" &&
        request.request.turnSourceChannel?.trim().toLowerCase() === "telegram"
      ) {
        const originTarget = request.request.turnSourceTo?.trim();
        const parsedOrigin = originTarget ? parseTelegramTarget(originTarget) : undefined;
        const originChatId = parsedOrigin
          ? normalizeTelegramChatId(parsedOrigin.chatId)
          : undefined;
        const originThreadId =
          parseTelegramThreadId(request.request.turnSourceThreadId) ??
          parsedOrigin?.messageThreadId;
        const sourceAccountId = request.request.turnSourceAccountId?.trim();
        const isSourceAccount = !sourceAccountId || sourceAccountId === resolved.accountId;
        if (originChatId && isSourceAccount) {
          const origin = {
            chatId: originChatId,
            messageThreadId: originThreadId,
            directMessagesTopicId: parsedOrigin?.directMessagesTopicId,
          };
          // Wait for a later origin card before deciding whether a fallback is needed.
          const originKey = approvalTargetKey(origin);
          const needsFallback = approvalTargetKey(entry) !== originKey || editError !== undefined;
          const awaitingOrigin =
            needsFallback &&
            remainingEntries?.some((pending) => approvalTargetKey(pending) === originKey);
          if (!awaitingOrigin) {
            if (needsFallback && !terminalizedSystemAgentApprovals.has(request.id)) {
              await sendMessageTelegram(originChatId, escapeTelegramHtml(payload.text), {
                ...resolved.options(),
                textMode: "html",
                ...(originThreadId != null ? { messageThreadId: originThreadId } : {}),
                ...(origin.directMessagesTopicId != null
                  ? { directMessagesTopicId: origin.directMessagesTopicId }
                  : {}),
              });
            }
            terminalizedSystemAgentApprovals.add(request.id);
          }
        }
      }
      if (editError !== undefined) {
        throw editError instanceof Error ? editError : new Error(formatErrorMessage(editError));
      }
    },
  },
  interactions: {
    clearPendingActions: async ({ cfg, accountId, context, entry }) => {
      const resolved = resolveHandlerContext({ cfg, accountId, context });
      if (!resolved) {
        return;
      }
      await editMessageReplyMarkupTelegram(entry.chatId, entry.messageId, [], resolved.options());
    },
  },
  observe: {
    onDeliveryError: ({ error, request }) => {
      log.error(`telegram approvals: failed to send request ${request.id}: ${String(error)}`);
    },
    onFinalized: ({ request, approvalKind }) => {
      if (approvalKind === "system-agent") {
        terminalizedSystemAgentApprovals.delete(request.id);
      }
    },
  },
});
