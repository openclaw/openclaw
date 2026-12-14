import { createApproverRestrictedNativeApprovalCapabilityAsync } from "openclaw/plugin-sdk/approval-delivery-runtime";
import { createLazyChannelApprovalNativeRuntimeAdapterAsync } from "openclaw/plugin-sdk/approval-handler-adapter-runtime";
import type { ChannelApprovalKind } from "openclaw/plugin-sdk/approval-handler-runtime";
import {
  createChannelApproverDmTargetResolverAsync,
  createChannelNativeOriginTargetResolverAsync,
  createNativeApprovalChannelRouteGatesAsync,
  createNativeApprovalMessagingTargetResolvers,
  shouldSuppressLocalNativeExecApprovalPrompt,
} from "openclaw/plugin-sdk/approval-native-runtime";
import type {
  ExecApprovalRequest,
  PluginApprovalRequest,
  SystemAgentApprovalRequest,
} from "openclaw/plugin-sdk/approval-runtime";
import type {
  ChannelApprovalCapability,
  ChannelOutboundPayloadHint,
} from "openclaw/plugin-sdk/channel-contract";
import { channelRouteTargetsShareConversation } from "openclaw/plugin-sdk/channel-route";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { ReplyPayload } from "openclaw/plugin-sdk/reply-runtime";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  listGoogleChatAccountIds,
  resolveDefaultGoogleChatAccountId,
  resolveGoogleChatAccount,
} from "./accounts.js";
import {
  getGoogleChatApprovalApprovers,
  googleChatApprovalAuth,
  resolveGoogleChatDirectTarget,
} from "./approval-auth.js";
import { isGoogleChatSpaceTarget, normalizeGoogleChatTarget } from "./targets.js";

type ApprovalRequest = ExecApprovalRequest | PluginApprovalRequest | SystemAgentApprovalRequest;
type GoogleChatApprovalTarget = {
  to: string;
  accountId?: string | null;
  threadId?: string | number | null;
};

const DEFAULT_APPROVAL_FORWARDING_MODE = "session";

function isGoogleChatApprovalTransportEnabled(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
}): boolean {
  const account = resolveGoogleChatAccount(params);
  return (
    account.enabled &&
    account.credentialSource !== "none" &&
    account.tokenStatus !== "configured_unavailable" &&
    Boolean(normalizeOptionalString(account.config.audience)) &&
    (account.config.audienceType === "project-number" || account.config.audienceType === "app-url")
  );
}

const { normalizeForwardTarget: normalizeGoogleChatForwardTarget } =
  createNativeApprovalMessagingTargetResolvers({
    channel: "googlechat",
    normalizeTo: normalizeGoogleChatTarget,
  });

function resolveTurnSourceGoogleChatOriginTarget(
  request: ApprovalRequest,
): GoogleChatApprovalTarget | null {
  const turnSourceChannel = normalizeLowercaseStringOrEmpty(request.request.turnSourceChannel);
  if (turnSourceChannel !== "googlechat") {
    return null;
  }
  const target = normalizeGoogleChatTarget(request.request.turnSourceTo ?? "");
  if (!target || !isGoogleChatSpaceTarget(target)) {
    return null;
  }
  return {
    to: target,
    accountId: normalizeOptionalString(request.request.turnSourceAccountId),
    threadId: request.request.turnSourceThreadId ?? null,
  };
}

const googleChatApprovalRouteGates = createNativeApprovalChannelRouteGatesAsync({
  channel: "googlechat",
  defaultForwardingMode: DEFAULT_APPROVAL_FORWARDING_MODE,
  isTransportEnabled: isGoogleChatApprovalTransportEnabled,
  listAccountIds: listGoogleChatAccountIds,
  resolveDefaultAccountId: resolveDefaultGoogleChatAccountId,
  normalizeForwardTarget: normalizeGoogleChatForwardTarget,
  resolveTurnSourceTarget: resolveTurnSourceGoogleChatOriginTarget,
});

export function isGoogleChatNativeApprovalClientEnabled(params: {
  cfg: Parameters<typeof resolveGoogleChatAccount>[0]["cfg"];
  accountId?: string | null;
}): boolean {
  return (
    googleChatApprovalRouteGates.canAnyApprovalPotentiallyRouteToChannel({
      ...params,
      nativeSessionOnly: true,
    }) && getGoogleChatApprovalApprovers(params).length > 0
  );
}

function resolveSessionGoogleChatOriginTarget(sessionTarget: {
  to: string;
  threadId?: string | number | null;
}): GoogleChatApprovalTarget | null {
  const target = normalizeGoogleChatTarget(sessionTarget.to);
  return target && isGoogleChatSpaceTarget(target)
    ? { to: target, threadId: sessionTarget.threadId ?? null }
    : null;
}

