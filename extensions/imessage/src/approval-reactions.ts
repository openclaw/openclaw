import type { ApprovalResolveResult } from "openclaw/plugin-sdk/approval-gateway-runtime";
import type { ChannelApprovalKind } from "openclaw/plugin-sdk/approval-handler-runtime";
import {
  addApprovalReactionHintToText,
  approvalReactionDecisionSetsMatch,
  buildApprovalReactionHint,
  buildApprovalReactionDeliveredBindingMarker,
  createApprovalReactionTargetStore,
  readApprovalReactionTargetRecord,
  settleApprovalReaction,
  listApprovalReactionBindings,
  normalizeApprovalReactionDecision,
  readApprovalReactionDeliveredBinding,
  readApprovalReactionPresentationBinding,
  resolveTypedApprovalReactionTarget,
  type ApprovalReactionDeliveryBinding,
  type ApprovalReactionTargetRecord,
} from "openclaw/plugin-sdk/approval-reaction-runtime";
import type { ExecApprovalReplyDecision } from "openclaw/plugin-sdk/approval-reply-runtime";
import type { OutboundDeliveryResult } from "openclaw/plugin-sdk/channel-send-result";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createLazyRuntimeSurface } from "openclaw/plugin-sdk/lazy-runtime";
import { createPluginStateErrorReporter } from "openclaw/plugin-sdk/plugin-state-runtime";
import type { ReplyPayload } from "openclaw/plugin-sdk/reply-runtime";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { getIMessageApprovalApprovers, imessageApprovalAuth } from "./approval-auth.js";
import type { IMessageApprovalGatewayRuntime } from "./approval-gateway-types.js";
import { protectIMessageApprovalPrompt } from "./approval-prompt-guard.js";
import {
  deleteIMessageApprovalReactionPollTargets,
  recordIMessageApprovalReactionPollTarget,
  resolveIMessageApprovalReactionPollExpiry,
} from "./approval-reaction-poll-targets.js";
import {
  buildIMessageApprovalConversationKeyForInbound,
  buildIMessageApprovalConversationKeyForTarget,
  enumerateApprovalTargetKeys,
  normalizeConversationKey,
  resolveIMessageApprovalControlActor,
  type IMessageApprovalConversationKey,
} from "./approval-target-keys.js";
import { resolveIMessageReactionContext } from "./monitor/reaction-context.js";
import type { IMessagePayload } from "./monitor/types.js";
import { getOptionalIMessageRuntime } from "./runtime.js";

const PERSISTENT_NAMESPACE = "imessage.approval-reactions";
const PERSISTENT_MAX_ENTRIES = 1000;
const DEFAULT_REACTION_TARGET_TTL_MS = 24 * 60 * 60 * 1000;

type IMessageApprovalReactionResolution = {
  approvalId: string;
  approvalKind: ChannelApprovalKind;
  decision: ExecApprovalReplyDecision;
};
type IMessageApprovalReactionHandleResult =
  | { handled: false; stopPolling: false }
  | { handled: true; stopPolling: boolean };

type IMessageApprovalReactionTarget = ApprovalReactionTargetRecord & {
  approvalKind: ChannelApprovalKind;
};

export type { IMessageApprovalConversationKey } from "./approval-target-keys.js";

const loadResolveApprovalOverGateway = createLazyRuntimeSurface(
  () => import("openclaw/plugin-sdk/approval-gateway-runtime"),
  (runtime) => runtime.resolveApprovalOverGateway,
);
const reportPersistentApprovalReactionError = createPluginStateErrorReporter(
  getOptionalIMessageRuntime,
  "imessage",
  "approval-reaction-state",
  "iMessage persistent approval reaction state failed",
);

function reportApprovalBindingCorrelationMismatch(binding: {
  approvalId: string;
  approvalKind: string;
}): void {
  try {
    getOptionalIMessageRuntime()
      ?.logging.getChildLogger({ plugin: "imessage", feature: "approval-reaction-state" })
      .warn("iMessage approval prompt text failed binding correlation; tapbacks disabled", {
        approvalId: binding.approvalId,
        approvalKind: binding.approvalKind,
      });
  } catch {}
}

const imessageApprovalReactionTargets =
  createApprovalReactionTargetStore<IMessageApprovalReactionTarget>({
    namespace: PERSISTENT_NAMESPACE,
    maxEntries: PERSISTENT_MAX_ENTRIES,
    defaultTtlMs: DEFAULT_REACTION_TARGET_TTL_MS,
    openStore: (params) => getOptionalIMessageRuntime()?.state.openKeyedStoreV2(params),
    logPersistentError: reportPersistentApprovalReactionError,
    readPersistedTarget: readApprovalReactionTargetRecord,
  });

