import {
  createSessionProjection,
  readSessionMessageIdentity,
  reduceSessionProjection,
  type SessionMessageIdentity,
  type SessionProjectionEvent,
  type SessionMessageEnvelope,
  type SessionProjectionEntry,
  type SessionProjectionScope,
  type SessionProjectionState,
} from "@openclaw/gateway-client/browser";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  ChatInputReceipts,
  ChatPendingInputsPage,
} from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import {
  type ApplicationChatSubmissions,
  type RetainedChatSubmission,
  retireInitialChatSubmission,
} from "../../app/chat-submissions.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { findChatSubmissionMessage } from "../../lib/chat/history-message-identity.ts";
import { chatOutboxDeliveryKey, type ChatComposerScope } from "../../lib/chat/outbox-store.ts";
import {
  removePrivateChatDisplay,
  retainPrivateChatEntries,
} from "../../lib/chat/private-command-display.ts";
import {
  resolveUiSelectedSessionAgentId,
  resolveUiConversationIdentity,
  resolveStoredUiConversationIdentity,
  uiConversationMatches,
} from "../../lib/sessions/session-key.ts";
import { settleChatFailureEvidence } from "./chat-failure-evidence.ts";
import type { ChatHistoryCursor } from "./chat-history-pagination.ts";
import { matchesCompactionOperation } from "./chat-progress.ts";
import { reconcileChatReasoning, type ChatReasoningHost } from "./chat-reasoning.ts";
import { isPendingSendMessage, transcriptMessageSourceKey } from "./chat-thread-item-identity.ts";
import { steerTargetRunId } from "./stream-causal-boundary.ts";
import type {
  ChatContextHandoff,
  CompactionStatus,
  ProviderPolicyNotice,
} from "./tool-stream-contract.ts";

const chatSessionProjections = new WeakMap<
  object,
  {
    projection?: SessionProjectionState;
    runId?: string;
  }
>();
const CHAT_PROJECTION_SCOPE_KEYS = [
  "sessionKey",
  "sessionId",
  "agentId",
  "lifecycleRevision",
  "activeLeafEntryId",
] as const;

type ChatSessionProjectionOwner = ChatComposerScope &
  ChatReasoningHost & {
    sessionKey: string;
    chatMessages: unknown[];
    chatRunId?: string | null;
    chatHistoryCursor?: ChatHistoryCursor;
    chatSubmissions?: ApplicationChatSubmissions;
    currentSessionId?: string | null;
    chatDisplayedLeafEntryId?: string | null;
    compactionStatus?: CompactionStatus | null;
    compactionClearTimer?: number | null;
    providerPolicyNotice?: ProviderPolicyNotice | null;
    chatContextHandoff?: ChatContextHandoff | null;
  };

function resetCompactionProjection(owner: ChatSessionProjectionOwner): void {
  if (owner.compactionClearTimer != null) {
    clearTimeout(owner.compactionClearTimer);
    owner.compactionClearTimer = null;
  }
  owner.compactionStatus = null;
}

type ChatSessionProjectionScopeOptions = Omit<SessionProjectionScope, "sessionId"> & {
  sessionId?: string | null;
};

function isInitialSubmissionReceipt(
  submission: RetainedChatSubmission | null | undefined,
  identity: SessionMessageIdentity | null,
): boolean {
  return (
    submission?.kind === "initial" &&
    identity?.role === "user" &&
    !identity.isImported &&
    (identity.id !== null || identity.sequence !== null) &&
    (identity.idempotencyKey === submission.pendingRunId ||
      identity.idempotencyKey === `${submission.pendingRunId}:user`)
  );
}

export function awaitsSteerTranscript(message: unknown): boolean {
  return isPendingSendMessage(message) || Boolean(steerTargetRunId(message));
}

