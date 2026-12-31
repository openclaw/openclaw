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
import { isLoopbackHost } from "openclaw/plugin-sdk/request-url";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  telegramLoginControls,
  telegramLoginKey,
  buildTelegramApprovalCallbackData,
} from "./approval-callback-data.js";
import {
  buildTelegramNativeExpiredApprovalText,
  buildTelegramNativeResolvedApprovalText,
} from "./approval-terminal.js";
import { buildTelegramRoutingTarget } from "./bot/helpers.js";
import { normalizeTelegramButtonStyle, resolveTelegramInlineButtons } from "./button-types.js";
import { normalizeControlUiBasePath } from "./control-ui-base-path.js";
import { formatTelegramLoginNotice, telegramLoginFallback } from "./exec-approval-forwarding.js";
import {
  isTelegramExecApprovalHandlerConfigured,
  shouldHandleTelegramExecApprovalRequest,
} from "./exec-approvals.js";
import { escapeTelegramHtml } from "./format.js";
import { markdownCodeFence } from "./markdown-fence.js";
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
const terminalizedSystemAgentApprovals = new Set<string>();

type ApprovalRequest = ExecApprovalRequest | PluginApprovalRequest | SystemAgentApprovalRequest;
type TelegramApprovalTarget = {
  chatId: string;
  messageThreadId?: number;
  directMessagesTopicId?: number;
};
type TelegramPendingDelivery = {
  loginNonce?: string;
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
  accountId?: string | null;
  request: ApprovalRequest;
  approvalKind: ChannelApprovalKind;
  nowMs: number;
  view: PendingApprovalView;
}): TelegramPendingDelivery {
  const decisionButtons = (view: PendingApprovalView, loginNonce?: string) =>
    view.actions.flatMap((action) => {
      const approvalAction = action.action;
      if (!approvalAction || approvalAction.type !== "approval") {
        return [];
      }
      const callbackData = buildTelegramApprovalCallbackData(approvalAction, loginNonce);
      const style = normalizeTelegramButtonStyle(action.style);
      return callbackData
        ? [{ text: action.label, callback_data: callbackData, ...(style ? { style } : {}) }]
        : [];
    });
  if (params.approvalKind === "system-agent") {
    const view = params.view;
    if (view.approvalKind !== "system-agent") {
      throw new Error("system-agent approval request and view kinds do not match");
    }
    const origin = resolveGatewayPublicOrigin(params.cfg);
    const reviewUrl =
      origin &&
      !isLoopbackHost(new URL(origin).hostname) &&
      params.cfg.gateway?.controlUi?.enabled !== false
        ? `${origin}${normalizeControlUiBasePath(
            params.cfg.gateway?.controlUi?.basePath?.trim() ?? "",
            "one",
          )}/approve/${encodeURIComponent(params.request.id)}`
        : undefined;
    // The change is sent as Markdown. Fence it, as exec commands are, so links, images or
    // emphasis in a config value cannot hide part of it.
    const fence = markdownCodeFence(view.operationSummary);
    const lines = [
      "🔒 OpenClaw change requires approval",
      "Change:",
      fence,
      view.operationSummary,
      fence,
      `Agent: ${view.agentId ?? "unknown"}`,
      `Expires in: ${formatExecApprovalExpiresIn(params.request.expiresAtMs, params.nowMs)}`,
    ];
    const choices = decisionButtons(view);
    const buttons = choices.length > 0 ? [choices] : [];
    return {
      text: lines.join("\n"),
      buttons: reviewUrl ? [[{ text: "Review in OpenClaw", url: reviewUrl }], ...buttons] : buttons,
    };
  }
  const execView = params.view.approvalKind === "exec" ? params.view : undefined;
  const request = execView ? (params.request as ExecApprovalRequest).request : undefined;
  const loginOperation = request?.loginOperation ?? request?.systemRunPlan?.loginOperation;
  const payload =
    params.approvalKind === "plugin"
      ? buildPluginApprovalPendingReplyPayload({
          request: params.request as PluginApprovalRequest,
          nowMs: params.nowMs,
        })
      : buildExecApprovalPendingReplyPayload({
          approvalId: params.request.id,
          approvalSlug: params.request.id.slice(0, 8),
          approvalCommandId: params.request.id,
          loginOperation,
          agentId: execView?.agentId ?? request?.agentId,
          warningText: execView?.warningText ?? undefined,
          command: execView?.commandText ?? "",
          cwd: execView?.cwd ?? undefined,
          host: execView?.host,
          nodeId: execView?.nodeId ?? undefined,
          scope: execView?.scope ?? undefined,
          allowedDecisions: params.view.actions.map((action) => action.decision),
          expiresAtMs: params.request.expiresAtMs,
          nowMs: params.nowMs,
        } satisfies ExecApprovalPendingReplyParams);
  if (execView && loginOperation) {
    const text = formatTelegramLoginNotice(payload.text ?? "", params.cfg, params.accountId);
    if (
      !text ||
      !execView.actions.some(
        ({ action }) => action?.type === "approval" && action.reviewedOperation,
      )
    ) {
      return {
        text:
          !text || execView.actions.some((a) => a.decision !== "deny")
            ? telegramLoginFallback(params.request.id)
            : text,
        buttons: [
          decisionButtons({
            ...execView,
            actions: execView.actions.filter((a) => a.decision === "deny"),
          }),
        ],
      };
    }
    const loginNonce = telegramLoginControls.createToken();
    return { text, loginNonce, buttons: [decisionButtons(execView, loginNonce)] };
  }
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
  string[],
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
    bindPending: ({ entry, accountId, request, view, pendingPayload }) => {
      const nonce = pendingPayload.loginNonce;
      if (
        !nonce ||
        !accountId ||
        !entry.chatId ||
        !entry.messageId ||
        view.approvalKind !== "exec" ||
        request.id !== view.approvalId
      ) {
        return null;
      }
      const tokens: string[] = [];
      for (const { action } of view.actions) {
        if (
          action?.type !== "approval" ||
          !action.reviewedOperation ||
          action.decision === "deny"
        ) {
          continue;
        }
        const token = telegramLoginKey(
          nonce,
          accountId,
          entry.chatId,
          entry.messageId,
          action.decision,
        );
        if (
          telegramLoginControls.register({
            token,
            approvalId: view.approvalId,
            expiresAtMs: view.expiresAtMs,
          })
        ) {
          tokens.push(token);
        }
      }
      return tokens;
    },
    unbindPending: ({ binding }) => telegramLoginControls.unregister(binding),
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
