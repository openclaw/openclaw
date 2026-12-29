import { createChannelApprovalAuth } from "openclaw/plugin-sdk/approval-auth-runtime";
import { createApproverRestrictedNativeApprovalCapabilityFromForwardingRoutesAsync } from "openclaw/plugin-sdk/approval-delivery-runtime";
import { createLazyChannelApprovalNativeRuntimeAdapterAsync } from "openclaw/plugin-sdk/approval-handler-adapter-runtime";
import { shouldSuppressLocalNativeExecApprovalPrompt } from "openclaw/plugin-sdk/approval-native-runtime";
import type {
  ChannelApprovalCapability,
  ChannelOutboundPayloadHint,
} from "openclaw/plugin-sdk/channel-contract";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { ReplyPayload } from "openclaw/plugin-sdk/reply-runtime";
import {
  inspectNextcloudTalkAccount,
  listNextcloudTalkAccountIds,
  resolveDefaultNextcloudTalkAccountId,
  resolveNextcloudTalkAccount,
} from "./accounts.js";
import { stripNextcloudTalkTargetPrefix } from "./normalize.js";
import { normalizeNextcloudTalkAllowEntry } from "./policy.js";
import type { CoreConfig } from "./types.js";

type ApprovalAccountContext = { cfg: OpenClawConfig; accountId?: string | null };

const nextcloudTalkApproval = createChannelApprovalAuth({
  channelLabel: "Nextcloud Talk",
  resolveInputs: ({ cfg, accountId }) => {
    const account = resolveNextcloudTalkAccount({ cfg: cfg as CoreConfig, accountId });
    return { allowFrom: account.config.allowFrom };
  },
  normalizeApprover: (value) => normalizeNextcloudTalkAllowEntry(String(value)) || undefined,
});

export const getNextcloudTalkApprovalApprovers = nextcloudTalkApproval.resolveApprovers;
export const nextcloudTalkApprovalAuth = nextcloudTalkApproval.approvalAuth;

function isNextcloudTalkReactionTransportEnabled({
  cfg,
  accountId,
}: ApprovalAccountContext): boolean {
  const account = inspectNextcloudTalkAccount({ cfg: cfg as CoreConfig, accountId });
  return (
    account.enabled &&
    account.configured &&
    account.apiCredentialStatus === "available" &&
    getNextcloudTalkApprovalApprovers({ cfg, accountId }).some((approver) => approver !== "*")
  );
}

export function normalizeNextcloudTalkApprovalRoom(to: string): string | undefined {
  const room = stripNextcloudTalkTargetPrefix(to);
  return room && /^[a-z0-9]+$/iu.test(room) ? room : undefined;
}

const nativeApproval = createApproverRestrictedNativeApprovalCapabilityFromForwardingRoutesAsync({
  channel: "nextcloud-talk",
  channelLabel: "Nextcloud Talk",
  authorizeActorAction: (params) => nextcloudTalkApprovalAuth.authorizeActorAction(params),
  routing: {
    defaultForwardingMode: "session",
    isTransportEnabled: isNextcloudTalkReactionTransportEnabled,
    listAccountIds: (cfg) => listNextcloudTalkAccountIds(cfg as CoreConfig),
    resolveDefaultAccountId: (cfg) => resolveDefaultNextcloudTalkAccountId(cfg as CoreConfig),
    normalizeTo: normalizeNextcloudTalkApprovalRoom,
    resolveApprovers: getNextcloudTalkApprovalApprovers,
    suppressExplicitTargetFallback: false,
  },
  createNativeRuntime: (routing) =>
    createLazyChannelApprovalNativeRuntimeAdapterAsync({
      capabilityBoundary: true,
      eventKinds: ["exec", "plugin", "system-agent"],
      isConfigured: ({ cfg, accountId, context }) =>
        Boolean(context) && routing.isNativeApprovalHandlerConfigured({ cfg, accountId }),
      shouldHandle: async ({ cfg, accountId, context, approvalKind, request }) =>
        Boolean(context) &&
        routing.shouldHandleApprovalRequest({ cfg, accountId, approvalKind, request }),
      load: async () =>
        (await import("./approval-handler.runtime.js")).nextcloudTalkApprovalNativeRuntime,
    }),
});

export const isNextcloudTalkNativeApprovalConfigured =
  nativeApproval.routing.isNativeApprovalHandlerConfigured;
export const canNextcloudTalkApprovalUseReactions =
  nativeApproval.routing.canApprovalPotentiallyRouteToChannel;

export const nextcloudTalkApprovalCapability: ChannelApprovalCapability = {
  ...nativeApproval.capability,
  getActionAvailabilityState: undefined,
  getExecInitiatingSurfaceState: undefined,
};

export function shouldSuppressLocalNextcloudTalkApprovalPrompt(
  params: ApprovalAccountContext & {
    payload: ReplyPayload;
    hint?: ChannelOutboundPayloadHint;
  },
): boolean {
  return shouldSuppressLocalNativeExecApprovalPrompt({
    ...params,
    isTransportEnabled: isNextcloudTalkReactionTransportEnabled,
  });
}