function readChatSubmissionBatch(owner: ChatSessionProjectionOwner, scope: SessionProjectionScope) {
  const submissions = owner.chatSubmissions;
  if (!submissions) {
    return undefined;
  }
  const sessionKey = scope.sessionKey ?? owner.sessionKey;
  const client = owner.client;
  const handoff = submissions.readInitial(sessionKey, client ?? null, scope.sessionId);
  // Custody uses stored addresses; the entry's live target is checked below.
  const key = chatOutboxDeliveryKey(
    owner,
    resolveStoredUiConversationIdentity(
      owner,
      sessionKey,
      scope.agentId ?? resolveUiSelectedSessionAgentId(owner),
    ),
  );
  const deliveredInScope = (runId: string) => {
    const entry = submissions.readDelivered(key + runId, client ?? owner);
    return entry?.kind === "delivered" &&
      uiConversationMatches(owner, sessionKey, entry.sessionKey, entry.agentId, scope.agentId) &&
      (!entry.sessionId || !scope.sessionId || entry.sessionId === scope.sessionId)
      ? entry
      : undefined;
  };
  const retire = (runId: string, awaitTranscriptReceipt = false) => {
    const entry = deliveredInScope(runId);
    if (entry && !(awaitTranscriptReceipt && awaitsSteerTranscript(entry.message))) {
      entry.pending = false;
    }
  };
  return {
    initial: handoff,
    activeRunId: owner.chatRunId,
    deliveredInScope,
    accept: (runIds: ReadonlySet<string>, awaitTranscriptReceipt = false) => {
      runIds.forEach((runId) => retire(runId, awaitTranscriptReceipt));
      if (handoff && runIds.has(handoff.pendingRunId)) {
        retireInitialChatSubmission(handoff);
      }
    },
    ownsPendingSubmission: (identity: SessionMessageIdentity | null) => {
      const runId = identity?.idempotencyKey?.replace(/:user$/u, "");
      const entry = runId ? deliveredInScope(runId) : undefined;
      return Boolean(
        identity?.role === "user" &&
        !identity.isImported &&
        identity.id === null &&
        identity.sequence === null &&
        entry?.pending,
      );
    },
    receive: (message: unknown, identity: SessionMessageIdentity | null, persisted = false) => {
      const runId = identity?.idempotencyKey?.replace(/:user$/u, "");
      if (handoff && isInitialSubmissionReceipt(handoff, identity)) {
        if (runId) {
          retire(runId);
        }
        retireInitialChatSubmission(handoff);
        return message;
      }
      if (identity?.role !== "user" || !runId) {
        return message;
      }
      const receipt = persisted || identity.id !== null || identity.sequence !== null;
      if (receipt) {
        retire(runId);
      }
      const delivered = deliveredInScope(runId);
      if (!receipt && !identity.isImported && (delivered || isPendingSendMessage(message))) {
        return delivered?.pending ? delivered.message : undefined;
      }
      if (!handoff || identity.isImported || runId !== handoff.pendingRunId) {
        return message;
      }
      if (!receipt) {
        return undefined;
      }
      retireInitialChatSubmission(handoff);
      return message;
    },
  };
}

export function chatInputSuccessors<T extends object>(
  order: readonly string[],
  current: ReadonlyMap<string, T>,
  identityFor: (item: T) => SessionMessageIdentity | null,
  isPending: (key: string) => boolean,
) {
  const observed = new Set(order);
  const inputPositions = new Map<string, number>();
  const runPositions = new Map<string, number>();
  const candidates: { key: string; index: number; saved: boolean; targetRunId?: string }[] = [];
  const onlyPending = order.every(isPending);
  let tailStart = -1;
  for (const [key, item] of current) {
    if (observed.has(key) && !isPending(key)) {
      tailStart = candidates.length;
    }
    const identity = identityFor(item);
    if (!identity || identity.isImported) {
      continue;
    }
    const index = inputPositions.size;
    if (identity.role === "assistant" && identity.runId && !runPositions.has(identity.runId)) {
      runPositions.set(identity.runId, index);
    }
    if (identity.role !== "user") {
      continue;
    }
    inputPositions.set(key, index);
    if (identity.runId) {
      runPositions.set(identity.runId, index + 1);
    }
    const saved = identity.id !== null || identity.sequence !== null;
    const targetRunId = saved && "message" in item ? steerTargetRunId(item.message) : undefined;
    if (targetRunId && !runPositions.has(targetRunId)) {
      runPositions.set(targetRunId, index);
    }
    if (saved || (!observed.has(key) && identity.sendId)) {
      candidates.push({ key, index, saved, targetRunId });
    }
  }
  return (key: string, targetRunId?: string, afterKey?: string | null) => {
    const position = order.indexOf(key);
    if (position < 0) {
      return undefined;
    }
    let target = targetRunId ? runPositions.get(targetRunId) : undefined;
    if (target === undefined && afterKey) {
      const after = inputPositions.get(afterKey);
      if (after !== undefined) {
        target = after + 1;
      }
    }
    const next = order
      .slice(position + 1)
      .find((candidate) => (inputPositions.get(candidate) ?? -1) >= (target ?? 0));
    if (next) {
      const pending = isPending(next) && current.get(next);
      if (
        target === undefined ||
        (pending && "message" in pending && steerTargetRunId(pending.message) === targetRunId)
      ) {
        return next;
      }
    }
    const handoff = !current.has(key);
    const anchored = tailStart >= 0 && (handoff || targetRunId !== undefined);
    const limit = next ? inputPositions.get(next) : undefined;
    return (
      candidates.find((candidate, index) => {
        if (targetRunId && candidate.targetRunId === targetRunId) {
          return false;
        }
        if (target !== undefined) {
          return candidate.index >= target && (limit === undefined || candidate.index < limit);
        }
        return (
          !observed.has(candidate.key) &&
          index >= tailStart &&
          (anchored || (handoff && (onlyPending || !candidate.saved)))
        );
      })?.key ?? next
    );
  };
}

