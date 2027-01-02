import type { ChannelApprovalKind } from "openclaw/plugin-sdk/approval-handler-runtime";
import {
  createApprovalReactionTargetStore,
  listApprovalReactionBindings,
} from "openclaw/plugin-sdk/approval-reaction-runtime";
import type { ExecApprovalReplyDecision } from "openclaw/plugin-sdk/approval-reply-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { isApprovalNotFoundError } from "openclaw/plugin-sdk/error-runtime";
import { createLazyRuntimeSurface } from "openclaw/plugin-sdk/lazy-runtime";
import { asDateTimestampMs } from "openclaw/plugin-sdk/number-runtime";
import { createPluginStateErrorReporter } from "openclaw/plugin-sdk/plugin-state-runtime";
import { getIMessageApprovalApprovers, imessageApprovalAuth } from "./approval-auth.js";
import type { IMessageApprovalGatewayRuntime } from "./approval-gateway-types.js";
import {
  buildIMessageApprovalConversationKeyForInbound,
  enumerateApprovalTargetKeys,
  normalizeConversationKey,
  resolveIMessageApprovalControlActor,
  type IMessageApprovalConversationKey,
} from "./approval-target-keys.js";
import { normalizeIMessageGuid } from "./message-guid.js";
import type { IMessagePayload, IMessagePoll } from "./monitor/types.js";
import { getOptionalIMessageRuntime } from "./runtime.js";
import { normalizeIMessageHandle } from "./targets.js";

const TARGET_NAMESPACE = "imessage.approval-polls";
const TOMBSTONE_NAMESPACE = "imessage.approval-poll-tombstones";
const MAX_ENTRIES = 1000;
const DEFAULT_TARGET_TTL_MS = 24 * 60 * 60 * 1000;
const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const APPROVAL_DECISIONS = new Set<ExecApprovalReplyDecision>([
  "allow-once",
  "allow-always",
  "deny",
]);

type IMessageApprovalPollTarget = {
  approvalId: string;
  approvalKind: ChannelApprovalKind;
  optionDecisions: ReadonlyArray<readonly [string, ExecApprovalReplyDecision]>;
};

type IMessageApprovalPollTombstone = { approvalId: string };

const loadResolveApprovalOverGateway = createLazyRuntimeSurface(
  () => import("openclaw/plugin-sdk/approval-gateway-runtime"),
  (runtime) => runtime.resolveApprovalOverGateway,
);

const reportPersistentError = createPluginStateErrorReporter(
  getOptionalIMessageRuntime,
  "imessage",
  "approval-poll-state",
  "iMessage persistent approval poll state failed",
);

function readPersistedTarget(value: unknown): IMessageApprovalPollTarget | null {
  const target = value as Partial<IMessageApprovalPollTarget> | undefined;
  if (
    !target ||
    typeof target.approvalId !== "string" ||
    (target.approvalKind !== "exec" &&
      target.approvalKind !== "plugin" &&
      target.approvalKind !== "system-agent") ||
    !Array.isArray(target.optionDecisions)
  ) {
    return null;
  }
  const optionDecisions = target.optionDecisions.flatMap((pair) => {
    if (!Array.isArray(pair) || pair.length !== 2) {
      return [];
    }
    const [optionId, decision] = pair as [unknown, unknown];
    if (typeof optionId !== "string" || typeof decision !== "string") {
      return [];
    }
    return APPROVAL_DECISIONS.has(decision as ExecApprovalReplyDecision)
      ? [[optionId, decision as ExecApprovalReplyDecision] as const]
      : [];
  });
  return optionDecisions.length > 0
    ? { approvalId: target.approvalId, approvalKind: target.approvalKind, optionDecisions }
    : null;
}

const pollTargets = createApprovalReactionTargetStore<IMessageApprovalPollTarget>({
  namespace: TARGET_NAMESPACE,
  maxEntries: MAX_ENTRIES,
  defaultTtlMs: DEFAULT_TARGET_TTL_MS,
  openStore: (params) => getOptionalIMessageRuntime()?.state.openKeyedStoreV2(params),
  logPersistentError: reportPersistentError,
  readPersistedTarget,
});

const pollTombstones = createApprovalReactionTargetStore<IMessageApprovalPollTombstone>({
  namespace: TOMBSTONE_NAMESPACE,
  maxEntries: MAX_ENTRIES,
  defaultTtlMs: TOMBSTONE_TTL_MS,
  openStore: (params) => getOptionalIMessageRuntime()?.state.openKeyedStoreV2(params),
  logPersistentError: reportPersistentError,
  readPersistedTarget: (value) => {
    const approvalId = (value as { approvalId?: unknown } | undefined)?.approvalId;
    return typeof approvalId === "string" ? { approvalId } : null;
  },
});

