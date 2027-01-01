import { DEFAULT_ACCOUNT_ID } from "openclaw/plugin-sdk/account-id";
import { resolveAgentConfig } from "openclaw/plugin-sdk/agent-scope-runtime";
import {
  buildChannelApprovalExpiredText,
  buildChannelApprovalResolvedText,
  createChannelApprovalNativeRuntimeAdapterAsync,
  resolvePreparedApprovalAccountId,
} from "openclaw/plugin-sdk/approval-handler-runtime";
import { buildChannelApprovalNativeTargetKey } from "openclaw/plugin-sdk/approval-native-runtime";
import {
  buildApprovalReactionPendingContent,
  type ApprovalReactionPendingContent,
} from "openclaw/plugin-sdk/approval-reaction-runtime";
import { truncateExecApprovalCommand } from "openclaw/plugin-sdk/approval-reply-runtime";
import { formatApprovalDecisionLabel } from "openclaw/plugin-sdk/approval-runtime";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { resolveDefaultWhatsAppAccountId, resolveWhatsAppAccount } from "./accounts.js";
import { getWhatsAppApprovalApprovers } from "./approval-auth.js";
import {
  buildWhatsAppApprovalCard,
  formatWhatsAppApprovalFallback,
  isWhatsAppExecShortcut,
  type WhatsAppApprovalCard,
} from "./approval-buttons.js";
import {
  registerWhatsAppApprovalReactionTarget,
  unregisterWhatsAppApprovalReactionTarget,
} from "./approval-reactions.js";
import { isWhatsAppGroupJid, normalizeWhatsAppMessagingTarget } from "./normalize-target.js";
import { getWhatsAppRuntime } from "./runtime.js";
import { sendMessageWhatsApp } from "./send.js";
import { isWhatsAppSocketOperationTimeoutError } from "./socket-timing.js";

const log = createSubsystemLogger("whatsapp/approvals");

type PreparedWhatsAppApprovalTarget = {
  to: string;
  accountId: string;
};
type PendingWhatsAppApprovalEntry = {
  accountId: string;
  to: string;
  remoteJid: string;
  messageId: string;
  buttonToken?: string;
  commandText?: string;
};
type WhatsAppFinalPayload = {
  text: string;
};

function formatExecReceipt(label: string, entry: PendingWhatsAppApprovalEntry): string {
  if (!entry.buttonToken || !entry.commandText) {
    return `${label}.`;
  }
  const command = truncateExecApprovalCommand(entry.commandText, 120);
  return command.includes("`")
    ? `${label}:\n\`\`\`\n${command}\n\`\`\``
    : `${label}: \`${command}\``;
}

export const whatsappApprovalNativeRuntime = createChannelApprovalNativeRuntimeAdapterAsync<
  ApprovalReactionPendingContent,
  PreparedWhatsAppApprovalTarget,
  PendingWhatsAppApprovalEntry,
  true,
  WhatsAppFinalPayload