function retainChatInputOrder(
  previous: SessionProjectionState,
  projection: SessionProjectionState,
  submissions: ReturnType<typeof readChatSubmissionBatch>,
  incomingId?: string,
): SessionProjectionState {
  if (!projection.entries.some((entry) => entry.pending && awaitsSteerTranscript(entry.message))) {
    return projection;
  }
  const position = incomingId ? submissions?.deliveredInScope(incomingId)?.requestOrder : undefined;
  if (incomingId && position === undefined) {
    return projection;
  }
  const inputs = new Map<string, SessionProjectionEntry>();
  for (const entry of projection.entries) {
    const key = transcriptMessageSourceKey(entry.message);
    if (key) {
      inputs.set(key, entry);
    }
  }
  const history = previous.entries.length ? previous.entries : projection.entries;
  const order = history.flatMap((entry) => transcriptMessageSourceKey(entry.message) ?? []);
  if (position) {
    const key = `send:${incomingId}`;
    if (order.includes(key)) {
      return projection;
    }
    const later = order.findIndex((candidate) => {
      const sendId = inputs.get(candidate)?.identity?.sendId;
      const other = sendId && submissions?.deliveredInScope(sendId)?.requestOrder;
      return other && other.sequence > position.sequence;
    });
    order.splice(later < 0 ? order.length : later, 0, key);
  }
  const followingChatInput = chatInputSuccessors(
    order,
    inputs,
    (entry) => entry.identity,
    (key) => inputs.get(key)?.pending === true,
  );
  let entries: SessionProjectionEntry[] | undefined;
  for (const key of order.toReversed()) {
    const entry = inputs.get(key);
    if (!entry?.pending || !awaitsSteerTranscript(entry.message)) {
      continue;
    }
    const targetRunId = steerTargetRunId(entry.message);
    const incoming = entry.pendingRunId === incomingId;
    const retained =
      !targetRunId && entry.pendingRunId
        ? submissions?.deliveredInScope(entry.pendingRunId)
        : undefined;
    const afterKey = incoming ? position?.afterKey : retained?.requestOrder?.afterKey;
    const after = afterKey && inputs.get(afterKey);
    const active = submissions?.activeRunId ?? undefined;
    let placement = targetRunId;
    if (incoming && retained) {
      const prompt = active ? inputs.get(`send:${active}`) : undefined;
      const timestamp = asNullableRecord(prompt?.message)?.timestamp;
      if (
        !prompt?.live &&
        typeof timestamp === "number" &&
        timestamp < retained.message.timestamp
      ) {
        placement = active;
      } else if (after) {
        placement = steerTargetRunId(after.message) ?? after.identity?.runId ?? undefined;
      }
    }
    let next = followingChatInput(key, placement, incoming ? afterKey : undefined);
    if (
      !next &&
      active &&
      retained?.pending &&
      retained.message["__openclaw"].state === undefined
    ) {
      next = `send:${active}`;
    }
    const anchor = next && inputs.get(next);
    if (!anchor) {
      continue;
    }
    const current = entries ?? projection.entries;
    const before = current.indexOf(anchor);
    if (!targetRunId && after && current.indexOf(after) >= before) {
      continue;
    }
    const from = current.indexOf(entry);
    if (from > before) {
      entries ??= projection.entries.slice();
      entries.splice(from, 1);
      entries.splice(before, 0, entry);
    }
  }
  return entries
    ? { ...projection, entries, messages: entries.map((entry) => entry.message) }
    : projection;
}

function admitRetainedSubmissionProjection(
  owner: ChatSessionProjectionOwner,
  projection: SessionProjectionState,
): SessionProjectionState {
  const submissions = readChatSubmissionBatch(owner, projection.scope);
  let next = projection;
  for (const entry of projection.entries) {
    const runId = entry.identity?.sendId ?? entry.identity?.runId;
    if (!entry.pending && runId && submissions?.ownsPendingSubmission(entry.identity)) {
      next = reduceSessionProjection(next, {
        type: "sendPending",
        runId,
        message: entry.message,
        scope: projection.scope,
      });
    }
  }
  return next;
}