type IMessageApprovalDeliveryBinding = ApprovalReactionDeliveryBinding & {
  approvalSlug: string;
};

const IMESSAGE_APPROVAL_DELIVERY_BINDING_KEY = "imessageApprovalReactionBindingV1";

function visibleApprovalBindingMatches(
  text: string | undefined,
  binding: IMessageApprovalDeliveryBinding,
  options: { requireReactionHint: boolean },
): boolean {
  if (!text) {
    return false;
  }
  const lines = text.split(/\r?\n/).map((line) => line.replace(/\*\*/g, "").trim());
  const normalizedHeaders = lines.map((line) => line.replace(/^[^A-Za-z0-9]*/, ""));
  const hasKindHeader =
    binding.approvalKind === "exec"
      ? lines.includes("Approval required.") ||
        normalizedHeaders.some((line) => /^Exec approval required$/i.test(line))
      : normalizedHeaders.some((line) => /^Plugin approval required$/i.test(line));
  const hasId =
    lines.includes(`ID: ${binding.approvalId}`) ||
    lines.includes(`Full id: \`${binding.approvalId}\``) ||
    lines.includes(`Full id: ${binding.approvalId}`);
  if (!hasKindHeader || !hasId) {
    return false;
  }
  const visibleDecisions: ExecApprovalReplyDecision[] = [];
  for (const line of lines) {
    const match = line.match(APPROVE_COMMAND_LINE_RE);
    const approvalId = match?.[1];
    const decisionsText = match?.[2];
    if (
      !approvalId ||
      !decisionsText ||
      (approvalId !== binding.approvalId && approvalId !== binding.approvalSlug)
    ) {
      continue;
    }
    for (const token of decisionsText.split(/[\s|,]+/)) {
      const decision = normalizeApprovalReactionDecision(token);
      if (decision && !visibleDecisions.includes(decision)) {
        visibleDecisions.push(decision);
      }
    }
  }
  if (!approvalReactionDecisionSetsMatch(binding.allowedDecisions, visibleDecisions)) {
    return false;
  }
  if (!options.requireReactionHint) {
    return true;
  }
  const hint = buildApprovalReactionHint({ allowedDecisions: binding.allowedDecisions });
  return Boolean(hint && text.includes(hint));
}

export function addIMessageApprovalReactionHintToStructuredPayload(params: {
  payload: ReplyPayload;
  approvalKind: ChannelApprovalKind;
}): ReplyPayload | null {
  const metadata = readApprovalReactionPresentationBinding({
    payload: params.payload,
    requireApprovalSlug: true,
    trimApprovalId: true,
  }) as IMessageApprovalDeliveryBinding | null;
  const text = params.payload.text;
  if (metadata?.approvalKind !== params.approvalKind || !text) {
    return null;
  }
  if (!visibleApprovalBindingMatches(text, metadata, { requireReactionHint: false })) {
    reportApprovalBindingCorrelationMismatch(metadata);
    return null;
  }
  return {
    ...params.payload,
    text: addApprovalReactionHintToText({
      text,
      allowedDecisions: metadata.allowedDecisions,
    }),
    channelData: {
      ...params.payload.channelData,
      [IMESSAGE_APPROVAL_DELIVERY_BINDING_KEY]: buildApprovalReactionDeliveredBindingMarker({
        approvalId: metadata.approvalId,
        approvalSlug: metadata.approvalSlug,
        approvalKind: metadata.approvalKind,
        allowedDecisions: metadata.allowedDecisions,
      }),
    },
  };
}

const APPROVE_COMMAND_LINE_RE = /\/approve(?:@[^\s]+)?\s+([A-Za-z0-9][A-Za-z0-9._:-]*)\s+(.+)$/i;

