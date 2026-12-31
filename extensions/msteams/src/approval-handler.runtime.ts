import { DEFAULT_ACCOUNT_ID } from "openclaw/plugin-sdk/account-id";
import {
  createChannelApprovalNativeRuntimeAdapterAsync,
  resolvePreparedApprovalAccountId,
} from "openclaw/plugin-sdk/approval-handler-runtime";
import { buildChannelApprovalNativeTargetKey } from "openclaw/plugin-sdk/approval-native-runtime";
import { resolveExecApprovalReviewUrl } from "openclaw/plugin-sdk/approval-reply-runtime";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { msTeamsApprovalControls } from "./approval-card-actions.js";
import {
  buildMSTeamsExpiredApprovalCard,
  buildMSTeamsPendingApprovalCard,
  buildMSTeamsResolvedApprovalCard,
  type MSTeamsApprovalActionToken,
} from "./approval-card.js";
import {
  isMSTeamsNativeApprovalClientEnabled,
  shouldHandleMSTeamsNativeApprovalRequest,
} from "./approval-native.js";
import { extractMSTeamsConversationMessageId } from "./inbound.js";
import { normalizeMSTeamsMessagingTarget } from "./resolve-allowlist.js";
import { editAdaptiveCardMSTeams, sendAdaptiveCardMSTeams, sendMessageMSTeams } from "./send.js";
import { inferMSTeamsTargetChatType } from "./session-route.js";

const log = createSubsystemLogger("msteams/approvals");

type MSTeamsPendingDelivery = ReturnType<typeof buildMSTeamsPendingApprovalCard>;

type MSTeamsPendingEntry = {
  accountId: string;
  conversationId: string;
  activityId: string;
  actionTokens: readonly MSTeamsApprovalActionToken[];
};

export const msTeamsApprovalNativeRuntime = createChannelApprovalNativeRuntimeAdapterAsync<
  MSTeamsPendingDelivery,
  { to: string },
  MSTeamsPendingEntry,
  readonly string[],
  Record<string, unknown>
>({
  eventKinds: ["exec", "plugin", "system-agent"],
  availability: {
    isConfigured: ({ cfg, accountId }) => isMSTeamsNativeApprovalClientEnabled({ cfg, accountId }),
    shouldHandle: ({ cfg, accountId, approvalKind, request }) =>
      shouldHandleMSTeamsNativeApprovalRequest({ cfg, accountId, approvalKind, request }),
  },
  presentation: {
    buildPendingPayload: ({ view, nowMs }) => buildMSTeamsPendingApprovalCard({ view, nowMs }),
    buildResolvedResult: ({ view }) => ({
      kind: "update",
      payload: buildMSTeamsResolvedApprovalCard(view),
    }),
    buildExpiredResult: ({ view }) => ({
      kind: "update",
      payload: buildMSTeamsExpiredApprovalCard(view),
    }),
  },
  transport: {
    prepareTarget: ({ plannedTarget }) => {
      const normalizedTarget = normalizeMSTeamsMessagingTarget(plannedTarget.target.to);
      if (!normalizedTarget) {
        throw new Error("Microsoft Teams approval delivery target is missing");
      }
      const threadId = plannedTarget.target.threadId;
      const to =
        threadId != null &&
        inferMSTeamsTargetChatType(normalizedTarget) === "channel" &&
        !extractMSTeamsConversationMessageId(normalizedTarget)
          ? `${normalizedTarget};messageid=${threadId}`
          : normalizedTarget;
      return {
        dedupeKey: buildChannelApprovalNativeTargetKey({
          ...plannedTarget.target,
          to: normalizedTarget,
        }),
        target: { to },
      };
    },
    deliverPending: async ({ cfg, accountId, preparedTarget, pendingPayload }) => {
      const deliveryAccountId = resolvePreparedApprovalAccountId({
        contextAccountId: accountId,
        fallbackAccountId: DEFAULT_ACCOUNT_ID,
      });
      const sent = await sendAdaptiveCardMSTeams({
        cfg,
        accountId: deliveryAccountId,
        to: preparedTarget.to,
        card: pendingPayload.card,
      });
      if (!sent.messageId || sent.messageId === "unknown" || !sent.conversationId) {
        return null;
      }
      return {
        accountId: deliveryAccountId,
        conversationId: sent.conversationId,
        activityId: sent.messageId,
        actionTokens: pendingPayload.actionTokens,
      };
    },
    updateEntry: async ({ cfg, entry, payload }) => {
      await editAdaptiveCardMSTeams({
        cfg,
        accountId: entry.accountId,
        to: `conversation:${entry.conversationId}`,
        activityId: entry.activityId,
        card: payload,
      });
    },
  },
  interactions: {
    bindPending: ({ entry, request, approvalKind, view, pendingPayload }) => {
      const tokens: string[] = [];
      for (const actionToken of entry.actionTokens) {
        if (
          msTeamsApprovalControls.register({
            token: actionToken.token,
            accountId: entry.accountId,
            approvalId: request.id,
            approvalKind,
            decision: actionToken.decision,
            ...(actionToken.reviewedOperation
              ? { reviewedOperation: actionToken.reviewedOperation }
              : {}),
            allowedDecisions: pendingPayload.allowedDecisions,
            conversationId: entry.conversationId,
            activityId: entry.activityId,
            expiresAtMs: view.expiresAtMs,
          })
        ) {
          tokens.push(actionToken.token);
        }
      }
      return tokens.length > 0 ? tokens : null;
    },
    unbindPending: ({ binding }) => msTeamsApprovalControls.unregister(binding),
    cancelDelivered: ({ entry }) =>
      msTeamsApprovalControls.unregister(entry.actionTokens.map(({ token }) => token)),
  },
  observe: {
    onDeliveryError: ({
      cfg,
      accountId,
      error,
      plannedTarget,
      request,
      approvalKind,
      pendingPayload,
    }) => {
      log.error(`msteams approvals: failed to deliver request ${request.id}: ${String(error)}`);
      const details = request.request;
      const login =
        approvalKind === "exec" &&
        (("loginOperation" in details && details.loginOperation) ||
          ("systemRunPlan" in details && details.systemRunPlan?.loginOperation));
      const reviewUrl = login ? resolveExecApprovalReviewUrl(cfg, request.id) : undefined;
      const recovery = login
        ? `Reply "/approve ${request.id} deny" to deny it. Review the full request in OpenClaw to approve.${reviewUrl ? ` ${reviewUrl}` : ""}`
        : `Reply "/approve ${request.id} <${pendingPayload.allowedDecisions.join("|")}>" to resolve it.`;
      void sendMessageMSTeams({
        cfg,
        accountId: resolvePreparedApprovalAccountId({
          contextAccountId: accountId,
          fallbackAccountId: DEFAULT_ACCOUNT_ID,
        }),
        to: plannedTarget.target.to,
        text: `⚠️ Could not deliver the ${approvalKind} approval card for ${request.id}. ${recovery}`,
      }).catch((fallbackError: unknown) => {
        log.error(
          `msteams approvals: fallback prompt for ${request.id} also failed: ${String(fallbackError)}`,
        );
      });
    },
  },
});
