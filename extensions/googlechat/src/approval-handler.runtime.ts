import {
  createChannelApprovalNativeRuntimeAdapterAsync,
  type ChannelApprovalCapabilityHandlerContext,
  type ExpiredApprovalView,
  type PendingApprovalView,
  type ResolvedApprovalView,
} from "openclaw/plugin-sdk/approval-handler-runtime";
import { buildChannelApprovalNativeTargetKey } from "openclaw/plugin-sdk/approval-native-runtime";
import { loginApprovalDisplay } from "openclaw/plugin-sdk/approval-reaction-runtime";
import { resolveExecApprovalReviewUrl } from "openclaw/plugin-sdk/approval-reply-runtime";
import {
  formatChannelApprovalResolvedLabel,
  type ExecApprovalDecision,
} from "openclaw/plugin-sdk/approval-runtime";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveGoogleChatAccount, type ResolvedGoogleChatAccount } from "./accounts.js";
import { sendGoogleChatMessage, updateGoogleChatMessage } from "./api.js";
import {
  buildGoogleChatApprovalActionParameters,
  googleChatApprovalControls,
  GOOGLECHAT_APPROVAL_ACTION,
  registerGoogleChatApprovalCardBinding,
  registerGoogleChatManualApprovalFollowupSuppression,
  unregisterGoogleChatManualApprovalFollowupSuppression,
} from "./approval-card-actions.js";
import {
  buildGoogleChatApprovalCodeWidget as buildCodeWidget,
  buildGoogleChatApprovalTextWidget as buildTextWidget,
  escapeGoogleChatApprovalCardText as escapeGoogleChatText,
  GOOGLECHAT_APPROVAL_COMMAND_LIMIT,
} from "./approval-card-text.js";
import {
  isGoogleChatNativeApprovalClientEnabled,
  shouldHandleGoogleChatNativeApprovalRequest,
} from "./approval-native.js";
import { resolveGoogleChatOutboundSpace } from "./targets.js";
import type { GoogleChatCardV2 } from "./types.js";

const log = createSubsystemLogger("googlechat/approvals");
const GOOGLECHAT_APPROVAL_CARD_ID = "openclaw-approval";

type GoogleChatApprovalHandlerContext = {
  account?: ResolvedGoogleChatAccount;
};

type GoogleChatApprovalActionToken = {
  token: string;
  decision: ExecApprovalDecision;
  reviewedOperation?: "dynamic-login";
};

type PreparedGoogleChatTarget = {
  to: string;
  threadName?: string;
};

type GoogleChatPendingEntry = {
  accountId: string;
  spaceName: string;
  messageName: string;
  threadName?: string;
  actionTokens: GoogleChatApprovalActionToken[];
};

function resolveHandlerAccount(
  params: ChannelApprovalCapabilityHandlerContext,
): ResolvedGoogleChatAccount | null {
  const context = params.context as GoogleChatApprovalHandlerContext | undefined;
  const account =
    context?.account ??
    resolveGoogleChatAccount({
      cfg: params.cfg,
      accountId: params.accountId,
    });
  if (
    !account.enabled ||
    account.credentialSource === "none" ||
    account.tokenStatus === "configured_unavailable"
  ) {
    return null;
  }
  return account;
}

function buildPendingSections(
  view: PendingApprovalView,
  warning?: ReturnType<typeof buildTextWidget>,
) {
  if (view.approvalKind === "exec") {
    return [
      ...(warning ? [{ header: "Review", widgets: [warning] }] : []),
      { header: "Command", widgets: [buildCodeWidget(view.commandText)] },
      ...(view.commandPreview && view.commandPreview !== view.commandText
        ? [{ header: "Preview", widgets: [buildCodeWidget(view.commandPreview)] }]
        : []),
    ];
  }
  if (view.approvalKind === "plugin") {
    return [
      {
        header: "Request",
        widgets: [
          buildTextWidget(
            `<b>${escapeGoogleChatText(view.title)}</b>${
              view.description ? `<br>${escapeGoogleChatText(view.description)}` : ""
            }`,
            "html",
          ),
        ],
      },
    ];
  }
  return [{ header: "Change", widgets: [buildTextWidget(view.operationSummary)] }];
}

function buildMetadata(view: PendingApprovalView | ResolvedApprovalView | ExpiredApprovalView) {
  const text = [{ label: "Approval ID", value: view.approvalId }, ...view.metadata]
    .map(
      (item) => `<b>${escapeGoogleChatText(item.label)}:</b> ${escapeGoogleChatText(item.value)}`,
    )
    .join("<br>");
  const widget = buildTextWidget(text, "html");
  return {
    section: { header: "Details", widgets: [widget] },
    shortened: widget.textParagraph.text !== text,
  };
}