export function readChatSessionProjectionScope(
  owner: ChatSessionProjectionOwner,
  options: ChatSessionProjectionScopeOptions = {},
): SessionProjectionScope {
  const sessionId = Object.hasOwn(options, "sessionId")
    ? options.sessionId
    : owner.currentSessionId;
  return {
    sessionKey: resolveUiConversationIdentity(owner, options.sessionKey ?? owner.sessionKey)
      .sessionKey,
    ...(options.agentId ? { agentId: options.agentId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(options.lifecycleRevision !== undefined
      ? { lifecycleRevision: options.lifecycleRevision }
      : {}),
    ...(Object.hasOwn(options, "activeLeafEntryId") ||
    Object.hasOwn(owner, "chatDisplayedLeafEntryId")
      ? {
          activeLeafEntryId: Object.hasOwn(options, "activeLeafEntryId")
            ? (options.activeLeafEntryId ?? null)
            : (owner.chatDisplayedLeafEntryId ?? null),
        }
      : {}),
  };
}

function chatProjectionScopeChanged(
  previous: SessionProjectionScope,
  scope: SessionProjectionScope,
  keys: readonly (keyof SessionProjectionScope)[] = CHAT_PROJECTION_SCOPE_KEYS,
) {
  return keys.some(
    (key) =>
      Object.hasOwn(scope, key) && previous[key] !== undefined && previous[key] !== scope[key],
  );
}

export function getChatSessionProjection(
  owner: ChatSessionProjectionOwner,
  scope: SessionProjectionScope = readChatSessionProjectionScope(owner),
): SessionProjectionState {
  const current = chatSessionProjections.get(owner)?.projection;
  const scopeChanged = current !== undefined && chatProjectionScopeChanged(current.scope, scope);
  if (scopeChanged) {
    const leafOnlyChange =
      current.scope.sessionKey === scope.sessionKey &&
      current.scope.sessionId === scope.sessionId &&
      (current.scope.agentId === undefined ||
        scope.agentId === undefined ||
        current.scope.agentId === scope.agentId) &&
      current.scope.lifecycleRevision === scope.lifecycleRevision;
    const cardIndex = leafOnlyChange
      ? current.entries.findLastIndex(
          (entry) => entry.live && isLocalPresentationMessage(entry.message),
        )
      : -1;
    if (cardIndex < 0) {
      return createSessionProjection(scope);
    }
    const retained: SessionProjectionEntry[] = [];
    for (const entry of current.entries.slice(0, cardIndex + 1)) {
      if (entry.pending) {
        continue;
      }
      retained.push(
        isLocalPresentationMessage(entry.message) || !entry.live
          ? entry
          : { ...entry, live: false },
      );
    }
    return {
      ...createSessionProjection(scope),
      entries: retained,
      messages: retained.map((entry) => entry.message),
    };
  }
  if (!current) {
    const projection = admitRetainedSubmissionProjection(
      owner,
      createSessionProjection(scope, owner.chatMessages),
    );
    publishChatSessionProjection(owner, projection);
    return projection;
  }

  const bindsScope = CHAT_PROJECTION_SCOPE_KEYS.some(
    (key) =>
      Object.hasOwn(scope, key) && current.scope[key] === undefined && scope[key] !== undefined,
  );
  const scopedProjection = bindsScope
    ? { ...current, scope: { ...current.scope, ...scope } }
    : current;
  if (scopedProjection !== current) {
    publishChatSessionProjection(owner, scopedProjection);
  }
  return scopedProjection;
}

export function advanceProjectedInputLeaf(
  owner: ChatSessionProjectionOwner,
  entryId: string,
): boolean {
  const current = chatSessionProjections.get(owner);
  const projection = current?.projection;
  const input = projection?.entries.at(-1);
  if (
    !current ||
    !projection ||
    input?.pending ||
    input?.identity?.id !== entryId ||
    input.message !== owner.chatMessages.at(-1)
  ) {
    return false;
  }
  current.projection = {
    ...projection,
    scope: { ...projection.scope, activeLeafEntryId: entryId },
  };
  owner.chatDisplayedLeafEntryId = entryId;
  return true;
}

export function getChatRunProjection(owner: object, runId: string) {
  return chatSessionProjections.get(owner)?.projection?.runs[runId];
}

export function getChatRunOwner(owner: object): string | undefined {
  return chatSessionProjections.get(owner)?.runId;
}

export function setActiveChatRun(owner: ChatSessionProjectionOwner, runId: string): void {
  if (owner.chatRunId === runId) {
    return;
  }
  owner.chatRunId = runId;
  const current = chatSessionProjections.get(owner)?.projection;
  if (!current || !owner.chatSubmissions) {
    return;
  }
  const submissions = readChatSubmissionBatch(owner, current.scope);
  let entries: SessionProjectionEntry[] | undefined;
  for (const [index, entry] of current.entries.entries()) {
    const id = entry.pendingRunId;
    if (!entry.pending || !id || id === runId || !isPendingSendMessage(entry.message)) {
      continue;
    }
    const submission = submissions?.deliveredInScope(id);
    if (!submission?.pending || !submission.requestOrder || submission.requestOrder.targetRunId) {
      continue;
    }
    entries ??= current.entries.slice();
    if (submission.message["__openclaw"].state !== "sending") {
      continue;
    }
    submission.requestOrder.targetRunId = runId;
    const message = submission.message;
    submission.message = {
      ...message,
      __openclaw: { ...message["__openclaw"], steerTargetRunId: runId },
    };
    entries[index] = { ...entry, message: submission.message };
  }
  if (entries) {
    const projection = { ...current, entries, messages: entries.map((entry) => entry.message) };
    publishChatSessionProjection(owner, retainChatInputOrder(current, projection, submissions));
  }
}

export function setChatRunOwner(
  owner: object & ChatReasoningHost,
  runId: string | undefined,
): void {
  if (runId && owner.chatReasoning?.runId !== runId) {
    owner.chatReasoning = null;
  }
  const current = chatSessionProjections.get(owner);
  chatSessionProjections.set(owner, {
    ...current,
    runId,
  });
}

export function publishChatSessionProjection(
  owner: ChatSessionProjectionOwner,
  incomingProjection: SessionProjectionState,
  retainPrivateDisplay = true,
): void {
  let projection = incomingProjection;
  const current = chatSessionProjections.get(owner);
  const previous = current?.projection;
  if (
    retainPrivateDisplay &&
    previous &&
    previous.messages !== projection.messages &&
    !chatProjectionScopeChanged(previous.scope, projection.scope, [
      "sessionKey",
      "sessionId",
      "agentId",
      "lifecycleRevision",
    ])
  ) {
    const entries = retainPrivateChatEntries(previous.entries, projection.entries);
    if (entries !== projection.entries) {
      projection = { ...projection, entries, messages: entries.map((entry) => entry.message) };
    }
  }
  const runId = current?.runId;
  const previousScope = current?.projection?.scope;
  const scopeChanged = previousScope && chatProjectionScopeChanged(previousScope, projection.scope);
  if (scopeChanged) {
    const status = owner.compactionStatus;
    const sessionChanged = chatProjectionScopeChanged(previousScope, projection.scope, [
      "sessionKey",
      "sessionId",
      "agentId",
    ]);
    if (sessionChanged) {
      owner.chatReasoning = null;
      owner.providerPolicyNotice = null;
      owner.chatContextHandoff = null;
    }
    if (
      sessionChanged ||
      !status ||
      !projection.messages.some((message) => matchesCompactionOperation(message, status))
    ) {
      resetCompactionProjection(owner);
    }
  }
  const retainedRunId =
    runId && Object.hasOwn(projection.runs, runId) && !scopeChanged ? runId : undefined;
  chatSessionProjections.set(owner, {
    projection,
    runId: retainedRunId,
  });
  reconcileChatReasoning(owner, projection, current?.projection?.messages);
  if (current?.projection?.messages === projection.messages) {
    return;
  }
  if (
    owner.chatMessages.length !== projection.messages.length ||
    owner.chatMessages.some((message, index) => message !== projection.messages[index])
  ) {
    owner.chatMessages = [...projection.messages];
  }
}

export function retireChatPrivateDisplay(owner: ChatSessionProjectionOwner): void {
  const projection = getChatSessionProjection(owner);
  const retireEntry = (entry: SessionProjectionEntry): SessionProjectionEntry => {
    const message = removePrivateChatDisplay(entry.message);
    return message === entry.message ? entry : { ...entry, message };
  };
  const entries = projection.entries.map(retireEntry);
  const runs = Object.fromEntries(
    Object.entries(projection.runs).map(([runId, run]) => {
      const message = removePrivateChatDisplay(run.message);
      const terminal = run.inferredSnapshotTerminal;
      const entry = terminal ? retireEntry(terminal.entry) : undefined;
      return [
        runId,
        message === run.message && entry === terminal?.entry
          ? run
          : {
              ...run,
              message,
              ...(terminal && entry ? { inferredSnapshotTerminal: { ...terminal, entry } } : {}),
            },
      ];
    }),
  );
  publishChatSessionProjection(
    owner,
    { ...projection, entries, messages: entries.map((entry) => entry.message), runs },
    false,
  );
}

export function publishChatSessionProjectionMessages(
  owner: ChatSessionProjectionOwner,
  messages: readonly unknown[],
  options: {
    event?: SessionProjectionEvent;
    scope?: SessionProjectionScope;
  } = {},
): SessionProjectionState {
  const scope = options.scope ?? readChatSessionProjectionScope(owner);
  const base = getChatSessionProjection(owner, scope);
  const current = options.event ? reduceSessionProjection(base, { ...options.event, scope }) : base;
  const eventMessage = options.event?.type === "messagePersisted" ? options.event.message : null;
  const currentMessages = new Set(current.messages);
  const supersededMessages = new Set(
    base.messages.filter((message) => !currentMessages.has(message)),
  );
  const eventAccepted = eventMessage === null || currentMessages.has(eventMessage);
  const acceptedMessages: unknown[] = [];
  let eventPublished = false;
  for (let message of messages) {
    if (supersededMessages.has(message)) {
      if (eventMessage === null) {
        continue;
      }
      message = eventMessage;
    }
    if (message === eventMessage) {
      if (!eventAccepted || eventPublished) {
        continue;
      }
      eventPublished = true;
    }
    acceptedMessages.push(message);
  }
  const occurrences = new Map<unknown, SessionProjectionEntry[]>();
  for (const entry of current.entries.toReversed()) {
    const queue = occurrences.get(entry.message);
    if (queue) {
      queue.push(entry);
    } else {
      occurrences.set(entry.message, [entry]);
    }
  }
  const entries = createSessionProjection(scope, acceptedMessages).entries.map(
    (entry) => occurrences.get(entry.message)?.pop() ?? entry,
  );
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry && !entry.live && isLocalPresentationMessage(entry.message)) {
      entries[index] = { ...entry, live: true };
    }
  }
  const projection: SessionProjectionState = {
    ...current,
    scope: { ...current.scope, ...scope },
    entries,
    messages: acceptedMessages,
  };
  publishChatSessionProjection(owner, projection);
  return projection;
}