export async function registerIMessageApprovalReactionTarget(params: {
  accountId: string;
  conversation: IMessageApprovalConversationKey;
  messageId: string;
  approvalId: string;
  approvalKind: ChannelApprovalKind;
  allowedDecisions: readonly ExecApprovalReplyDecision[];
  ttlMs?: number;
}): Promise<IMessageApprovalReactionTarget | null> {
  const accountId = params.accountId.trim();
  const messageId = params.messageId.trim();
  const approvalId = params.approvalId.trim();
  const allowedDecisions = listApprovalReactionBindings({
    allowedDecisions: params.allowedDecisions,
  }).map((binding) => binding.decision);
  if (
    !accountId ||
    !messageId ||
    !approvalId ||
    (params.approvalKind !== "exec" &&
      params.approvalKind !== "plugin" &&
      params.approvalKind !== "system-agent") ||
    allowedDecisions.length === 0
  ) {
    return null;
  }
  const target = { approvalId, approvalKind: params.approvalKind, allowedDecisions };
  const keys = enumerateApprovalTargetKeys({
    accountId,
    conversation: params.conversation,
    messageId,
  });
  if (keys.length === 0) {
    return null;
  }
  const expiry = resolveIMessageApprovalReactionPollExpiry(params.ttlMs);
  if (!expiry) {
    return null;
  }
  await Promise.all([
    protectIMessageApprovalPrompt({ messageId, approvalId, ttlMs: expiry.ttlMs }),
    recordIMessageApprovalReactionPollTarget({
      keys,
      accountId,
      conversation: params.conversation,
      messageId,
      approvalId,
      approvalKind: params.approvalKind,
      allowedDecisions,
      expiry,
    }),
    ...keys.map((key) =>
      imessageApprovalReactionTargets.register(key, target, { ttlMs: expiry.ttlMs }),
    ),
  ]);
  return target;
}

export { buildIMessageApprovalConversationKeyForTarget };

function listDeliveredIMessageApprovalGuids(params: {
  binding: IMessageApprovalDeliveryBinding;
  results: readonly OutboundDeliveryResult[];
}): string[] {
  const deliveries: Array<{ guid: string; visibleText: string }> = [];
  const seen = new Set<string>();
  for (const result of params.results) {
    if (result.channel !== "imessage") {
      continue;
    }
    const guid =
      typeof result.meta?.imessageMessageGuid === "string"
        ? result.meta.imessageMessageGuid.trim()
        : "";
    const visibleText = result.meta?.imessageVisibleText;
    if (!guid || /^\d+$/.test(guid) || seen.has(guid) || typeof visibleText !== "string") {
      continue;
    }
    seen.add(guid);
    deliveries.push({ guid, visibleText });
  }
  const visiblePrompt = deliveries.map((delivery) => delivery.visibleText).join("\n");
  if (
    !visibleApprovalBindingMatches(visiblePrompt, params.binding, { requireReactionHint: true })
  ) {
    if (params.results.some((result) => result.channel === "imessage")) {
      reportApprovalBindingCorrelationMismatch(params.binding);
    }
    return [];
  }
  return deliveries.map((delivery) => delivery.guid);
}

export async function registerIMessageApprovalReactionTargetForDeliveredPayload(params: {
  accountId: string;
  target: { channel: string; to: string };
  payload: ReplyPayload;
  results: readonly OutboundDeliveryResult[];
  ttlMs?: number;
}): Promise<boolean> {
  if (params.target.channel.trim().toLowerCase() !== "imessage") {
    return false;
  }
  const binding = readApprovalReactionDeliveredBinding({
    payload: params.payload,
    channelDataKey: IMESSAGE_APPROVAL_DELIVERY_BINDING_KEY,
    requireApprovalSlug: true,
    trimApprovalId: true,
  }) as IMessageApprovalDeliveryBinding | null;
  if (!binding) {
    return false;
  }
  const conversation = buildIMessageApprovalConversationKeyForTarget(params.target.to);
  if (!conversation) {
    return false;
  }
  const registrations = listDeliveredIMessageApprovalGuids({
    binding,
    results: params.results,
  }).map((messageId) =>
    registerIMessageApprovalReactionTarget({
      accountId: params.accountId,
      conversation,
      messageId,
      approvalId: binding.approvalId,
      approvalKind: binding.approvalKind,
      allowedDecisions: binding.allowedDecisions,
      ttlMs: params.ttlMs,
    }),
  );
  return (await Promise.all(registrations)).some(Boolean);
}

export async function unregisterIMessageApprovalReactionTarget(params: {
  accountId: string;
  conversation: IMessageApprovalConversationKey;
  messageId: string;
}): Promise<void> {
  const keys = enumerateApprovalTargetKeys(params);
  await Promise.all([
    ...keys.map((key) => imessageApprovalReactionTargets.delete(key)),
    deleteIMessageApprovalReactionPollTargets(keys),
  ]);
}

function formatCanonicalApprovalTerminalState(approval: ApprovalResolveResult["approval"]): string {
  const decision =
    approval.status === "allowed" || approval.status === "denied"
      ? ` decision=${approval.decision}`
      : "";
  return `status=${approval.status}${decision} reason=${approval.reason}`;
}