export function buildApprovalPollOptions(params: {
  allowedDecisions: readonly ExecApprovalReplyDecision[];
}): Array<{ decision: ExecApprovalReplyDecision; text: string }> {
  return listApprovalReactionBindings(params).map((binding) => ({
    decision: binding.decision,
    text: `${binding.emoji} ${binding.label}`,
  }));
}

export function mapSentPollOptionsToDecisions(params: {
  requested: ReadonlyArray<{ decision: ExecApprovalReplyDecision; text: string }>;
  sent: ReadonlyArray<{ id: string; text: string }>;
}): Array<readonly [string, ExecApprovalReplyDecision]> {
  if (params.sent.length !== params.requested.length) {
    return [];
  }
  const byText = new Map(params.requested.map((option) => [option.text.trim(), option.decision]));
  const seenIds = new Set<string>();
  const seenDecisions = new Set<ExecApprovalReplyDecision>();
  const mapped: Array<readonly [string, ExecApprovalReplyDecision]> = [];
  for (const option of params.sent) {
    const id = option.id.trim();
    const decision = byText.get(option.text.trim());
    if (!id || !decision || seenIds.has(id) || seenDecisions.has(decision)) {
      return [];
    }
    seenIds.add(id);
    seenDecisions.add(decision);
    mapped.push([id, decision]);
  }
  return seenDecisions.size === params.requested.length ? mapped : [];
}

async function registerIMessageApprovalPollTarget(params: {
  accountId: string;
  conversation: IMessageApprovalConversationKey;
  pollGuid?: string;
  approvalId: string;
  approvalKind: ChannelApprovalKind;
  optionDecisions: ReadonlyArray<readonly [string, ExecApprovalReplyDecision]>;
  expiresAtMs: number;
}): Promise<boolean> {
  const accountId = params.accountId.trim();
  const approvalId = params.approvalId.trim();
  const expiresAtMs = asDateTimestampMs(params.expiresAtMs);
  const ttlMs = expiresAtMs === undefined ? undefined : expiresAtMs - Date.now();
  if (
    !accountId ||
    !approvalId ||
    !params.pollGuid?.trim() ||
    params.optionDecisions.length === 0 ||
    ttlMs === undefined ||
    ttlMs <= 0
  ) {
    return false;
  }
  const keys = enumeratePollTargetKeys({
    accountId,
    conversation: params.conversation,
    pollGuid: params.pollGuid,
  });
  if (keys.length === 0) {
    return false;
  }
  const tombstoneKeys = enumeratePollTargetKeys({
    accountId,
    conversation: params.conversation,
    pollGuid: params.pollGuid,
    optionIds: params.optionDecisions.map(([optionId]) => optionId),
  });
  const target: IMessageApprovalPollTarget = {
    approvalId,
    approvalKind: params.approvalKind,
    optionDecisions: params.optionDecisions,
  };
  await Promise.all([
    ...[buildPollPromptKey(params.pollGuid), ...keys].map((key) =>
      pollTargets.register(key, target, { ttlMs }),
    ),
    ...tombstoneKeys.map((key) =>
      pollTombstones.register(key, { approvalId }, { ttlMs: TOMBSTONE_TTL_MS }),
    ),
  ]);
  return true;
}

async function unregisterIMessageApprovalPollTarget(params: {
  accountId: string;
  conversation: IMessageApprovalConversationKey;
  pollGuid?: string;
  optionDecisions?: ReadonlyArray<readonly [string, ExecApprovalReplyDecision]>;
  approvalId?: string;
}): Promise<void> {
  const keys = enumeratePollTargetKeys({
    accountId: params.accountId,
    conversation: params.conversation,
    pollGuid: params.pollGuid,
    optionIds: params.optionDecisions?.map(([optionId]) => optionId),
  });
  await Promise.all([
    ...(params.pollGuid?.trim() ? [pollTargets.delete(buildPollPromptKey(params.pollGuid))] : []),
    ...keys.flatMap((key) => [
      pollTargets.delete(key),
      pollTombstones.register(
        key,
        { approvalId: params.approvalId ?? "" },
        { ttlMs: TOMBSTONE_TTL_MS },
      ),
    ]),
  ]);
}

function buildPollPromptKey(pollGuid: string): string {
  return `prompt:guid:${normalizeIMessageGuid(pollGuid).toLowerCase()}`;
}

export async function isPendingIMessageApprovalPoll(pollGuid: string): Promise<boolean> {
  return Boolean(await pollTargets.lookup(buildPollPromptKey(pollGuid)));
}

async function protectApprovalPollUpdate(message: IMessagePayload): Promise<void> {
  const sourceGuid = message.poll?.original_guid?.trim();
  const updateGuid = message.guid?.trim();
  if (!sourceGuid || !updateGuid) {
    return;
  }
  const target = await pollTargets.lookup(buildPollPromptKey(sourceGuid));
  if (target) {
    await pollTargets.register(buildPollPromptKey(updateGuid), target);
  }
}

