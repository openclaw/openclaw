import { matchesApprovalRequestFilters } from "openclaw/plugin-sdk/approval-client-runtime";
import type { ChannelApprovalKind } from "openclaw/plugin-sdk/approval-handler-runtime";
import {
  createApprovalReactionTargetStore,
  readApprovalReactionTargetRecord,
  settleApprovalReaction,
} from "openclaw/plugin-sdk/approval-reaction-runtime";
import type { ExecApprovalReplyDecision } from "openclaw/plugin-sdk/approval-reply-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createLazyRuntimeSurface } from "openclaw/plugin-sdk/lazy-runtime";
import { createPluginStateErrorReporter } from "openclaw/plugin-sdk/plugin-state-runtime";
import { isRecord, normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  canNextcloudTalkApprovalUseReactions,
  getNextcloudTalkApprovalApprovers,
  nextcloudTalkApprovalAuth,
} from "./approval-native.js";
import { getOptionalNextcloudTalkRuntime } from "./runtime.js";
import type { NextcloudTalkApprovalDecision } from "./types.js";

const MAX_TARGETS = 1000;
const DEFAULT_TARGET_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_ALLOW_REACTION_AGE_MS = 60_000;

type MessageBinding = { accountId: string; roomToken: string; messageId: string };
type ApprovalTarget = {
  approvalId: string;
  approvalKind: ChannelApprovalKind;
  allowedDecisions: readonly ExecApprovalReplyDecision[];
  agentId?: string;
  sessionKey?: string;
};

function readApprovalTarget(value: unknown): ApprovalTarget | null {
  const target = readApprovalReactionTargetRecord(value);
  if (!target || !isRecord(value)) {
    return null;
  }
  return {
    ...target,
    agentId: normalizeOptionalString(value.agentId),
    sessionKey: normalizeOptionalString(value.sessionKey),
  };
}

const loadResolver = createLazyRuntimeSurface(
  () => import("openclaw/plugin-sdk/approval-gateway-runtime"),
  (runtime) => runtime.resolveApprovalOverGateway,
);

const targets = createApprovalReactionTargetStore<ApprovalTarget>({
  namespace: "nextcloud-talk.approval-reactions.v1",
  maxEntries: MAX_TARGETS,
  defaultTtlMs: DEFAULT_TARGET_TTL_MS,
  openStore: (params) => getOptionalNextcloudTalkRuntime()?.state.openKeyedStoreV2(params),
  logPersistentError: createPluginStateErrorReporter(
    getOptionalNextcloudTalkRuntime,
    "nextcloud-talk",
    "approval-reaction-state",
    "Nextcloud Talk persistent approval reaction state failed",
  ),
  readPersistedTarget: readApprovalTarget,
});

const bindingKey = ({ accountId, roomToken, messageId }: MessageBinding) =>
  JSON.stringify([accountId, roomToken, messageId]);

export async function hasNextcloudTalkApprovalReactionTarget(
  binding: MessageBinding,
): Promise<boolean> {
  return Boolean(await targets.lookup(bindingKey(binding)));
}

export async function registerNextcloudTalkApprovalReaction(
  binding: MessageBinding,
  target: ApprovalTarget & { expiresAtMs: number },
): Promise<boolean> {
  const ttlMs = target.expiresAtMs - Date.now();
  if (ttlMs <= 0 || target.allowedDecisions.length === 0) {
    return false;
  }
  const { expiresAtMs: _expiresAtMs, ...record } = target;
  await targets.register(bindingKey(binding), record, { ttlMs });
  return true;
}

export async function unregisterNextcloudTalkApprovalReaction(
  binding: MessageBinding,
): Promise<void> {
  await targets.delete(bindingKey(binding));
}

export async function resolveNextcloudTalkApprovalReaction(
  params: MessageBinding & {
    cfg: OpenClawConfig;
    senderId: string;
    decision: NextcloudTalkApprovalDecision;
    receivedAtMs: number;
    log?: (message: string) => void;
  },
): Promise<void> {
  const { cfg, accountId, senderId, decision, receivedAtMs, log } = params;
  const target = await targets.lookup(bindingKey(params));
  if (!target?.allowedDecisions.includes(decision)) {
    return;
  }
  const { approvalId, approvalKind, agentId, sessionKey } = target;
  if (decision !== "deny" && Date.now() - receivedAtMs > MAX_ALLOW_REACTION_AGE_MS) {
    log?.(`nextcloud-talk: approval reaction ignored id=${approvalId}; it is too old to allow`);
    return;
  }
  const forwarding = approvalKind === "plugin" ? cfg.approvals?.plugin : cfg.approvals?.exec;
  if (
    !canNextcloudTalkApprovalUseReactions({
      cfg,
      accountId,
      approvalKind,
      nativeSessionOnly: true,
    }) ||
    !matchesApprovalRequestFilters({
      request: { agentId, sessionKey },
      agentFilter: forwarding?.agentFilter,
      sessionFilter: forwarding?.sessionFilter,
      fallbackAgentIdFromSessionKey: true,
    })
  ) {
    log?.(`nextcloud-talk: approval reaction denied id=${approvalId}; route is no longer enabled`);
    return;
  }
  await settleApprovalReaction({
    request: {
      cfg,
      approvalId,
      approvalKind,
      decision,
      channel: "nextcloud-talk",
      accountId,
      senderId,
    },
    approvers: getNextcloudTalkApprovalApprovers({ cfg, accountId }),
    authorizeActorAction: (input) => nextcloudTalkApprovalAuth.authorizeActorAction(input),
    loadResolver,
    clearTarget: () => unregisterNextcloudTalkApprovalReaction(params),
    onResolved: (result) =>
      log?.(
        `nextcloud-talk: approval reaction ${result.applied ? "resolved" : "already resolved"} id=${approvalId} status=${result.approval.status}`,
      ),
    logVerboseMessage: log,
  });
}
