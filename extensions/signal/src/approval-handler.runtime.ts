import { DEFAULT_ACCOUNT_ID } from "openclaw/plugin-sdk/account-id";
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
import {
  buildOutboundSessionContext,
  sendDurableMessageBatch,
} from "openclaw/plugin-sdk/channel-outbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveDefaultSignalAccountId } from "./accounts.js";
import { resolveSignalTarget } from "./aliases.js";
import {
  hasSignalApprovalReactionApprovers,
  registerSignalApprovalReactionTarget,
  resolveSignalApprovalConversationKey,
  resolveSignalApprovalTargetAuthorKeys,
  unregisterSignalApprovalReactionTarget,
} from "./approval-reactions.js";
import { normalizeSignalMessagingTarget } from "./normalize.js";
import { sendMessageSignal, sendTypingSignal } from "./send.js";

const log = createSubsystemLogger("signal/approvals");

type PreparedSignalApprovalTarget = {
  to: string;
  accountId: string;
  baseUrl?: string;
  account?: string;
  targetAuthorKeys: readonly string[];
};
type PendingSignalApprovalEntry = {
  accountId: string;
  to: string;
  conversationKey: string;
  messageId: string;
  baseUrl?: string;
  account?: string;
  targetAuthorKeys: readonly string[];
  reactionsActive: boolean;
};
type SignalFinalPayload = {
  text: string;
};

function readSignalApprovalRuntimeContext(context: unknown) {
  const value = context as
    | { baseUrl?: unknown; account?: unknown; accountUuid?: unknown }
    | null
    | undefined;
  return {
    baseUrl: normalizeOptionalString(value?.baseUrl),
    account: normalizeOptionalString(value?.account),
    accountUuid: normalizeOptionalString(value?.accountUuid),
  };
}

// Signal cannot edit, so the prompt and its outcome are both new messages. Core delivery
// records them in the receiving chat's history; the requesting chat's own turn keeps its own.
async function sendSignalApprovalMessage(params: {
  cfg: OpenClawConfig;
  target: { to: string; accountId: string; baseUrl?: string; account?: string };
  text: string;
  request: { request: { agentId?: string | null; sessionKey?: string | null } };
}): Promise<string | undefined> {
  const { baseUrl, account } = params.target;
  const sent = await sendDurableMessageBatch({
    cfg: params.cfg,
    channel: "signal",
    to: params.target.to,
    accountId: params.target.accountId,
    payloads: [{ text: params.text }],
    // A replayed prompt after a restart would ask about an approval that no longer exists.
    skipQueue: true,
    // Keep the monitor's daemon endpoint and account for this send.
    deps: {
      signal: (to: string, text: string, opts: Parameters<typeof sendMessageSignal>[2]) =>
        sendMessageSignal(to, text, {
          ...opts,
          ...(baseUrl ? { baseUrl } : {}),
          ...(account ? { account } : {}),
        }),
    },
    session: buildOutboundSessionContext({
      cfg: params.cfg,
      sessionKey: params.request.request.sessionKey,
      agentId: params.request.request.agentId,
    }),
  });
  if (sent.status === "failed" || sent.status === "partial_failed") {
    throw sent.error;
  }
  return sent.results.at(-1)?.messageId;
}

export const signalApprovalNativeRuntime = createChannelApprovalNativeRuntimeAdapterAsync<
  ApprovalReactionPendingContent,
  PreparedSignalApprovalTarget,
  PendingSignalApprovalEntry,
  true,
  SignalFinalPayload