function isLocalPresentationMessage(message: unknown): boolean {
  return asNullableRecord(asNullableRecord(message)?.["__openclaw"])?.localPresentation === true;
}

function retainLocalPresentationEntryOrder(
  previous: SessionProjectionState,
  projection: SessionProjectionState,
  anchorSource?: SessionProjectionState,
): SessionProjectionState {
  let entries = projection.entries;
  let changed = false;
  for (const cardEntry of projection.entries) {
    if (!isLocalPresentationMessage(cardEntry.message)) {
      continue;
    }
    const cardId = readSessionMessageIdentity(cardEntry.message)?.id;
    if (cardId === undefined) {
      continue;
    }
    const previousIndex = previous.entries.findIndex(
      (entry) => readSessionMessageIdentity(entry.message)?.id === cardId,
    );
    if (previousIndex < 0) {
      continue;
    }
    const walkEntries = anchorSource?.entries ?? previous.entries;
    const walkFrom =
      anchorSource === undefined
        ? previousIndex
        : walkEntries.findIndex(
            (entry) => readSessionMessageIdentity(entry.message)?.id === cardId,
          );
    let anchorSequence: number | null = null;
    for (let index = walkFrom - 1; index >= 0; index -= 1) {
      const priorEntry = walkEntries[index];
      let sequence = priorEntry?.identity?.sequence;
      if (sequence === undefined || sequence === null) {
        const sendKey = priorEntry?.identity?.idempotencyKey;
        if (sendKey) {
          const confirmed = projection.entries.find(
            (entry) =>
              entry.identity?.idempotencyKey === sendKey &&
              entry.identity?.sequence !== undefined &&
              entry.identity?.sequence !== null,
          );
          sequence = confirmed?.identity?.sequence;
        }
      }
      if (sequence !== undefined && sequence !== null) {
        anchorSequence = sequence;
        break;
      }
    }
    const withoutCard = entries.filter(
      (entry) =>
        !(
          isLocalPresentationMessage(entry.message) &&
          readSessionMessageIdentity(entry.message)?.id === cardId
        ),
    );
    const found = withoutCard.findIndex((entry) => {
      const sequence = entry.identity?.sequence;
      if (sequence === undefined || sequence === null) {
        return false;
      }
      return anchorSequence === null || sequence > anchorSequence;
    });
    if (found < 0 && anchorSequence === null) {
      continue;
    }
    let at = found;
    if (found < 0) {
      const afterCard = new Set(previous.entries.slice(previousIndex + 1));
      const firstPendingAfter = withoutCard.findIndex(
        (entry) => entry.pending && afterCard.has(entry),
      );
      at = firstPendingAfter < 0 ? withoutCard.length : firstPendingAfter;
    }
    const beforeCard = new Set(previous.entries.slice(0, previousIndex));
    let pendingFloor = 0;
    for (const [index, entry] of withoutCard.entries()) {
      if (entry.pending && beforeCard.has(entry)) {
        pendingFloor = index + 1;
      }
    }
    if (at < pendingFloor) {
      at = pendingFloor;
    }
    const next = [...withoutCard.slice(0, at), cardEntry, ...withoutCard.slice(at)];
    if (next.length === entries.length && next.every((entry, index) => entry === entries[index])) {
      continue;
    }
    entries = next;
    changed = true;
  }
  return changed
    ? { ...projection, entries, messages: entries.map((entry) => entry.message) }
    : projection;
}

