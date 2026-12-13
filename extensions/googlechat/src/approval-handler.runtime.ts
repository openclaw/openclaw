import {
  createChannelApprovalNativeRuntimeAdapterAsync,
  type ChannelApprovalCapabilityHandlerContext,
  type ExpiredApprovalView,
  type PendingApprovalView,
  type ResolvedApprovalView,
} from "openclaw/plugin-sdk/approval-handler-runtime";
import { buildChannelApprovalNativeTargetKey } from "openclaw/plugin-sdk/approval-native-runtime";
import {
  formatChannelApprovalResolvedLabel,
  type ExecApprovalDecision,
} from "openclaw/plugin-sdk/approval-runtime";
import { retryAsync } from "openclaw/plugin-sdk/retry-runtime";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { chunkTextForOutbound } from "openclaw/plugin-sdk/text-chunking";
import { resolveGoogleChatAccount, type ResolvedGoogleChatAccount } from "./accounts.js";
import {
  getGoogleChatSpace,
  GoogleChatApiError,
  isUsableGoogleChatThreadName,
  sendGoogleChatMessage,
  updateGoogleChatMessage,
} from "./api.js";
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
} from "./approval-card-text.js";
import {
  isGoogleChatNativeApprovalClientEnabled,
  shouldHandleGoogleChatNativeApprovalRequest,
} from "./approval-native.js";
import { resolveGoogleChatOutboundSpace } from "./targets.js";
import type { GoogleChatCardV2, GoogleChatSpace } from "./types.js";

const log = createSubsystemLogger("googlechat/approvals");
const GOOGLECHAT_APPROVAL_CARD_ID = "openclaw-approval";
// Chat limits cardsV2 to 32 KB, including escaped text and card structure.
const MAX_APPROVAL_CARD_BYTES = 30_000;

type GoogleChatApprovalHandlerContext = {
  account?: ResolvedGoogleChatAccount;
};

