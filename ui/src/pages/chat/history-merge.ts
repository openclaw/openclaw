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
import type {
  ChatLinkDisplay,
  ChatRowDisplayFacts,
  ChatSessionLinkConfirmation,
} from "../../lib/chat/row-display-facts.ts";
import {
  resolveUiSelectedSessionAgentId,
  resolveUiConversationIdentity,
} from "../../lib/sessions/session-key.ts";
import type { ChatHistoryCursor } from "./chat-history-pagination.ts";
import { matchesCompactionOperation } from "./chat-progress.ts";
import { reconcileChatReasoning, type ChatReasoningHost } from "./chat-reasoning.ts";
import {
  persistedMessageEntryId,
  transcriptMessageSourceKey,
} from "./chat-thread-item-identity.ts";
import { persistedSteerTargetRunId } from "./stream-causal-boundary.ts";
import type { CompactionStatus, ProviderPolicyNotice } from "./tool-stream-contract.ts";

type ChatSessionLinkIndex = {
  references: Map<
    string,
    {
      links: Map<string, ChatLinkDisplay>;
      sessionKey?: string;
      lookupReference?: string;
    }
  >;
  sessions: Map<string, Set<string>>;
  lookups: Map<string, Set<string>>;
  confirmations?: {
    references: Map<string, string | null>;
    sessions: Map<string, string | null>;
    lookups: Map<string, string | null>;
  };
};

const chatSessionProjections = new WeakMap<
  object,
  {
    projection?: SessionProjectionState;
    runId?: string;
    displayMessages?: ReadonlyMap<string, string>;
    displayLinks?: Map<string, ChatRowDisplayFacts>;
    displayLinkIndex?: ChatSessionLinkIndex;
  }
>();
// Display ownership outlives active-state cleanup. It is not the foreground
// terminal fence: an unowned final cannot suppress authoritative active rows.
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
    chatHistoryCursor?: ChatHistoryCursor;
    chatSubmissions?: ApplicationChatSubmissions;
    currentSessionId?: string | null;
    chatDisplayedLeafEntryId?: string | null;
    compactionStatus?: CompactionStatus | null;
    compactionClearTimer?: number | null;
    providerPolicyNotice?: ProviderPolicyNotice | null;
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