const userIdentities = new WeakMap<
  readonly unknown[],
  { userIds: Set<string>; sends: Map<string, unknown> }
>();

export function selectChatInputDisplay(
  messages: readonly unknown[],
  queue: readonly ChatQueueItem[],
  inputs: ChatPendingInputsPage["items"],
  replaceSending?: (message: unknown, input: ChatPendingInputsPage["items"][number]) => boolean,
) {
  let identities = userIdentities.get(messages);
  if (!identities) {
    identities = { userIds: new Set(), sends: new Map() };
    for (const message of messages) {
      const identity = readSessionMessageIdentity(message);
      if (identity?.role === "user") {
        if (identity.id) {
          identities.userIds.add(identity.id);
        }
        if (identity.idempotencyKey) {
          identities.sends.set(identity.idempotencyKey, message);
        }
      }
    }
    userIdentities.set(messages, identities);
  }
  const { userIds, sends } = identities;
  const accepted = new Set(inputs.map((input) => input.runId));
  let remaining = messages.length;
  const unseenInputs = inputs.filter((input) => {
    if (userIds.has(input.id)) {
      return false;
    }
    const local = input.runId && (sends.get(input.runId) ?? sends.get(`${input.runId}:user`));
    if (!local || !awaitsSteerTranscript(local)) {
      return true;
    }
    if (!replaceSending?.(local, input)) {
      return false;
    }
    remaining--;
    return true;
  });
  return {
    hasHistory: remaining > 0,
    queue: queue.filter(
      (item) =>
        !item.sendRunId ||
        (!accepted.has(item.sendRunId) &&
          !sends.has(item.sendRunId) &&
          !sends.has(`${item.sendRunId}:user`)),
    ),
    pendingInputs: unseenInputs.filter(
      (input) =>
        (!input.queued || input.steerNow) && asNullableRecord(input.message)?.display !== false,
    ),
    queuedInputs: unseenInputs.filter(
      (input) =>
        input.queued && !input.steerNow && asNullableRecord(input.message)?.display !== false,
    ),
  };
}