type GoogleChatApprovalActionToken = {
  token: string;
  decision: ExecApprovalDecision;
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
  detailMessageNames?: string[];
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

function buildPendingSections(view: PendingApprovalView) {
  if (view.approvalKind === "exec") {
    return [
      {
        header: "Command",
        widgets: [buildCodeWidget(view.commandText)],
      },
      ...(view.commandPreview && view.commandPreview !== view.commandText
        ? [
            {
              header: "Preview",
              widgets: [buildCodeWidget(view.commandPreview)],
            },
          ]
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

function buildMetadataSection(
  view: PendingApprovalView | ResolvedApprovalView | ExpiredApprovalView,
) {
  return {
    header: "Details",
    widgets: [
      buildTextWidget(
        [{ label: "Approval ID", value: view.approvalId }, ...view.metadata]
          .map(
            (item) =>
              `<b>${escapeGoogleChatText(item.label)}:</b> ${escapeGoogleChatText(item.value)}`,
          )
          .join("<br>"),
        "html",
      ),
    ],
  };
}

function buildPendingPayload(params: {
  actionFunction: string;
  nowMs: number;
  view: PendingApprovalView;
}) {
  const { actionFunction, nowMs, view } = params;
  const actionTokens: GoogleChatApprovalActionToken[] = [];
  const buttons = view.actions.map((action) => {
    const token = googleChatApprovalControls.createToken();
    actionTokens.push({ token, decision: action.decision });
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
        ...buildPendingSections(view),
        buildMetadataSection(view),
        { widgets: [{ buttonList: { buttons } }] },
      ],
    },
  };
  const detailCards: GoogleChatCardV2[][] = [];
  const fullReviewText = `Full review: open approve/${encodeURIComponent(view.approvalId)} in the authenticated Control UI.`;
  if (
    view.approvalKind === "exec" &&
    Buffer.byteLength(JSON.stringify([card])) > MAX_APPROVAL_CARD_BYTES
  ) {
    const parts = [
      { label: "Command", text: view.commandText },
      ...(view.commandPreview && view.commandPreview !== view.commandText
        ? [{ label: "Preview", text: view.commandPreview }]
        : []),
    ].flatMap(({ label, text }) =>
      chunkTextForOutbound(text, 1800, { preserveWhitespace: true }).map((part) => ({
        label,
        part,
      })),
    );
    for (const [index, { label, part }] of parts.entries()) {
      detailCards.push([
        {
          cardId: GOOGLECHAT_APPROVAL_CARD_ID,
          card: {
            header: {
              title: `Exec Approval Detail ${index + 1}/${parts.length}`,
              subtitle: view.approvalId,
            },
            sections: [
              { header: label, widgets: [buildCodeWidget(part)] },
              { widgets: [buildTextWidget(fullReviewText)] },
            ],
          },
        },
      ]);
    }
    card.card.sections = [
      {
        widgets: [
          buildTextWidget(
            `Review all ${parts.length} preceding detail messages for approval ${view.approvalId} before deciding. ${fullReviewText}`,
          ),
        ],
      },
      buildMetadataSection(view),
      { widgets: [{ buttonList: { buttons } }] },
    ];
  }
  for (const cards of [...detailCards, [card]]) {
    if (Buffer.byteLength(JSON.stringify(cards)) > MAX_APPROVAL_CARD_BYTES) {
      throw new Error("Google Chat approval card exceeds the provider size limit");
    }
  }
  return {
    approvalId: view.approvalId,
    approvalKind: view.approvalKind,
    expiresAtMs: view.expiresAtMs,
    cardsV2: [card],
    detailCards,
    actionTokens,
    allowedDecisions: view.actions.map((action) => action.decision),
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
          sections: [buildMetadataSection(view)],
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
      // Even a DM without sessions can have an explicit origin reply thread.
      // Reuse the send owner's validation before choosing flat overflow.
      const hasOriginThread =
        preparedTarget.threadName &&
        isUsableGoogleChatThreadName(preparedTarget.threadName, spaceName);
      const classifyOverflowSpace = (space: GoogleChatSpace | undefined, authoritative = false) => {
        if (space?.name !== spaceName) {
          return undefined;
        }
        if (space.sessionState === "THREAD") {
          return { flat: false, strictThread: true };
        }
        if (space.spaceType === "SPACE") {
          if (space.spaceThreadingState === "UNTHREADED_MESSAGES") {
            return { flat: true, strictThread: false };
          }
          return space.spaceThreadingState === "THREADED_MESSAGES" ||
            space.spaceThreadingState === "GROUPED_MESSAGES"
            ? { flat: false, strictThread: true }
            : undefined;
        }
        if (
          space.spaceType === "DIRECT_MESSAGE" ||
          (!space.spaceType && (space.type === "DM" || space.singleUserBotDm === true))
        ) {
          return space.sessionState === "NOT_SUPPORTED" ||
            (authoritative && space.spaceThreadingState === "UNTHREADED_MESSAGES")
            ? { flat: !hasOriginThread, strictThread: false }
            : undefined;
        }
        if (
          space.spaceType === "GROUP_CHAT" ||
          (authoritative && space.spaceThreadingState === "UNTHREADED_MESSAGES")
        ) {
          return { flat: true, strictThread: false };
        }
        return undefined;
      };
      // Native delivery can race the model's message tool follow-up; register before
      // the send awaits so the channel-local outbound filter can suppress duplicates.
      registerGoogleChatManualApprovalFollowupSuppression({
        approvalId: pendingPayload.approvalId,
        approvalKind: pendingPayload.approvalKind,
        allowedDecisions: pendingPayload.allowedDecisions,
        expiresAtMs: pendingPayload.expiresAtMs,
      });
      let sent: Awaited<ReturnType<typeof sendGoogleChatMessage>>;
      const detailMessageNames: string[] = [];
      let thread =
        pendingPayload.detailCards.length && !hasOriginThread
          ? undefined
          : preparedTarget.threadName;
      let flatOverflow = false;
      let strictContinuation = false;
      // Chat permits one write per second per space. Retry only explicit quota
      // rejections: a transport error could already have created the message.
      const retryOptions = {
        attempts: 4,
        minDelayMs: 1000,
        maxDelayMs: 8000,
        jitter: 0.2,
        shouldRetry: (error: unknown) =>
          error instanceof GoogleChatApiError && error.status === 429,
      };
      const sendCard = (cardsV2: GoogleChatCardV2[]) =>
        retryAsync(
          () =>
            sendGoogleChatMessage({
              account,
              space: spaceName,
              cardsV2,
              thread,
              // The first send preserves ordinary DM fallback. Once a detail
              // confirms the destination, named/session replies stay in it.
              ...(strictContinuation && detailMessageNames.length
                ? { messageReplyOption: "REPLY_MESSAGE_OR_FAIL" as const }
                : {}),
            }),
          retryOptions,
        );
      try {
        for (const cardsV2 of pendingPayload.detailCards) {
          const detail = await sendCard(cardsV2);
          if (!detail?.messageName) {
            unregisterGoogleChatManualApprovalFollowupSuppression(pendingPayload.approvalId);
            return null;
          }
          if (detailMessageNames.length === 0) {
            const classification =
              classifyOverflowSpace(detail.space) ??
              classifyOverflowSpace(
                await retryAsync(() => getGoogleChatSpace({ account, spaceName }), retryOptions),
                true,
              );
            if (!classification) {
              unregisterGoogleChatManualApprovalFollowupSuppression(pendingPayload.approvalId);
              return null;
            }
            flatOverflow = classification.flat;
            strictContinuation = !flatOverflow && classification.strictThread;
          }
          if (
            !flatOverflow &&
            (!detail.threadName ||
              !isUsableGoogleChatThreadName(detail.threadName, spaceName) ||
              (detailMessageNames.length > 0 && detail.threadName !== thread))
          ) {
            unregisterGoogleChatManualApprovalFollowupSuppression(pendingPayload.approvalId);
            return null;
          }
          detailMessageNames.push(detail.messageName);
          thread = flatOverflow ? undefined : detail.threadName;
        }
        if (detailMessageNames.length > 0 && !flatOverflow && !strictContinuation) {
          // Ordinary DM replies may fall back to another thread. The read-only
          // details already identify the full review; do not publish controls
          // whose destination cannot be guaranteed before they become visible.
          unregisterGoogleChatManualApprovalFollowupSuppression(pendingPayload.approvalId);
          return null;
        }
        sent = await sendCard(pendingPayload.cardsV2);
      } catch (error) {
        // Without a confirmed receipt, opaque controls cannot be bound. Keep
        // the supported manual approval route available after any failed send.
        unregisterGoogleChatManualApprovalFollowupSuppression(pendingPayload.approvalId);
        throw error;
      }
      if (
        !sent?.messageName ||
        (!flatOverflow && detailMessageNames.length > 0 && sent.threadName !== thread)
      ) {
        unregisterGoogleChatManualApprovalFollowupSuppression(pendingPayload.approvalId);
        return null;
      }
      return {
        accountId: account.accountId,
        spaceName,
        messageName: sent.messageName,
        ...(thread ? { threadName: thread } : {}),
        ...(detailMessageNames.length ? { detailMessageNames } : {}),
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