export async function shouldHandleGoogleChatNativeApprovalRequest(params: {
  cfg: Parameters<typeof resolveGoogleChatAccount>[0]["cfg"];
  accountId?: string | null;
  approvalKind?: ChannelApprovalKind;
  request: ApprovalRequest;
}): Promise<boolean> {
  return (
    (await googleChatApprovalRouteGates.shouldHandleApprovalRequest(params)) &&
    getGoogleChatApprovalApprovers(params).length > 0 &&
    Boolean(resolveTurnSourceGoogleChatOriginTarget(params.request))
  );
}

export function shouldSuppressLocalGoogleChatExecApprovalPrompt(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
  payload: ReplyPayload;
  hint?: ChannelOutboundPayloadHint;
}): boolean {
  return shouldSuppressLocalNativeExecApprovalPrompt({
    ...params,
    isNativeDeliveryEnabled: isGoogleChatNativeApprovalClientEnabled,
  });
}

const resolveGoogleChatOriginTarget = createChannelNativeOriginTargetResolverAsync({
  channel: "googlechat",
  shouldHandleRequest: shouldHandleGoogleChatNativeApprovalRequest,
  resolveTurnSourceTarget: resolveTurnSourceGoogleChatOriginTarget,
  resolveSessionTarget: resolveSessionGoogleChatOriginTarget,
  // The session route is per space, without thread; a threaded turn is its child. The account
  // is settled before this check, and the turn's own target (account, thread) is delivered.
  targetsMatch: (left: GoogleChatApprovalTarget, right: GoogleChatApprovalTarget) =>
    channelRouteTargetsShareConversation({ left, right }),
});

const resolveGoogleChatApproverDmTargets = createChannelApproverDmTargetResolverAsync({
  shouldHandleRequest: shouldHandleGoogleChatNativeApprovalRequest,
  resolveApprovers: getGoogleChatApprovalApprovers,
  mapApprover: (approver, params) => {
    const target = resolveGoogleChatDirectTarget({ senderId: approver });
    return target?.kind === "direct"
      ? { to: target.to, accountId: normalizeOptionalString(params.accountId) }
      : null;
  },
});

export const googleChatApprovalCapability: ChannelApprovalCapability =
  createApproverRestrictedNativeApprovalCapabilityAsync({
    channel: "googlechat",
    channelLabel: "Google Chat",
    describeExecApprovalSetup: ({ accountId }) => {
      const prefix =
        accountId && accountId !== "default"
          ? `channels.googlechat.accounts.${accountId}`
          : "channels.googlechat";
      return `Approve it from the Web UI for now. Google Chat supports native approvals for this account when the webhook and service account are configured. Configure \`${prefix}.allowFrom\` or \`${prefix}.defaultTo\` with numeric \`users/{id}\` approvers.`;
    },
    listAccountIds: listGoogleChatAccountIds,
    hasApprovers: ({ cfg, accountId }) =>
      getGoogleChatApprovalApprovers({ cfg, accountId }).length > 0,
    isExecAuthorizedSender: ({ cfg, accountId, senderId }) =>
      googleChatApprovalAuth.authorizeActorAction?.({
        cfg,
        accountId,
        senderId,
        action: "approve",
        approvalKind: "exec",
      })?.authorized ?? false,
    isPluginAuthorizedSender: ({ cfg, accountId, senderId }) =>
      googleChatApprovalAuth.authorizeActorAction?.({
        cfg,
        accountId,
        senderId,
        action: "approve",
        approvalKind: "plugin",
      })?.authorized ?? false,
    isNativeDeliveryEnabled: async (params) => isGoogleChatNativeApprovalClientEnabled(params),
    resolveNativeDeliveryMode: () => "channel",
    requireMatchingTurnSourceChannel: true,
    resolveSuppressionAccountId: ({ target, request }) =>
      normalizeOptionalString(target.accountId) ??
      normalizeOptionalString(request.request.turnSourceAccountId),
    resolveOriginTarget: resolveGoogleChatOriginTarget,
    resolveApproverDmTargets: resolveGoogleChatApproverDmTargets,
    nativeRuntimeAsync: createLazyChannelApprovalNativeRuntimeAdapterAsync({
      capabilityBoundary: true,
      eventKinds: ["exec", "plugin", "system-agent"],
      isConfigured: isGoogleChatNativeApprovalClientEnabled,
      shouldHandle: shouldHandleGoogleChatNativeApprovalRequest,
      load: async () =>
        (await import("./approval-handler.runtime.js")).googleChatApprovalNativeRuntime,
    }),
  });