export function reconcileChatInputCustody(
  owner: ChatSessionProjectionOwner,
  page: ChatPendingInputsPage | undefined,
  receipts: ChatInputReceipts = [],
) {
  const acceptedRunIds = new Set(
    [...(page?.items ?? []), ...receipts]
      .map((item) => item.runId)
      .filter((runId) => typeof runId === "string"),
  );
  retireChatSubmissionDisplay(owner, acceptedRunIds, {
    awaitTranscriptReceipt: true,
    receipts,
  });
  const retiredDisplayRunIds = new Set(
    [
      ...(page?.items ?? [])
        .filter((input) => input.state !== "queued" || input.queued)
        .map((input) => input.runId),
      ...receipts
        .filter((receipt) => receipt.state === "pending" && (receipt.cancelled || receipt.queued))
        .map((receipt) => receipt.runId),
    ].filter((runId) => typeof runId === "string"),
  );
  retireChatSubmissionDisplay(owner, retiredDisplayRunIds);
  return {
    acceptedRunIds,
    page: page ?? { items: [], total: 0 },
  };
}

export function clearConsumedSendStatus(submission: RetainedChatSubmission | undefined): void {
  if (submission?.kind !== "delivered" || !submission.pending) {
    return;
  }
  const pending = submission.message["__openclaw"];
  if (pending?.kind === "pending-send" && pending.state) {
    const { state: _state, ...metadata } = pending;
    submission.message = { ...submission.message, __openclaw: metadata };
  }
}

export function retireChatSubmissionDisplay(
  owner: ChatSessionProjectionOwner,
  acceptedRunIds: ReadonlySet<string>,
  options: {
    awaitTranscriptReceipt?: boolean;
    receipts?: ChatInputReceipts;
  } = {},
): void {
  const scope = readChatSessionProjectionScope(owner, {
    agentId: resolveUiSelectedSessionAgentId(owner),
  });
  const submissions = readChatSubmissionBatch(owner, scope);
  for (const receipt of options.receipts ?? []) {
    if (receipt.state === "consumed") {
      clearConsumedSendStatus(submissions?.deliveredInScope(receipt.runId));
    }
  }
  submissions?.accept(acceptedRunIds, options.awaitTranscriptReceipt);
  if (acceptedRunIds.size) {
    const projection = getChatSessionProjection(owner, scope);
    const retired = retirePendingUserEntries(
      projection,
      acceptedRunIds,
      options.awaitTranscriptReceipt,
      submissions?.deliveredInScope,
    );
    if (retired !== projection) {
      publishChatSessionProjection(owner, retired);
    }
  }
}

function retirePendingUserEntries(
  projection: SessionProjectionState,
  acceptedRunIds: ReadonlySet<string>,
  awaitTranscriptReceipt = false,
  deliveredInScope?: NonNullable<ReturnType<typeof readChatSubmissionBatch>>["deliveredInScope"],
): SessionProjectionState {
  let changed = false;
  const entries = projection.entries.flatMap((entry) => {
    if (
      !entry.pending ||
      entry.identity?.role !== "user" ||
      entry.identity.id !== null ||
      entry.identity.sequence !== null ||
      !acceptedRunIds.has(entry.pendingRunId ?? "")
    ) {
      return entry;
    }
    if (awaitTranscriptReceipt) {
      const submission = entry.pendingRunId && deliveredInScope?.(entry.pendingRunId);
      if (submission && submission.pending && submission.message !== entry.message) {
        changed = true;
        return { ...entry, message: submission.message };
      }
      if (awaitsSteerTranscript(entry.message)) {
        return entry;
      }
    }
    changed = true;
    return [];
  });
  return changed
    ? { ...projection, entries, messages: entries.map((entry) => entry.message) }
    : projection;
}

export function shouldDisplayChatSubmission(
  submission: RetainedChatSubmission,
  receipt: SessionMessageIdentity | null,
): boolean {
  if (receipt && (receipt.id !== null || receipt.sequence !== null)) {
    if (submission.kind === "initial") {
      retireInitialChatSubmission(submission);
    } else {
      submission.pending = false;
    }
  }
  return submission.pending && !receipt;
}