function buildPendingPayload(params: {
  actionFunction: string;
  nowMs: number;
  view: PendingApprovalView;
  cfg: ChannelApprovalCapabilityHandlerContext["cfg"];
}) {
  const { actionFunction, nowMs, view, cfg } = params;
  const actionTokens: GoogleChatApprovalActionToken[] = [];
  let metadata = buildMetadata(view);
  const reviewed = view.actions.some(
    ({ action }) => action?.type === "approval" && action.reviewedOperation,
  );
  const warningHtml =
    view.approvalKind === "exec" && view.warningText
      ? escapeGoogleChatText(view.warningText)
          .replace("\n\nAlways allow ", reviewed ? "\n\n<b>Always allow</b> " : "$&")
          .replaceAll("\n", "<br>")
      : undefined;
  let warning = warningHtml ? buildTextWidget(warningHtml, "html") : undefined;
  const shortened =
    view.approvalKind === "exec" &&
    (metadata.shortened ||
      warning?.textParagraph.text !== warningHtml ||
      view.commandText.length > GOOGLECHAT_APPROVAL_COMMAND_LIMIT ||
      (view.commandPreview?.length ?? 0) > GOOGLECHAT_APPROVAL_COMMAND_LIMIT);
  const display = loginApprovalDisplay(view, shortened);
  if (display && !display.offersAlways) {
    warning = buildTextWidget(
      escapeGoogleChatText(display.warningText).replaceAll("\n", "<br>"),
      "html",
    );
    metadata = buildMetadata({ ...view, metadata: display.metadata });
  }
  const reviewUrl = shortened ? resolveExecApprovalReviewUrl(cfg, view.approvalId) : undefined;
  const actions = view.actions.filter(
    ({ action }) => !shortened || action?.type !== "approval" || !action.reviewedOperation,
  );
  const buttons = actions.map((action) => {
    const token = googleChatApprovalControls.createToken();
    actionTokens.push({
      token,
      decision: action.decision,
      ...(action.action?.type === "approval" && action.action.reviewedOperation
        ? { reviewedOperation: action.action.reviewedOperation }
        : {}),
    });
    return {
      text: action.label,
      onClick: {
        action: {
          function: actionFunction,
          parameters: buildGoogleChatApprovalActionParameters(token),
          loadIndicator: "SPINNER" as const,
        },
      },
    };
  });
  const title =
    view.approvalKind === "plugin"
      ? "Plugin Approval Required"
      : view.approvalKind === "system-agent"
        ? "OpenClaw Change Requires Approval"
        : "Exec Approval Required";
  const subtitle = `Expires in ${Math.max(0, Math.ceil((view.expiresAtMs - nowMs) / 1000))}s`;
  const card: GoogleChatCardV2 = {
    cardId: GOOGLECHAT_APPROVAL_CARD_ID,
    card: {
      header: { title, subtitle },
      sections: [
        ...buildPendingSections(view, warning),
        ...(actions.length < view.actions.length && !reviewUrl
          ? [{ widgets: [buildTextWidget("Review the full request in OpenClaw to approve.")] }]
          : []),
        metadata.section,
        ...(reviewUrl
          ? [
              {
                widgets: [
                  {
                    textParagraph: {
                      text: `<a href="${escapeGoogleChatText(reviewUrl).replace(/"/g, "&quot;")}">Review in OpenClaw</a>`,
                    },
                  },
                ],
              },
            ]
          : []),
        { widgets: [{ buttonList: { buttons } }] },
      ],
    },
  };
  return {
    approvalId: view.approvalId,
    approvalKind: view.approvalKind,
    expiresAtMs: view.expiresAtMs,
    cardsV2: [card],
    actionTokens,
    allowedDecisions: actions.map((action) => action.decision),
  };
}

function resolveApprovalActionFunction(params: ChannelApprovalCapabilityHandlerContext): string {
  const account = resolveHandlerAccount(params);
  const audience = normalizeOptionalString(account?.config.audience);
  const appPrincipal = normalizeOptionalString(account?.config.appPrincipal);
  return account?.config.audienceType === "app-url" && audience && appPrincipal
    ? audience
    : GOOGLECHAT_APPROVAL_ACTION;
}

function buildFinalPayload(
  view: ResolvedApprovalView | ExpiredApprovalView,
  outcome: string,
  subtitle: string,
) {
  const kindLabel =
    view.approvalKind === "plugin"
      ? "Plugin"
      : view.approvalKind === "system-agent"
        ? "OpenClaw Change"
        : "Exec";
  return {
    cardsV2: [
      {
        cardId: GOOGLECHAT_APPROVAL_CARD_ID,
        card: {
          header: { title: `${kindLabel} Approval${outcome}`, subtitle },
          sections: [buildMetadata(view).section],
        },
      },
    ],
  };
}