async function registerIMessageApprovalPollTombstone(params: {
  accountId: string;
  conversation: IMessageApprovalConversationKey;
  pollGuid?: string;
  optionIds?: readonly string[];
  approvalId: string;
}): Promise<boolean> {
  const keys = enumeratePollTargetKeys({
    accountId: params.accountId,
    conversation: params.conversation,
    pollGuid: params.pollGuid,
    optionIds: params.optionIds,
  });
  if (keys.length === 0) {
    return false;
  }
  await Promise.all(
    keys.map((key) =>
      pollTombstones.register(key, { approvalId: params.approvalId }, { ttlMs: TOMBSTONE_TTL_MS }),
    ),
  );
  return true;
}

function enumeratePollTargetKeys(params: {
  accountId: string;
  conversation: IMessageApprovalConversationKey;
  pollGuid?: string;
  optionIds?: readonly string[];
}): string[] {
  const references = [
    ...(params.pollGuid?.trim() ? [`guid:${normalizeIMessageGuid(params.pollGuid)}`] : []),
    ...(params.optionIds ?? []).flatMap((optionId) => {
      const normalized = optionId.trim();
      return normalized ? [`option:${normalized}`] : [];
    }),
  ];
  return [
    ...new Set(
      references.flatMap((messageId) =>
        enumerateApprovalTargetKeys({
          accountId: params.accountId,
          conversation: params.conversation,
          messageId,
        }),
      ),
    ),
  ];
}

type ApprovalPollVoteEvent = {
  conversation: IMessageApprovalConversationKey;
  pollGuid: string;
  actorHandle: string;
  votes: Array<{
    optionId: string;
    participantKey: string;
    selected: boolean;
  }>;
  malformedVotes: boolean;
};

function readPollVoteEvent(message: IMessagePayload): ApprovalPollVoteEvent | null {
  const poll = message.poll as IMessagePoll | null | undefined;
  if (!poll || poll.kind !== "vote") {
    return null;
  }
  const pollGuid = normalizeIMessageGuid(
    (typeof poll.original_guid === "string" && poll.original_guid) ||
      (typeof poll.poll_guid === "string" && poll.poll_guid) ||
      "",
  );
  const actorHandle = resolveIMessageApprovalControlActor(message);
  if (!pollGuid || !actorHandle) {
    return null;
  }
  const rawVotes = Array.isArray(poll.votes) ? poll.votes : poll.vote ? [poll.vote] : [];
  let malformedVotes = false;
  const votes = rawVotes.flatMap((vote) => {
    if (!vote || typeof vote.option_id !== "string") {
      malformedVotes = true;
      return [];
    }
    const optionId = vote.option_id.trim();
    if (!optionId) {
      malformedVotes = true;
      return [];
    }
    return [
      {
        optionId,
        participantKey:
          typeof vote.participant === "string"
            ? normalizeIMessageHandle(vote.participant.trim().replace(/^[ep]:/iu, ""))
            : "",
        selected: vote.event_type === "selected",
      },
    ];
  });
  const conversation = buildIMessageApprovalConversationKeyForInbound(message, actorHandle);
  if (!normalizeConversationKey(conversation)) {
    return null;
  }
  return {
    conversation,
    pollGuid,
    actorHandle,
    votes,
    malformedVotes,
  };
}

async function lookupPollRecord<T>(
  store: { lookup: (key: string) => Promise<T | null> },
  params: {
    accountId: string;
    conversation: IMessageApprovalConversationKey;
    pollGuid: string;
    optionIds: readonly string[];
  },
): Promise<T | null> {
  for (const key of enumeratePollTargetKeys({
    accountId: params.accountId,
    conversation: params.conversation,
    pollGuid: params.pollGuid,
    optionIds: params.optionIds,
  })) {
    const target = await store.lookup(key);
    if (target) {
      return target;
    }
  }
  return null;
}

function logPollVote(
  level: "info" | "warn",
  message: string,
  fields: Record<string, unknown>,
): void {
  try {
    const logger = getOptionalIMessageRuntime()?.logging.getChildLogger({
      plugin: "imessage",
      feature: "approval-polls",
    });
    logger?.[level](message, fields);
  } catch {}
}