export function admitChatSubmission(
  owner: ChatSessionProjectionOwner,
  pendingInputs: ChatPendingInputsPage["items"] | undefined,
  submission: RetainedChatSubmission | null | undefined = owner.chatSubmissions?.readInitial(
    owner.sessionKey,
    owner.client ?? null,
    owner.currentSessionId,
  ),
): boolean {
  if (
    submission &&
    (pendingInputs?.some(
      (input) =>
        input.runId === submission.pendingRunId &&
        (input.state !== "queued" ||
          input.queued ||
          !(submission.kind === "delivered" && awaitsSteerTranscript(submission.message))),
    ) ||
      (submission.kind === "initial" &&
        owner.chatMessages.some((message) =>
          isInitialSubmissionReceipt(submission, readSessionMessageIdentity(message)),
        )))
  ) {
    if (submission.kind === "initial") {
      retireInitialChatSubmission(submission);
    } else {
      submission.pending = false;
    }
  }
  if (
    !submission?.pending ||
    (submission.kind === "delivered" &&
      (!owner.chatSubmissions ||
        !shouldDisplayChatSubmission(
          submission,
          findChatSubmissionMessage(owner.chatMessages, submission.pendingRunId, true),
        )))
  ) {
    return false;
  }
  const scope = readChatSessionProjectionScope(owner, {
    sessionKey: submission.sessionKey,
    ...(submission.kind === "delivered" ? { agentId: submission.agentId } : {}),
  });
  const previousMessages = owner.chatMessages;
  reduceChatSessionProjection(
    owner,
    { type: "sendPending", runId: submission.pendingRunId, message: submission.message },
    { scope },
  );
  return owner.chatMessages !== previousMessages;
}

export function reduceChatSessionProjection(
  owner: ChatSessionProjectionOwner,
  event: SessionProjectionEvent,
  options: {
    scope?: SessionProjectionScope;
    runActive?: boolean;
  } = {},
): SessionProjectionState {
  const scope = options.scope ?? readChatSessionProjectionScope(owner);
  const preCarryoverProjection = chatSessionProjections.get(owner)?.projection;
  const current = getChatSessionProjection(owner, scope);
  const submissions = readChatSubmissionBatch(owner, scope);
  const handoff = submissions?.initial;
  const initialRunId = handoff?.pending ? handoff.pendingRunId : undefined;
  const initialMessage = handoff?.pending ? handoff.message : null;
  const receive = (message: unknown, envelope?: SessionMessageEnvelope) =>
    submissions
      ? submissions.receive(
          message,
          readSessionMessageIdentity(message, envelope),
          Boolean(envelope),
        )
      : message;
  const preparedEvent =
    event.type === "messagePersisted" && submissions
      ? { ...event, message: receive(event.message, event.envelope ?? event) }
      : event.type === "snapshotLoaded" && submissions
        ? {
            ...event,
            messages: event.messages
              .map((message) => receive(message))
              .filter((message) => message !== undefined),
          }
        : event;
  let projection =
    initialRunId && handoff && !handoff.pending
      ? retirePendingUserEntries(current, new Set([initialRunId]))
      : current;
  if (event.type === "snapshotLoaded" && handoff?.pending && options.runActive !== false) {
    projection = reduceSessionProjection(projection, {
      type: "sendPending",
      runId: handoff.pendingRunId,
      message: handoff.message,
      scope,
    });
  }
  projection = reduceSessionProjection(projection, { ...preparedEvent, scope });
  if (event.type === "snapshotLoaded") {
    projection = retainChatInputOrder(
      current,
      admitRetainedSubmissionProjection(owner, projection),
      submissions,
    );
    projection = retainLocalPresentationEntryOrder(
      current,
      projection,
      preCarryoverProjection !== undefined && preCarryoverProjection !== current
        ? preCarryoverProjection
        : undefined,
    );
  } else if (event.type === "sendPending" && event.runId && isPendingSendMessage(event.message)) {
    projection = retainChatInputOrder(current, projection, submissions, event.runId);
  }
  if (event.type === "sessionReset" && projection !== current) {
    submissions?.accept(
      new Set(
        current.entries.flatMap((entry) =>
          entry.pendingRunId && awaitsSteerTranscript(entry.message) ? [entry.pendingRunId] : [],
        ),
      ),
    );
    owner.chatReasoning = null;
    delete owner.chatHistoryCursor;
    resetCompactionProjection(owner);
    owner.providerPolicyNotice = null;
    owner.chatContextHandoff = null;
  }
  const initialIndex = initialRunId
    ? projection.entries.findIndex((entry) => entry.pending && entry.pendingRunId === initialRunId)
    : -1;
  const initial = projection.entries[initialIndex];
  if (handoff && initialMessage && initial && initialIndex > 0) {
    const outputIndex = projection.entries.findIndex((entry, index) => {
      const message = asNullableRecord(entry.message);
      return (
        index < initialIndex &&
        message?.role !== "user" &&
        typeof message?.timestamp === "number" &&
        message.timestamp >= initialMessage.timestamp
      );
    });
    if (outputIndex >= 0) {
      const entries = projection.entries.toSpliced(initialIndex, 1);
      entries.splice(outputIndex, 0, initial);
      projection = { ...projection, entries, messages: entries.map((entry) => entry.message) };
    }
  }
  if (
    projection.messages !== current.messages &&
    (preparedEvent.type === "snapshotLoaded" || preparedEvent.type === "messagePersisted")
  ) {
    settleChatFailureEvidence(
      owner,
      scope.sessionKey ?? owner.sessionKey,
      scope.agentId,
      projection.entries,
      preparedEvent,
    );
  }
  publishChatSessionProjection(owner, projection);
  return projection;
}