export const googleChatApprovalNativeRuntime = createChannelApprovalNativeRuntimeAdapterAsync<
  ReturnType<typeof buildPendingPayload>,
  PreparedGoogleChatTarget,
  GoogleChatPendingEntry,
  readonly string[],
  ReturnType<typeof buildFinalPayload>
>({
  eventKinds: ["exec", "plugin", "system-agent"],
  availability: {
    isConfigured: isGoogleChatNativeApprovalClientEnabled,
    shouldHandle: shouldHandleGoogleChatNativeApprovalRequest,
  },
  presentation: {
    buildPendingPayload: ({ cfg, accountId, context, nowMs, view }) =>
      buildPendingPayload({
        actionFunction: resolveApprovalActionFunction({ cfg, accountId, context }),
        nowMs,
        view,
        cfg,
      }),
    buildResolvedResult: ({ view }) => {
      const resolvedBy = normalizeOptionalString(view.resolvedBy);
      return {
        kind: "update",
        payload: buildFinalPayload(
          view,
          `: ${formatChannelApprovalResolvedLabel(view)}`,
          resolvedBy ? `Resolved by ${resolvedBy}` : "Resolved",
        ),
      };
    },
    buildExpiredResult: ({ view }) => ({
      kind: "update",
      payload: buildFinalPayload(
        view,
        " Expired",
        "This approval request expired before it was resolved.",
      ),
    }),
  },
  transport: {
    prepareTarget: ({ plannedTarget }) => ({
      dedupeKey: buildChannelApprovalNativeTargetKey(plannedTarget.target),
      target: {
        to: plannedTarget.target.to,
        threadName:
          plannedTarget.target.threadId != null ? String(plannedTarget.target.threadId) : undefined,
      },
    }),
    deliverPending: async ({ cfg, accountId, context, preparedTarget, pendingPayload }) => {
      const account = resolveHandlerAccount({ cfg, accountId, context });
      if (!account) {
        return null;
      }
      const spaceName = await resolveGoogleChatOutboundSpace({
        account,
        target: preparedTarget.to,
      });
      registerGoogleChatManualApprovalFollowupSuppression({
        approvalId: pendingPayload.approvalId,
        approvalKind: pendingPayload.approvalKind,
        allowedDecisions: pendingPayload.allowedDecisions,
        expiresAtMs: pendingPayload.expiresAtMs,
      });
      let sent: Awaited<ReturnType<typeof sendGoogleChatMessage>>;
      try {
        sent = await sendGoogleChatMessage({
          account,
          space: spaceName,
          cardsV2: pendingPayload.cardsV2,
          thread: preparedTarget.threadName,
        });
      } catch (error) {
        unregisterGoogleChatManualApprovalFollowupSuppression(pendingPayload.approvalId);
        throw error;
      }
      if (!sent?.messageName) {
        unregisterGoogleChatManualApprovalFollowupSuppression(pendingPayload.approvalId);
        return null;
      }
      return {
        accountId: account.accountId,
        spaceName,
        messageName: sent.messageName,
        ...(preparedTarget.threadName ? { threadName: preparedTarget.threadName } : {}),
        actionTokens: pendingPayload.actionTokens,
      };
    },
    updateEntry: async ({ cfg, accountId, context, entry, payload }) => {
      const account = resolveHandlerAccount({ cfg, accountId, context });
      if (!account) {
        return;
      }
      await updateGoogleChatMessage({
        account,
        messageName: entry.messageName,
        cardsV2: payload.cardsV2,
      });
    },
  },
  interactions: {
    bindPending: ({ entry, request, approvalKind, view, pendingPayload }) => {
      const tokens: string[] = [];
      for (const actionToken of entry.actionTokens) {
        const ok = registerGoogleChatApprovalCardBinding({
          token: actionToken.token,
          accountId: entry.accountId,
          approvalId: request.id,
          approvalKind,
          decision: actionToken.decision,
          ...(actionToken.reviewedOperation
            ? { reviewedOperation: actionToken.reviewedOperation }
            : {}),
          allowedDecisions: pendingPayload.allowedDecisions,
          spaceName: entry.spaceName,
          messageName: entry.messageName,
          threadName: entry.threadName ?? null,
          expiresAtMs: view.expiresAtMs,
        });
        if (ok) {
          tokens.push(actionToken.token);
        }
      }
      return tokens.length > 0 ? tokens : null;
    },
    unbindPending: ({ binding }) => {
      googleChatApprovalControls.unregister(binding);
    },
    cancelDelivered: ({ entry }) => {
      googleChatApprovalControls.unregister(
        entry.actionTokens.map((actionToken) => actionToken.token),
      );
    },
  },
  observe: {
    onDeliveryError: ({ error, request }) => {
      log.error(`googlechat approvals: failed to send request ${request.id}: ${String(error)}`);
    },
  },
});