export async function maybeResolveIMessageApprovalPollVote(params: {
  cfg: OpenClawConfig;
  accountId: string;
  message: IMessagePayload;
  gatewayRuntime?: IMessageApprovalGatewayRuntime;
}): Promise<boolean> {
  const event = readPollVoteEvent(params.message);
  if (!event) {
    if (params.message.poll?.kind === "created") {
      await protectApprovalPollUpdate(params.message);
    }
    return false;
  }
  const lookupKey = {
    accountId: params.accountId,
    conversation: event.conversation,
    pollGuid: event.pollGuid,
    optionIds: event.votes.map((vote) => vote.optionId),
  };
  const target = await lookupPollRecord(pollTargets, { ...lookupKey, optionIds: [] });
  if (!target) {
    return Boolean(await lookupPollRecord(pollTombstones, lookupKey));
  }

  if (event.malformedVotes) {
    logPollVote("warn", "approval poll vote ignored: malformed complete vote set", {
      approvalId: target.approvalId,
      actorHandle: event.actorHandle,
    });
    return true;
  }
  const directlyAttributedVotes = event.votes.filter(
    (vote) => vote.participantKey === event.actorHandle,
  );
  const participantKeys = new Set(event.votes.map((vote) => vote.participantKey).filter(Boolean));
  const actorVotes =
    directlyAttributedVotes.length > 0
      ? directlyAttributedVotes
      : event.votes.length === 1 || participantKeys.size === 1
        ? event.votes
        : [];
  if (actorVotes.length === 0) {
    logPollVote("warn", "approval poll vote participants did not identify the transport actor", {
      approvalId: target.approvalId,
      actorHandle: event.actorHandle,
    });
    return true;
  }
  const selectedVotes = actorVotes.filter((vote) => vote.selected);
  if (selectedVotes.length === 0) {
    logPollVote("info", "approval poll deselect ignored; first selection decides", {
      approvalId: target.approvalId,
    });
    return true;
  }
  const selectedDecisions = selectedVotes.map((vote) => ({
    optionId: vote.optionId,
    decision: target.optionDecisions.find(([optionId]) => optionId === vote.optionId)?.[1],
  }));
  if (selectedDecisions.some((entry) => !entry.decision)) {
    logPollVote("warn", "approval poll vote ignored: selected option not bound to a decision", {
      approvalId: target.approvalId,
      optionIds: selectedDecisions.map((entry) => entry.optionId),
    });
    return true;
  }
  const decisions = [...new Set(selectedDecisions.map((entry) => entry.decision))];
  if (decisions.length !== 1) {
    logPollVote("warn", "approval poll vote ignored: ambiguous selected decisions", {
      approvalId: target.approvalId,
      decisions,
    });
    return true;
  }
  const decision = decisions[0];
  if (!decision) {
    return true;
  }
  if (getIMessageApprovalApprovers({ cfg: params.cfg, accountId: params.accountId }).length === 0) {
    logPollVote("info", "approval poll vote denied: no explicit approvers configured", {
      approvalId: target.approvalId,
    });
    return true;
  }
  const auth = imessageApprovalAuth.authorizeActorAction({
    cfg: params.cfg,
    accountId: params.accountId,
    senderId: event.actorHandle,
    action: "approve",
    approvalKind: target.approvalKind,
  });
  if (!auth.authorized) {
    logPollVote("info", "approval poll vote denied: sender not an approver", {
      approvalId: target.approvalId,
      actorHandle: event.actorHandle,
    });
    return true;
  }

  const resolveApprovalOverGateway = await loadResolveApprovalOverGateway();
  try {
    const result = await resolveApprovalOverGateway({
      cfg: params.cfg,
      approvalId: target.approvalId,
      approvalKind: target.approvalKind,
      decision,
      channel: "imessage",
      accountId: params.accountId,
      senderId: event.actorHandle,
      ...(params.gatewayRuntime ? { gatewayRuntime: params.gatewayRuntime } : {}),
    });
    await unregisterIMessageApprovalPollTarget({
      ...lookupKey,
      optionDecisions: target.optionDecisions,
      approvalId: target.approvalId,
    });
    logPollVote("info", `approval poll vote ${result.applied ? "resolved" : "already resolved"}`, {
      approvalId: target.approvalId,
      actorHandle: event.actorHandle,
      decision,
    });
    return true;
  } catch (error) {
    if (isApprovalNotFoundError(error)) {
      await unregisterIMessageApprovalPollTarget({
        ...lookupKey,
        optionDecisions: target.optionDecisions,
        approvalId: target.approvalId,
      });
      logPollVote("info", "approval poll vote ignored: approval already gone", {
        approvalId: target.approvalId,
      });
      return true;
    }
    logPollVote("warn", "approval poll vote failed", {
      approvalId: target.approvalId,
      senderId: event.actorHandle,
      error: String(error),
    });
    throw error;
  }
}

export const iMessageApprovalPollTargets = {
  register: registerIMessageApprovalPollTarget,
  unregister: unregisterIMessageApprovalPollTarget,
  registerTombstone: registerIMessageApprovalPollTombstone,
};