export async function resolveIMessageApprovalReactionTargetWithPersistence(params: {
  accountId: string;
  conversation: IMessageApprovalConversationKey;
  messageId: string;
  reactionKey: string;
}): Promise<IMessageApprovalReactionResolution | null> {
  const keys = enumerateApprovalTargetKeys(params);
  for (const key of keys) {
    const target = resolveTypedApprovalReactionTarget({
      target: await imessageApprovalReactionTargets.lookup(key),
      reactionKey: params.reactionKey,
    });
    if (target) {
      return {
        approvalId: target.approvalId,
        approvalKind: target.approvalKind,
        decision: target.decision,
      };
    }
  }
  return null;
}

type IMessageApprovalReactionEvent = {
  conversation: IMessageApprovalConversationKey;
  messageId: string;
  messageIdCandidates: readonly string[];
  actorHandle: string;
  reactionKey: string;
  action: "added" | "removed";
};

function readApprovalReactionEvent(
  message: IMessagePayload,
  bodyText: string,
): IMessageApprovalReactionEvent | null {
  const reaction = resolveIMessageReactionContext(message, bodyText);
  if (!reaction) {
    return null;
  }
  const reactionKey = reaction.emoji;
  const primary = reaction.targetGuid;
  const actorHandle = resolveIMessageApprovalControlActor(message);
  if (!reactionKey || !primary || !actorHandle) {
    return null;
  }
  const conversation = buildIMessageApprovalConversationKeyForInbound(message, actorHandle);
  if (!normalizeConversationKey(conversation)) {
    return null;
  }
  return {
    conversation,
    messageId: primary,
    messageIdCandidates: reaction.targetGuids ?? [],
    actorHandle,
    reactionKey,
    action: reaction.action,
  };
}

export async function handleIMessageApprovalReaction(params: {
  cfg: OpenClawConfig;
  accountId: string;
  message: IMessagePayload;
  bodyText: string;
  gatewayRuntime?: IMessageApprovalGatewayRuntime;
}): Promise<IMessageApprovalReactionHandleResult> {
  const event = readApprovalReactionEvent(params.message, params.bodyText);
  if (!event) {
    return { handled: false, stopPolling: false };
  }
  if (event.action === "removed") {
    return { handled: false, stopPolling: false };
  }
  let matchedTarget: IMessageApprovalReactionResolution | null = null;
  let matchedMessageId: string | null = null;
  for (const candidate of event.messageIdCandidates) {
    matchedTarget = await resolveIMessageApprovalReactionTargetWithPersistence({
      accountId: params.accountId,
      conversation: event.conversation,
      messageId: candidate,
      reactionKey: event.reactionKey,
    });
    if (matchedTarget) {
      matchedMessageId = candidate;
      break;
    }
  }
  const target = matchedTarget;
  if (!target) {
    return { handled: false, stopPolling: false };
  }

  const settlement = await settleApprovalReaction({
    request: {
      cfg: params.cfg,
      approvalId: target.approvalId,
      approvalKind: target.approvalKind,
      decision: target.decision,
      channel: "imessage",
      accountId: params.accountId,
      senderId: event.actorHandle,
      ...(params.gatewayRuntime ? { gatewayRuntime: params.gatewayRuntime } : {}),
    },
    approvers: getIMessageApprovalApprovers({ cfg: params.cfg, accountId: params.accountId }),
    authorizeActorAction: (input) => imessageApprovalAuth.authorizeActorAction(input),
    loadResolver: loadResolveApprovalOverGateway,
    clearTarget: async () => {
      await Promise.all(
        event.messageIdCandidates.map((candidate) =>
          unregisterIMessageApprovalReactionTarget({
            accountId: params.accountId,
            conversation: event.conversation,
            messageId: candidate,
          }),
        ),
      );
    },
    onResolved: (result) => {
      const outcome = result.applied ? "resolved" : "already resolved";
      logVerbose(
        `imessage: approval reaction ${outcome} id=${target.approvalId} sender=${event.actorHandle} ${formatCanonicalApprovalTerminalState(result.approval)} via messageId=${matchedMessageId ?? event.messageId}`,
      );
    },
    onError: (error) => {
      try {
        getOptionalIMessageRuntime()
          ?.logging.getChildLogger({ plugin: "imessage", feature: "approval-reactions" })
          .warn("approval reaction failed", {
            approvalId: target.approvalId,
            senderId: event.actorHandle,
            error: String(error),
          });
      } catch {}
    },
    logVerboseMessage: logVerbose,
  });
  return { handled: true, stopPolling: settlement !== "denied" };
}
