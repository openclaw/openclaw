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
import {
  canNextcloudTalkApprovalUseReactions,
  getNextcloudTalkApprovalApprovers,
  nextcloudTalkApprovalAuth,
} from "./approval-native.js";
import { getOptionalNextcloudTalkRuntime } from "./runtime.js";
import type { NextcloudTalkApprovalDecision } from "./types.js";

const MAX_TARGETS = 1000;
const DEFAULT_TARGET_TTL_MS = 24 * 60 * 60 * 1000;

type MessageBinding = { accountId: string; roomToken: string; messageId: string };
type ApprovalTarget = {
  approvalId: string;
  approvalKind: ChannelApprovalKind;
  allowedDecisions: readonly ExecApprovalReplyDecision[];
};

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
  readPersistedTarget: readApprovalReactionTargetRecord,
});

const bindingKey = ({ accountId, roomToken, messageId }: MessageBinding) =>
  JSON.stringify([accountId, roomToken, messageId]);

// Talk returns no message ID on send, so a reaction can arrive before its prompt is bound.
const pendingBindings = new Map<string, Set<Promise<unknown>>>();

export async function trackNextcloudTalkApprovalBinding<T>(
  { accountId, roomToken }: Omit<MessageBinding, "messageId">,
  bind: () => Promise<T>,
): Promise<T> {
  const key = JSON.stringify([accountId, roomToken]);
  const pending = pendingBindings.get(key) ?? new Set();
  pendingBindings.set(key, pending);
  const task = bind();
  pending.add(task);
  try {
    return await task;
  } finally {
    pending.delete(task);
    if (pending.size === 0) {
      pendingBindings.delete(key);
    }
  }
}

export async function hasNextcloudTalkApprovalReactionTarget(
  binding: MessageBinding,
): Promise<boolean> {
  if (await targets.lookup(bindingKey(binding))) {
    return true;
  }
  const pending = pendingBindings.get(JSON.stringify([binding.accountId, binding.roomToken]));
  if (!pending) {
    return false;
  }
  await Promise.allSettled(pending);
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
  const { approvalId, approvalKind, allowedDecisions } = target;
  await targets.register(
    bindingKey(binding),
    { approvalId, approvalKind, allowedDecisions },
    { ttlMs },
  );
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
    log?: (message: string) => void;
  },
): Promise<void> {
  const { cfg, accountId, senderId, decision, log } = params;
  const target = await targets.lookup(bindingKey(params));
  if (!target?.allowedDecisions.includes(decision)) {
    return;
  }
  const { approvalId, approvalKind } = target;
  if (!canNextcloudTalkApprovalUseReactions({ cfg, accountId, approvalKind })) {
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