>({
  eventKinds: ["exec", "plugin", "system-agent"],
  availability: {
    isConfigured: ({ context }) => Boolean(context),
    shouldHandle: ({ context }) => Boolean(context),
  },
  presentation: {
    buildPendingPayload: (params) =>
      buildApprovalReactionPendingContent({
        ...params,
        isExecReactionAllowed: isWhatsAppExecShortcut,
        formatCompactExecFallback: formatWhatsAppApprovalFallback,
      }),
    buildResolvedResult: ({ request, resolved, view, entry }) => ({
      kind: "update",
      payload: {
        text:
          view.approvalKind === "exec"
            ? formatExecReceipt(formatApprovalDecisionLabel(view.decision), entry)
            : buildChannelApprovalResolvedText({ request, resolved, view }),
      },
    }),
    buildExpiredResult: ({ request, view, entry }) => ({
      kind: "update",
      payload: {
        text:
          view.approvalKind === "exec"
            ? formatExecReceipt("Approval expired", entry)
            : buildChannelApprovalExpiredText({ request, view }),
      },
    }),
  },
  transport: {
    prepareTarget: ({ cfg, plannedTarget, accountId }) => {
      const to = normalizeWhatsAppMessagingTarget(plannedTarget.target.to);
      if (!to) {
        return null;
      }
      const prepared: PreparedWhatsAppApprovalTarget = {
        to,
        accountId: resolvePreparedApprovalAccountId({
          plannedAccountId: (plannedTarget.target as { accountId?: string | null }).accountId,
          contextAccountId: accountId,
          fallbackAccountId: cfg ? resolveDefaultWhatsAppAccountId(cfg) : DEFAULT_ACCOUNT_ID,
        }),
      };
      return {
        dedupeKey: `${prepared.accountId ?? ""}:${buildChannelApprovalNativeTargetKey({
          to: prepared.to,
        })}`,
        target: prepared,
      };
    },
    deliverPending: async ({
      cfg,
      preparedTarget,
      pendingPayload,
      view,
      request,
      onDeliveryUncertain,
    }) => {
      const { to, accountId } = preparedTarget;
      if (view.approvalKind === "exec" && view.expiresAtMs <= Date.now()) {
        return null;
      }
      let approvalCard: WhatsAppApprovalCard | undefined;
      if (
        view.approvalKind === "exec" &&
        view.approvalId === request.id &&
        !isWhatsAppGroupJid(to) &&
        getWhatsAppApprovalApprovers({ cfg, accountId }).length > 0 &&
        resolveWhatsAppAccount({ cfg, accountId }).replyToMode !== "off"
      ) {
        const agent = view.agentId ? resolveAgentConfig(cfg, view.agentId) : undefined;
        approvalCard = buildWhatsAppApprovalCard({
          view,
          agentName: agent?.name?.trim() || agent?.identity?.name,
          decisions: pendingPayload.reactionPayload.allowedDecisions,
        });
      }
      const result = await sendMessageWhatsApp(to, pendingPayload.reactionPayload.text ?? "", {
        cfg,
        verbose: getWhatsAppRuntime().logging.shouldLogVerbose(),
        accountId,
        preserveLeadingWhitespace: true,
        ...(approvalCard ? { approvalCard } : {}),
      }).catch((error: unknown) => {
        if (approvalCard && isWhatsAppSocketOperationTimeoutError(error)) {
          onDeliveryUncertain?.();
        }
        throw error;
      });
      if (!result.messageId) {
        return null;
      }
      return {
        accountId,
        to,
        remoteJid: result.toJid,
        messageId: result.messageId,
        ...(view.approvalKind === "exec" ? { commandText: view.commandText } : {}),
        ...(approvalCard ? { buttonToken: approvalCard.token } : {}),
      };
    },
    updateEntry: async ({ cfg, entry, payload, approvalKind, request }) => {
      const verbose = getWhatsAppRuntime().logging.shouldLogVerbose();
      const unquoted =
        approvalKind === "exec" &&
        resolveWhatsAppAccount({ cfg, accountId: entry.accountId }).replyToMode === "off";
      const text = unquoted ? `${payload.text} ID: ${request.id}` : payload.text;
      await sendMessageWhatsApp(entry.to, text, {
        cfg,
        verbose,
        accountId: entry.accountId,
        preserveLeadingWhitespace: true,
        quotedMessageKey: {
          id: entry.messageId,
          remoteJid: entry.remoteJid,
          fromMe: true,
          ...(approvalKind === "exec"
            ? { messageText: entry.commandText || "Exec approval required" }
            : {}),
        },
      });
    },
  },
  interactions: {
    bindPending: async ({ entry, request, view, pendingPayload }) =>
      (await registerWhatsAppApprovalReactionTarget({
        accountId: entry.accountId,
        remoteJid: entry.remoteJid,
        messageId: entry.messageId,
        approvalId: request.id,
        approvalKind: view.approvalKind,
        allowedDecisions: pendingPayload.reactionPayload.allowedDecisions,
        buttonToken: entry.buttonToken,
        ttlMs: Math.max(1, view.expiresAtMs - Date.now()),
      }))
        ? true
        : null,
    unbindPending: ({ entry }) => unregisterWhatsAppApprovalReactionTarget(entry),
    cancelDelivered: ({ entry }) => unregisterWhatsAppApprovalReactionTarget(entry),
  },
  observe: {
    onDeliveryError: ({ error, request }) => {
      log.error(`whatsapp approvals: failed to send request ${request.id}: ${String(error)}`);
    },
  },
});