>({
  eventKinds: ["exec", "plugin", "system-agent"],
  availability: {
    isConfigured: ({ context }) => Boolean(context),
    shouldHandle: ({ context }) => Boolean(context),
  },
  presentation: {
    buildPendingPayload: buildApprovalReactionPendingContent,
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
    prepareTarget: ({ cfg, plannedTarget, accountId, context }) => {
      const plannedAccountId = (plannedTarget.target as { accountId?: string | null }).accountId;
      const explicitAccountId = resolvePreparedApprovalAccountId({
        plannedAccountId,
        contextAccountId: accountId,
      });
      const preparedAccountId = resolvePreparedApprovalAccountId({
        plannedAccountId,
        contextAccountId: accountId,
        fallbackAccountId: cfg ? resolveDefaultSignalAccountId(cfg) : DEFAULT_ACCOUNT_ID,
      });
      const rawTo = plannedTarget.target.to;
      let to = normalizeSignalMessagingTarget(rawTo);
      if (cfg) {
        try {
          to =
            resolveSignalTarget({
              cfg,
              accountId: explicitAccountId,
              input: rawTo,
            })?.to ?? to;
        } catch {
          return null;
        }
      }
      if (!to) {
        return null;
      }
      const runtimeContext = readSignalApprovalRuntimeContext(context);
      const targetAuthorKeys = resolveSignalApprovalTargetAuthorKeys({
        targetAuthor: runtimeContext.account,
        targetAuthorUuid: runtimeContext.accountUuid,
      });
      const prepared: PreparedSignalApprovalTarget = {
        to,
        accountId: preparedAccountId,
        ...(runtimeContext.baseUrl ? { baseUrl: runtimeContext.baseUrl } : {}),
        ...(runtimeContext.account ? { account: runtimeContext.account } : {}),
        targetAuthorKeys,
      };
      return {
        dedupeKey: `${prepared.accountId}:${buildChannelApprovalNativeTargetKey({
          to: prepared.to,
        })}`,
        target: prepared,
      };
    },
    deliverPending: async ({ cfg, preparedTarget, pendingPayload, request }) => {
      await sendTypingSignal(preparedTarget.to, {
        cfg,
        accountId: preparedTarget.accountId,
        ...(preparedTarget.baseUrl ? { baseUrl: preparedTarget.baseUrl } : {}),
        ...(preparedTarget.account ? { account: preparedTarget.account } : {}),
      }).catch(() => {});
      const reactionsActive =
        preparedTarget.targetAuthorKeys.length > 0 &&
        hasSignalApprovalReactionApprovers({ cfg, accountId: preparedTarget.accountId });
      const payload = reactionsActive
        ? pendingPayload.reactionPayload
        : pendingPayload.manualFallbackPayload;
      const messageId = await sendSignalApprovalMessage({
        cfg,
        target: preparedTarget,
        text: payload.text ?? "",
        request,
      });
      if (!messageId || messageId === "unknown") {
        return null;
      }
      const conversationKey = resolveSignalApprovalConversationKey(preparedTarget.to);
      if (!conversationKey) {
        return null;
      }
      return {
        accountId: preparedTarget.accountId,
        to: preparedTarget.to,
        conversationKey,
        messageId,
        targetAuthorKeys: preparedTarget.targetAuthorKeys,
        reactionsActive,
        ...(preparedTarget.baseUrl ? { baseUrl: preparedTarget.baseUrl } : {}),
        ...(preparedTarget.account ? { account: preparedTarget.account } : {}),
      };
    },
    updateEntry: async ({ cfg, entry, payload, request }) => {
      await sendSignalApprovalMessage({ cfg, target: entry, text: payload.text, request });
    },
  },
  interactions: {
    bindPending: async ({ entry, request, view, pendingPayload }) => {
      if (!entry.reactionsActive) {
        return null;
      }
      return (await registerSignalApprovalReactionTarget({
        accountId: entry.accountId,
        conversationKey: entry.conversationKey,
        messageId: entry.messageId,
        approvalId: request.id,
        approvalKind: view.approvalKind,
        allowedDecisions: pendingPayload.reactionPayload.allowedDecisions,
        targetAuthorKeys: entry.targetAuthorKeys,
        route: {
          deliveryMode: "session",
          agentId: request.request.agentId ?? undefined,
          sessionKey: request.request.sessionKey ?? undefined,
        },
        ttlMs: Math.max(1, view.expiresAtMs - Date.now()),
      }))
        ? true
        : null;
    },
    unbindPending: ({ entry }) => unregisterSignalApprovalReactionTarget(entry),
    cancelDelivered: ({ entry }) => unregisterSignalApprovalReactionTarget(entry),
  },
  observe: {
    onDeliveryError: ({ error, request }) => {
      log.error(`signal approvals: failed to send request ${request.id}: ${String(error)}`);
    },
  },
});