function readChatSubmissionBatch(owner: ChatSessionProjectionOwner, scope: SessionProjectionScope) {
  const submissions = owner.chatSubmissions;
  if (!submissions) {
    return undefined;
  }
  const sessionKey = scope.sessionKey ?? owner.sessionKey;
  const client = owner.client;
  const handoff = submissions.readInitial(sessionKey, client ?? null, scope.sessionId);
  // The pane captures one client and delivery key for the synchronous receipt batch.
  const key = chatOutboxDeliveryKey(owner, {
    sessionKey,
    agentId: scope.agentId ?? resolveUiSelectedSessionAgentId(owner),
  });
  const deliveredInScope = (runId: string) => {
    const entry = submissions.readDelivered(key + runId, client ?? owner);
    return entry?.kind === "delivered" &&
      (!entry.sessionId || !scope.sessionId || entry.sessionId === scope.sessionId)
      ? entry
      : undefined;
  };
  const retire = (runId: string, awaitTranscriptReceipt = false) => {
    const entry = deliveredInScope(runId);
    if (entry && !(awaitTranscriptReceipt && persistedSteerTargetRunId(entry.message))) {
      entry.pending = false;
    }
  };
  return {
    initial: handoff,
    accept: (runIds: ReadonlySet<string>, awaitTranscriptReceipt = false) => {
      runIds.forEach((runId) => retire(runId, awaitTranscriptReceipt));
      if (handoff && runIds.has(handoff.pendingRunId)) {
        retireInitialChatSubmission(handoff);
      }
    },
    ownsPendingSteer: (identity: SessionMessageIdentity | null) => {
      const runId = identity?.idempotencyKey?.replace(/:user$/u, "");
      const entry = runId ? deliveredInScope(runId) : undefined;
      return Boolean(
        identity?.role === "user" &&
        !identity.isImported &&
        identity.id === null &&
        identity.sequence === null &&
        entry?.pending &&
        persistedSteerTargetRunId(entry.message),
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
      if (!receipt && !identity.isImported && delivered && !delivered.pending) {
        return undefined;
      }
      if (!handoff || identity.isImported || runId !== handoff.pendingRunId) {
        return message;
      }
      // Cached bytes for this retained submission are not a receipt. Omit
      // that snapshot copy; the pane admits the recorded local owner through
      // sendPending, preserving provenance even with sender/reply metadata.
      if (!receipt) {
        return undefined;
      }
      retireInitialChatSubmission(handoff);
      return message;
    },
  };
}

function admitRetainedSteerProjection(
  owner: ChatSessionProjectionOwner,
  projection: SessionProjectionState,
): SessionProjectionState {
  const submissions = readChatSubmissionBatch(owner, projection.scope);
  let next = projection;
  for (const entry of projection.entries) {
    const runId = entry.identity?.sendId ?? entry.identity?.runId;
    if (!entry.pending && runId && submissions?.ownsPendingSteer(entry.identity)) {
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

/** Every live, pending, terminal, and history path must identify the same pane and branch. */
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

/** One pane owns its shared-reducer projection; split panes never share live state. */
export function getChatSessionProjection(
  owner: ChatSessionProjectionOwner,
  scope: SessionProjectionScope = readChatSessionProjectionScope(owner),
): SessionProjectionState {
  const current = chatSessionProjections.get(owner)?.projection;
  const scopeChanged = current !== undefined && chatProjectionScopeChanged(current.scope, scope);
  if (scopeChanged) {
    // A scoped read can precede a history request. Only its accepted publication
    // switches the displayed transcript; a stale response cannot clear the pane.
    return createSessionProjection(scope);
  }
  if (!current) {
    const projection = admitRetainedSteerProjection(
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
  // Learning a durable session or leaf binds this pane without reclassifying
  // reducer-owned live entries, pending sends, or active runs as history.
  const scopedProjection = bindsScope
    ? { ...current, scope: { ...current.scope, ...scope } }
    : current;
  if (scopedProjection !== current) {
    publishChatSessionProjection(owner, scopedProjection);
  }
  return scopedProjection;
}

export function getChatRunProjection(owner: object, runId: string) {
  return chatSessionProjections.get(owner)?.projection?.runs[runId];
}

export function getChatRunOwner(owner: object): string | undefined {
  return chatSessionProjections.get(owner)?.runId;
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

export function readChatSessionLinkDisplay(owner: object, messageId: string) {
  const current = chatSessionProjections.get(owner);
  if (!current?.projection) {
    return undefined;
  }
  if (!current.displayMessages) {
    const messages = new Map<string, string>();
    for (const message of current.projection.messages) {
      const key = transcriptMessageSourceKey(message);
      if (key) {
        messages.set(key, key);
        const id = persistedMessageEntryId(message);
        if (id) {
          messages.set(`id:${id}`, key);
        }
      }
    }
    current.displayMessages = messages;
  }
  const key = current.displayMessages.get(messageId);
  return {
    scope: current.projection.scope,
    loaded: key !== undefined,
    facts: key ? current.displayLinks?.get(key) : undefined,
  };
}

function moveChatLinkIndexGroup(
  groups: Map<string, Set<string>>,
  reference: string,
  previous: string | undefined,
  next: string | undefined,
): void {
  if (previous === next) {
    return;
  }
  if (previous) {
    const group = groups.get(previous);
    group?.delete(reference);
    if (group?.size === 0) {
      groups.delete(previous);
    }
  }
  if (next) {
    const group = groups.get(next) ?? new Set<string>();
    group.add(reference);
    groups.set(next, group);
  }
}

function indexChatSessionLink(
  index: ChatSessionLinkIndex,
  reference: string,
  messageId: string,
  value: ChatLinkDisplay | undefined,
): void {
  let entry = index.references.get(reference);
  if (entry?.links.get(messageId) === value) {
    return;
  }
  index.confirmations?.references.delete(reference);
  if (entry?.sessionKey) {
    index.confirmations?.sessions.delete(entry.sessionKey);
  }
  if (entry?.lookupReference) {
    index.confirmations?.lookups.delete(entry.lookupReference);
  }
  if (value) {
    if (!entry) {
      entry = { links: new Map() };
      index.references.set(reference, entry);
    }
    entry.links.set(messageId, value);
  } else if (entry) {
    entry.links.delete(messageId);
    if (entry.links.size === 0) {
      moveChatLinkIndexGroup(index.sessions, reference, entry.sessionKey, undefined);
      moveChatLinkIndexGroup(index.lookups, reference, entry.lookupReference, undefined);
      index.references.delete(reference);
    }
  }
}

function clearChatSessionLinkIndex(index: ChatSessionLinkIndex | undefined): void {
  index?.references.clear();
  index?.sessions.clear();
  index?.lookups.clear();
  index?.confirmations?.references.clear();
  index?.confirmations?.sessions.clear();
  index?.confirmations?.lookups.clear();
}

export function writeChatSessionLinkDisplay(
  owner: object,
  messageId: string,
  links: NonNullable<ChatRowDisplayFacts["links"]>,
): void {
  const current = chatSessionProjections.get(owner);
  const key = current?.displayMessages?.get(messageId);
  if (!current || !key) {
    return;
  }
  const sessionLinks = Object.fromEntries(
    Object.entries(links).filter(([key]) => key.startsWith("session:")),
  );
  if (!current.displayLinks?.has(key) && Object.keys(sessionLinks).length === 0) {
    return;
  }
  const previous = current.displayLinks?.get(key)?.links;
  const index = (current.displayLinkIndex ??= {
    references: new Map(),
    sessions: new Map(),
    lookups: new Map(),
  });
  for (const reference of new Set([...Object.keys(previous ?? {}), ...Object.keys(sessionLinks)])) {
    indexChatSessionLink(index, reference, key, sessionLinks[reference]);
  }
  current.displayLinks ??= new Map();
  current.displayLinks.set(key, { links: sessionLinks });
}

export function confirmChatSessionLinks(
  owner: object,
  confirmation: ChatSessionLinkConfirmation,
  confirm: (link: ChatLinkDisplay) => void,
): void {
  const index = chatSessionProjections.get(owner)?.displayLinkIndex;
  if (!index) {
    return;
  }
  const { reference, title, sessionKey, lookupReference } = confirmation;
  if (!index.confirmations) {
    index.confirmations = {
      references: new Map(),
      sessions: new Map(),
      lookups: new Map(),
    };
    queueMicrotask(() => {
      delete index.confirmations;
    });
  }
  const pending = index.confirmations;
  const sameReference = new Set([reference]);
  if (lookupReference && pending.lookups.get(lookupReference) !== title) {
    pending.lookups.set(lookupReference, title);
    for (const key of index.lookups.get(lookupReference) ?? []) {
      sameReference.add(key);
    }
  }
  const references = new Set(sameReference);
  if (sessionKey && pending.sessions.get(sessionKey) !== title) {
    pending.sessions.set(sessionKey, title);
    for (const key of index.sessions.get(sessionKey) ?? []) {
      references.add(key);
    }
  }
  for (const key of references) {
    const entry = index.references.get(key);
    if (!entry) {
      continue;
    }
    if (sameReference.has(key)) {
      moveChatLinkIndexGroup(index.sessions, key, entry.sessionKey, sessionKey);
      moveChatLinkIndexGroup(index.lookups, key, entry.lookupReference, lookupReference);
      entry.sessionKey = sessionKey;
      entry.lookupReference = lookupReference;
    }
    if (pending.references.get(key) === title) {
      continue;
    }
    pending.references.set(key, title);
    for (const link of entry.links.values()) {
      confirm(link);
    }
  }
}

export function clearChatSessionLinkDisplay(owner: object): void {
  const current = chatSessionProjections.get(owner);
  current?.displayLinks?.clear();
  clearChatSessionLinkIndex(current?.displayLinkIndex);
  if (current) {
    delete current.displayLinks;
    delete current.displayLinkIndex;
    current.displayMessages = new Map();
  }
}

/** The only mutation boundary for the reducer and its rendered message array. */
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
    // A leaf advance can still contain the same reply; never retain private display across sessions.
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
    }
    // Appending the completed marker advances the active leaf. Retain its live
    // identity through that refresh, but never carry it into another session or branch.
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
  const displayLinks = current?.displayLinks;
  const displayLinkIndex = current?.displayLinkIndex;
  if (displayLinks && previous?.messages !== projection.messages) {
    const messages = new Set(projection.messages.map(transcriptMessageSourceKey));
    for (const id of displayLinks.keys()) {
      if (!messages.has(id)) {
        if (displayLinkIndex) {
          for (const key of Object.keys(displayLinks.get(id)?.links ?? {})) {
            indexChatSessionLink(displayLinkIndex, key, id, undefined);
          }
        }
        displayLinks.delete(id);
      }
    }
  }
  if (
    previous &&
    chatProjectionScopeChanged(previous.scope, projection.scope, [
      "sessionKey",
      "sessionId",
      "agentId",
      "lifecycleRevision",
    ])
  ) {
    displayLinks?.clear();
    clearChatSessionLinkIndex(displayLinkIndex);
  }
  chatSessionProjections.set(owner, {
    projection,
    runId: retainedRunId,
    displayLinks,
    displayLinkIndex,
    displayMessages:
      previous?.messages === projection.messages ? current?.displayMessages : undefined,
  });
  reconcileChatReasoning(owner, projection, current?.projection?.messages);
  // Run-only transitions share the transcript array. Preserve their ownership
  // updates above without traversing or republishing every displayed row.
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

/** A retired connection cannot lend private command text or pairing credentials to its replacement's history. */
export function retireChatPrivateDisplay(owner: ChatSessionProjectionOwner): void {
  clearChatSessionLinkDisplay(owner);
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

/** Publish one exact live transcript order without dropping reducer-owned entry identity. */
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
  // Classify raw predecessor relationships once, then restore each existing
  // occurrence's live/pending provenance without changing presentation order.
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
  const projection: SessionProjectionState = {
    ...current,
    scope: { ...current.scope, ...scope },
    entries,
    messages: acceptedMessages,
  };
  publishChatSessionProjection(owner, projection);
  return projection;
}

// History arrays are replaced, never mutated; index each once, not per scroll render.
const userIdentities = new WeakMap<
  readonly unknown[],
  { userIds: Set<string>; sendKeys: Set<string>; steerSendKeys: Set<string> }
>();

/** Custody is separate from history; dispatched steers retain their live display. */
export function selectChatInputDisplay(
  messages: readonly unknown[],
  queue: readonly ChatQueueItem[],
  inputs: ChatPendingInputsPage["items"],
) {
  let identities = userIdentities.get(messages);
  if (!identities) {
    identities = { userIds: new Set(), sendKeys: new Set(), steerSendKeys: new Set() };
    for (const message of messages) {
      const identity = readSessionMessageIdentity(message);
      if (identity?.role === "user") {
        if (identity.id) {
          identities.userIds.add(identity.id);
        }
        if (identity.idempotencyKey) {
          identities.sendKeys.add(identity.idempotencyKey);
          if (persistedSteerTargetRunId(message)) {
            identities.steerSendKeys.add(identity.idempotencyKey);
          }
        }
      }
    }
    userIdentities.set(messages, identities);
  }
  const { userIds, sendKeys, steerSendKeys } = identities;
  const accepted = new Set(inputs.map((input) => input.runId));
  const retainedSteer = (runId: string | undefined) =>
    Boolean(runId && (steerSendKeys.has(runId) || steerSendKeys.has(`${runId}:user`)));
  const unseenInputs = inputs.filter(
    (input) => !userIds.has(input.id) && !retainedSteer(input.runId),
  );
  return {
    queue: queue.filter(
      (item) =>
        !item.sendRunId ||
        (!accepted.has(item.sendRunId) &&
          !sendKeys.has(item.sendRunId) &&
          !sendKeys.has(`${item.sendRunId}:user`)),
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

/** A custody or consumption receipt retires only an uncommitted local user source. */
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
  retireChatSubmissionDisplay(owner, acceptedRunIds, { awaitTranscriptReceipt: true });
  // Deferred custody supersedes optimistic steering; acceptance alone does not.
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

/** Canonical custody retires local display ownership even outside the loaded history page. */
export function retireChatSubmissionDisplay(
  owner: ChatSessionProjectionOwner,
  acceptedRunIds: ReadonlySet<string>,
  options: { awaitTranscriptReceipt?: boolean } = {},
): void {
  const scope = readChatSessionProjectionScope(owner, {
    agentId: resolveUiSelectedSessionAgentId(owner),
  });
  const submissions = readChatSubmissionBatch(owner, scope);
  submissions?.accept(acceptedRunIds, options.awaitTranscriptReceipt);
  if (acceptedRunIds.size) {
    const projection = getChatSessionProjection(owner, scope);
    const retired = retirePendingUserEntries(
      projection,
      acceptedRunIds,
      options.awaitTranscriptReceipt,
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
): SessionProjectionState {
  const entries = projection.entries.filter(
    (entry) =>
      !(
        entry.pending &&
        entry.identity?.role === "user" &&
        !(awaitTranscriptReceipt && persistedSteerTargetRunId(entry.message)) &&
        entry.identity.id === null &&
        entry.identity.sequence === null &&
        acceptedRunIds.has(entry.pendingRunId ?? "")
      ),
  );
  return entries.length === projection.entries.length
    ? projection
    : { ...projection, entries, messages: entries.map((entry) => entry.message) };
}

export function shouldDisplayChatSubmission(
  submission: RetainedChatSubmission,
  receipt: SessionMessageIdentity | null,
): boolean {
  // A local copy suppresses display; only a durable receipt retires ownership.
  if (receipt && (receipt.id !== null || receipt.sequence !== null)) {
    if (submission.kind === "initial") {
      retireInitialChatSubmission(submission);
    } else {
      submission.pending = false;
    }
  }
  return submission.pending && !receipt;
}

/** A retained submission has display ownership only until its own user receipt or custody. */
export function admitChatSubmission(
  owner: ChatSessionProjectionOwner,
  pendingInputs: ChatPendingInputsPage["items"] | undefined,
  submission: RetainedChatSubmission | null | undefined = owner.chatSubmissions?.readInitial(
    owner.sessionKey,
    owner.client ?? null,
    owner.currentSessionId,
  ),
): boolean {
  // A pane can receive custody before the sender hands off its local display.
  if (
    submission &&
    (pendingInputs?.some(
      (input) =>
        input.runId === submission.pendingRunId &&
        (input.queued ||
          !(submission.kind === "delivered" && persistedSteerTargetRunId(submission.message))),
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

/** Publish the reducer and rendered transcript together; no caller maintains a second copy. */
export function reduceChatSessionProjection(
  owner: ChatSessionProjectionOwner,
  event: SessionProjectionEvent,
  options: {
    scope?: SessionProjectionScope;
    runActive?: boolean;
  } = {},
): SessionProjectionState {
  const scope = options.scope ?? readChatSessionProjectionScope(owner);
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
    projection = admitRetainedSteerProjection(owner, projection);
  }
  if (event.type === "sessionReset" && projection !== current) {
    submissions?.accept(
      new Set(
        current.entries.flatMap((entry) =>
          entry.pendingRunId && persistedSteerTargetRunId(entry.message)
            ? [entry.pendingRunId]
            : [],
        ),
      ),
    );
    owner.chatReasoning = null;
    delete owner.chatHistoryCursor;
    resetCompactionProjection(owner);
    owner.providerPolicyNotice = null;
  }
  // Without a transcript anchor this is best-effort display chronology, assuming
  // comparable browser/Gateway clocks. Never assign a sequence or reorder canonical
  // rows; older or untimestamped history stays ahead until authoritative adoption.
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
  publishChatSessionProjection(owner, projection);
  return projection;
}
