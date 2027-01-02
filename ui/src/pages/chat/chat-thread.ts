import { unwrapToolCallForDisplay } from "../../../../src/agents/tool-display-call.js";
import { messageClientSourcesKey } from "../../../../src/chat/message-client-source.js";
import {
  accumulatedStreamText,
  trimAccumulatedStreamPrefix,
  type ChatItem,
  type MessageGroup,
} from "../../lib/chat/chat-types.ts";
import { stripHeartbeatTokenForDisplay } from "../../lib/chat/heartbeat-display.ts";
import { readChatThreadMessageIdentity } from "../../lib/chat/history-message-identity.ts";
import { extractThinkingCached } from "../../lib/chat/message-extract.ts";
import {
  isStandaloneToolMessageForDisplay,
  normalizeMessage,
} from "../../lib/chat/message-normalizer.ts";
import { resolveMessageVisibleContent } from "../../lib/chat/message-visibility.ts";
import { senderIdentityKey } from "../../lib/chat/sender-label.ts";
import { extractToolCardsCached } from "../../lib/chat/tool-cards.ts";
import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";
import type { InlineCommandDisclosurePolicy } from "./chat-inline-command-presentation.ts";
import {
  messageRecoveryKey,
  type AssistantMessageExpansionState,
} from "./chat-message-recovery.ts";
import { resetWorkingProgress } from "./chat-progress.ts";
import { activeChatReasoning } from "./chat-reasoning.ts";
import type { SystemEventRenderItem } from "./chat-system-event-grouping.ts";
import { buildChatItems, type BuildChatItemsProps } from "./chat-thread-build.ts";
import { collectOwnedCanvasPreviews, stripOwnedCanvasShortcodes } from "./chat-thread-canvas.ts";
import type { ChatItemsFacts } from "./chat-thread-facts.ts";
import type { TranscriptPart, TranscriptProjection } from "./chat-thread-incremental.ts";
import {
  sameChatItemsStructuralInput,
  sameEntries,
  sameFields,
} from "./chat-thread-input-match.ts";
import { sanitizeStreamText } from "./chat-thread-items.ts";
import { carryMovedDisclosures } from "./chat-tool-activity-coalesce.ts";
import { activityDisclosureCalls } from "./components/chat-activity-projection.ts";
import { createTranscriptMemo } from "./components/chat-transcript-memo.ts";
import { getOrCreateSessionCacheValue, setSessionCacheValue } from "./session-cache.ts";
import type { ChatReasoning } from "./tool-stream-contract.ts";

type CachedChatItems = Partial<Pick<TranscriptProjection, "facts" | "parts" | "settled">> & {
  generation: number;
  input: BuildChatItemsProps | null;
  items: ReturnType<typeof buildChatItems>;
  liveStream: {
    index: number;
    onset?: Extract<ChatItem, { kind: "stream" }>;
    identity: string;
    prefix: string | null;
    ownedCanvas: ReturnType<typeof collectOwnedCanvasPreviews>;
  } | null;
};

type RenderChatItem = ReturnType<typeof buildChatItems>[number];

type IncrementalRuntime = Awaited<ReturnType<typeof importIncrementalRuntime>>;
let incrementalRuntime: IncrementalRuntime | undefined;
let incrementalLoading: Promise<unknown> | undefined;

async function importIncrementalRuntime() {
  const { updateChatItems } = await import("./chat-thread-incremental.ts");
  return { updateChatItems };
}

function loadedIncrementalRuntime() {
  incrementalLoading ??= importIncrementalRuntime().then(
    (loaded) => (incrementalRuntime = loaded),
    () => (incrementalLoading = undefined),
  );
  return incrementalRuntime;
}

type ToolCardExpansionState = {
  expanded: Map<string, boolean>;
  initialized: Set<string>;
  explicit: Set<string>;
  calls?: Map<string, string>;
  lastSync?: {
    items: WeakRef<readonly RenderChatItem[]>;
    transcriptItems?: WeakRef<readonly SystemEventRenderItem[]>;
    bubbleMode: boolean;
    isFilteredProjection: boolean;
    autoExpandToolCalls: boolean;
    inlineCommands: InlineCommandDisclosurePolicy | undefined;
  };
};

type ChatItemsProjection = "visible" | "unfiltered";
type CachedChatProjections = Partial<Record<ChatItemsProjection, CachedChatItems>> & {
  initialTurnId: BuildChatItemsProps["initialTurnId"];
};
const chatItemsByPane = new Map<string, Map<string, CachedChatProjections>>();
const chatItemsMetadata = new WeakMap<
  readonly RenderChatItem[],
  {
    generation: number;
    liveStreamIndex: number;
    parts?: readonly TranscriptPart[];
  }
>();
type TrackedLiveReasoning = {
  disclosureId: string;
  runId: string;
  thinking: string;
  receipt?: ChatReasoning["items"][number]["receipt"];
};

const toolCardStateBySession = new Map<string, ToolCardExpansionState>();
const expandedUserMessagesBySession = new Map<string, Map<string, boolean>>();
const reasoningDisclosures = new WeakMap<Map<string, boolean>, Map<string, TrackedLiveReasoning>>();
const expansionMapVersions = new WeakMap<ReadonlyMap<string, unknown>, number>();
const expansionListeners = new WeakMap<ReadonlyMap<string, unknown>, Set<() => void>>();
const explicitToolExpansions = new WeakMap<ReadonlyMap<string, unknown>, Set<string>>();

export function resetChatThreadState(paneId?: string): void {
  if (paneId) {
    chatItemsByPane.delete(paneId);
    return;
  }
  chatItemsByPane.clear();
  resetWorkingProgress();
  toolCardStateBySession.clear();
  expandedUserMessagesBySession.clear();
}

type ReplySource = MessageGroup["replyToMessage"];

function sameReplySource(previous: ReplySource, next: ReplySource): boolean {
  return previous?.key === next?.key && previous?.message === next?.message;
}

function sameMessageGroup(previous: MessageGroup, next: MessageGroup): boolean {
  return (
    sameFields(previous, next, CHAT_ITEM_FIELDS.group) &&
    sameFields(previous.senderSession, next.senderSession, CHAT_ITEM_FIELDS.senderSession) &&
    sameFields(previous.recipientSession, next.recipientSession, CHAT_ITEM_FIELDS.senderSession) &&
    messageClientSourcesKey(previous.sourceClients ?? []) ===
      messageClientSourcesKey(next.sourceClients ?? []) &&
    JSON.stringify(previous.sender) === JSON.stringify(next.sender) &&
    JSON.stringify(previous.replyToSender) === JSON.stringify(next.replyToSender) &&
    sameReplySource(previous.replyToMessage, next.replyToMessage) &&
    sameReplySource(previous.replyTurnSource, next.replyTurnSource) &&
    sameReplySource(previous.replyCurrentSource, next.replyCurrentSource) &&
    sameFields(previous.compaction, next.compaction, CHAT_ITEM_FIELDS.compaction) &&
    previous.messages.length === next.messages.length &&
    previous.messages.every((entry, index) => {
      const candidate = next.messages[index];
      return (
        candidate !== undefined &&
        sameFields(entry, candidate, ["key", "message", "hasVisibleContent"]) &&
        JSON.stringify(entry.replyTarget) === JSON.stringify(candidate.replyTarget)
      );
    })
  );
}

const CHAT_ITEM_FIELDS = {
  stream: ["text", "thinking", "startedAt", "isStreaming", "replyPreviousMessageId", "runId"],
  group: [
    "role",
    "senderLabel",
    "replyPreviousMessageId",
    "replyShared",
    "isStreaming",
    "visibleContent",
    "startsActivityGroup",
    "continuesTurn",
    "runId",
  ],
  message: ["message"],
  notice: [
    "text",
    "label",
    "handoffDetail",
    "handoffMetric",
    "description",
    "failure",
    "files",
    "handoffBoundary",
    "continuationSource",
    "activityBoundary",
    "startsTurn",
    "boundaryId",
    "timestamp",
    "systemEvent",
    "repeatCount",
    "fallbackRunError",
  ],
  compaction: [
    "phase",
    "compactionId",
    "label",
    "tokensBefore",
    "tokensAfter",
    "durationMs",
    "timestamp",
    "runId",
  ],
  divider: ["label", "metric", "description", "timestamp", "systemEvent"],
  question: ["questionId", "startedAt"],
  senderSession: ["sessionKey", "agentId", "label"],
} as const satisfies {
  [K in RenderChatItem["kind"]]?: readonly (keyof Extract<RenderChatItem, { kind: K }>)[];
} & { senderSession: readonly string[] };

function sameChatItem(previous: RenderChatItem, next: RenderChatItem): boolean {
  if (previous.kind !== next.kind || previous.key !== next.key) {
    return false;
  }
  switch (next.kind) {
    case "group":
      return previous.kind === "group" && sameMessageGroup(previous, next);
    case "question":
      return (
        previous.kind === "question" &&
        sameFields(previous, next, CHAT_ITEM_FIELDS.question) &&
        JSON.stringify(previous.recorded) === JSON.stringify(next.recorded)
      );
    case "notice":
      return (
        previous.kind === "notice" &&
        sameFields(previous, next, CHAT_ITEM_FIELDS.notice) &&
        sameFields(previous.modelChange, next.modelChange, ["from", "to"])
      );
    case "stream":
      return (
        previous.kind === "stream" &&
        sameFields(previous, next, CHAT_ITEM_FIELDS.stream) &&
        JSON.stringify(previous.replyToSender) === JSON.stringify(next.replyToSender) &&
        sameReplySource(previous.replyToMessage, next.replyToMessage)
      );
    case "reading-indicator":
      return (
        previous.kind === "reading-indicator" &&
        sameFields(previous, next, ["startedAt", "waitingOn", "runId"]) &&
        previous.request?.askedAt === next.request?.askedAt &&
        previous.request?.runIds.join("\n") === next.request?.runIds.join("\n")
      );
    default:
      return CHAT_ITEM_FIELDS[next.kind].every(
        (field) => Reflect.get(previous, field) === Reflect.get(next, field),
      );
  }
}

function stabilizeChatItems(
  previous: ReturnType<typeof buildChatItems>,
  next: ReturnType<typeof buildChatItems>,
): ReturnType<typeof buildChatItems> {
  if (previous.length === 0 || next.length === 0) {
    return next;
  }
  const previousGroups = new Map<unknown, MessageGroup>();
  for (const item of previous) {
    if (item.kind !== "group") {
      continue;
    }
    if (item.compaction?.compactionId) {
      previousGroups.set(item.compaction.compactionId, item);
    }
    for (const message of item.messages) {
      if (message.message && typeof message.message === "object") {
        previousGroups.set(message.message, item);
      }
      previousGroups.set(message.key, item);
    }
  }
  const nextNaturalGroupKeys = new Set(
    next.filter((item) => item.kind === "group").map((item) => item.key),
  );
  const claimedGroupKeys = new Set<string>();
  const reconciled = next.map((item) => {
    if (item.kind === "group" && item.compaction?.compactionId) {
      const key = previousGroups.get(item.compaction.compactionId)?.key;
      return key && !nextNaturalGroupKeys.has(key) ? { ...item, key } : item;
    }
    if (item.kind !== "group") {
      return item;
    }
    const overlap = new Map<MessageGroup, number>();
    let best: MessageGroup | undefined;
    let most = 0;
    for (const { message, key } of item.messages) {
      const prior =
        (typeof message === "object" && previousGroups.get(message)) || previousGroups.get(key);
      if (
        !prior ||
        claimedGroupKeys.has(prior.key) ||
        !sameFields(prior, item, ["role", "runId", "senderLabel"]) ||
        !sameFields(prior.senderSession, item.senderSession, CHAT_ITEM_FIELDS.senderSession) ||
        messageClientSourcesKey(prior.sourceClients ?? []) !==
          messageClientSourcesKey(item.sourceClients ?? []) ||
        senderIdentityKey(prior.sender) !== senderIdentityKey(item.sender)
      ) {
        continue;
      }
      const count = (overlap.get(prior) ?? 0) + 1;
      overlap.set(prior, count);
      if (count >= most) {
        most = count;
        best = prior;
      }
    }
    if (!best || (best.key !== item.key && nextNaturalGroupKeys.has(best.key))) {
      return item;
    }
    claimedGroupKeys.add(best.key);
    return item.key === best.key ? item : { ...item, key: best.key };
  });
  const previousByKey = new Map(previous.map((item) => [`${item.kind}\u0000${item.key}`, item]));
  const stabilized = reconciled.map((item) => {
    const prior = previousByKey.get(`${item.kind}\u0000${item.key}`);
    return prior && sameChatItem(prior, item) ? prior : item;
  });
  return sameEntries(stabilized, previous) ? previous : stabilized;
}

function liveStreamIdentity(input: BuildChatItemsProps): string {
  return JSON.stringify([input.sessionKey, input.runId ?? null, input.streamStartedAt]);
}

function updateCachedLiveStream(cached: CachedChatItems, input: BuildChatItemsProps): boolean {
  const reasoning = activeChatReasoning(input.reasoning);
  const live = cached.liveStream;
  const item = live?.onset ?? (live ? cached.items[live.index] : undefined);
  if (
    (input.stream === null && !reasoning) ||
    !live ||
    item?.kind !== "stream" ||
    !item.isStreaming ||
    live.identity !== liveStreamIdentity(input)
  ) {
    return false;
  }
  const text = stripOwnedCanvasShortcodes(
    trimAccumulatedStreamPrefix(sanitizeStreamText(input.stream ?? ""), live.prefix),
    item.runId,
    live.ownedCanvas,
  );
  if (!reasoning && (text.length === 0 || stripHeartbeatTokenForDisplay(text).shouldSkip)) {
    return false;
  }
  const next = { ...item, text, thinking: reasoning?.text };
  if (live.onset) {
    cached.items = cached.items.toSpliced(live.index, input.runFinalizing ? 1 : 0, next);
    live.onset = undefined;
    recordChatItemsGeneration(cached);
  } else {
    cached.items[live.index] = next;
  }
  return true;
}

function recordChatItemsGeneration(cached: CachedChatItems) {
  const live = cached.liveStream;
  chatItemsMetadata.set(cached.items, {
    generation: ++cached.generation,
    liveStreamIndex: live && !live.onset ? live.index : -1,
    parts: cached.parts,
  });
}

function scanLiveStreamIndex(items: readonly RenderChatItem[]): number {
  return items.findIndex((item) => item.kind === "stream" && item.isStreaming);
}

export function findLiveStreamIndex(items: readonly RenderChatItem[]): number {
  return chatItemsMetadata.get(items)?.liveStreamIndex ?? scanLiveStreamIndex(items);
}

export function getTranscriptParts(items: readonly RenderChatItem[]) {
  return chatItemsMetadata.get(items)?.parts;
}

export function getChatItemsGeneration(items: readonly RenderChatItem[]): number {
  return chatItemsMetadata.get(items)?.generation ?? 0;
}

export function buildCachedChatItems(
  input: BuildChatItemsProps,
  projection: ChatItemsProjection = "visible",
): ReturnType<typeof buildChatItems> {
  let paneCache = chatItemsByPane.get(input.paneId);
  if (!paneCache) {
    paneCache = new Map();
    chatItemsByPane.set(input.paneId, paneCache);
  }
  const projections = getOrCreateSessionCacheValue(
    paneCache,
    input.sessionKey,
    (): CachedChatProjections => ({
      initialTurnId: input.initialTurnId,
    }),
  );
  if (projections.initialTurnId !== input.initialTurnId) {
    projections.initialTurnId = input.initialTurnId;
    for (const cached of [projections.visible, projections.unfiltered]) {
      if (cached) {
        cached.input = null;
      }
    }
  }
  const cached = (projections[projection] ??= {
    generation: 0,
    input: null,
    items: [],
    liveStream: null,
  });
  const previousInput = cached.input;
  const finalizingOnset =
    cached.liveStream?.onset &&
    previousInput !== null &&
    input.runWorking !== true &&
    input.runFinalizing === true &&
    input.runActive === true &&
    previousInput.stream !== input.stream;
  if (
    previousInput &&
    sameChatItemsStructuralInput(
      previousInput,
      input,
      finalizingOnset,
      cached.facts?.hasContentBeforeProgress,
    )
  ) {
    if (
      previousInput.stream === input.stream &&
      activeChatReasoning(previousInput.reasoning)?.text ===
        activeChatReasoning(input.reasoning)?.text
    ) {
      return cached.items;
    }
    if (updateCachedLiveStream(cached, input)) {
      cached.input = input;
      return cached.items;
    }
  }
  const previous = cached.input;
  const updated =
    previous && cached.facts
      ? loadedIncrementalRuntime()?.updateChatItems(
          {
            input: previous,
            items: cached.items,
            facts: cached.facts,
            parts: cached.parts,
            settled: cached.settled,
          },
          input,
          { same: sameChatItem, stabilize: stabilizeChatItems },
        )
      : null;
  const facts: ChatItemsFacts = {
    firsts: new Map(),
    indexedDividers: [],
    history: previous?.messages === input.messages ? cached.facts?.history : undefined,
  };
  const items =
    updated?.items ?? stabilizeChatItems(cached.items, buildChatItems(input, "transcript", facts));
  cached.facts = updated?.facts ?? facts;
  cached.parts = updated?.parts;
  cached.settled = updated?.settled;
  cached.input = input;
  cached.items = items;
  const onset = cached.facts.streamOnset;
  const liveStreamIndex = onset
    ? items.findIndex((item) => item.kind === "reading-indicator" && item.key === onset.key)
    : scanLiveStreamIndex(items);
  cached.liveStream =
    liveStreamIndex < 0
      ? null
      : {
          index: liveStreamIndex,
          onset,
          identity: liveStreamIdentity(input),
          prefix: accumulatedStreamText(input.streamSegments, sanitizeStreamText),
          ownedCanvas: collectOwnedCanvasPreviews(items),
        };
  recordChatItemsGeneration(cached);
  return items;
}

export function getExpansionStateVersion(values: ReadonlyMap<string, unknown>): number {
  return expansionMapVersions.get(values) ?? 0;
}

export function subscribeExpansionState(
  values: ReadonlyMap<string, unknown>,
  notify: () => void,
): () => void {
  const listeners = expansionListeners.get(values) ?? new Set<() => void>();
  expansionListeners.set(values, listeners);
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
}

function writeExpansionState<T>(
  values: Map<string, T>,
  key: string,
  value: T,
  explicit = false,
): boolean {
  const choices = explicitToolExpansions.get(values);
  const newChoice = explicit && choices !== undefined && !choices.has(key);
  if (!newChoice && values.has(key) && values.get(key) === value) {
    return false;
  }
  if (newChoice) {
    choices.add(key);
  }
  values.set(key, value);
  expansionMapVersions.set(values, getExpansionStateVersion(values) + 1);
  return true;
}

export function setExpansionState<T>(values: Map<string, T>, key: string, value: T): void {
  if (writeExpansionState(values, key, value, true)) {
    for (const notify of expansionListeners.get(values) ?? []) {
      notify();
    }
  }
}

export function toggleExpansionState(
  values: Map<string, boolean>,
  key: string,
  expanded = values.get(key) ?? false,
): void {
  setExpansionState(values, key, !expanded);
}

export function getExplicitToolExpansion(values: ReadonlyMap<string, boolean>, key: string) {
  return explicitToolExpansions.get(values)?.has(key) ? values.get(key) : undefined;
}

function deleteExpansionState<T>(values: Map<string, T>, key: string): void {
  const previous = values.get(key);
  if (values.delete(key)) {
    if (previous !== false) {
      expansionMapVersions.set(values, getExpansionStateVersion(values) + 1);
    }
  }
}

export function pruneAssistantMessageExpansions(
  expanded: Map<string, AssistantMessageExpansionState>,
  agentId: string | undefined,
  sourceMessages: readonly unknown[],
): void {
  const retainedKeys = new Set(
    sourceMessages
      .map((message) => readChatThreadMessageIdentity(message)?.id)
      .filter((id): id is string => typeof id === "string")
      .map((id) => messageRecoveryKey(agentId, id)),
  );
  for (const key of expanded.keys()) {
    if (!retainedKeys.has(key)) {
      deleteExpansionState(expanded, key);
    }
  }
}

function getToolCardExpansionState(sessionKey: string): ToolCardExpansionState {
  return getOrCreateSessionCacheValue(toolCardStateBySession, sessionKey, () => {
    const expanded = new Map<string, boolean>();
    const explicit = new Set<string>();
    explicitToolExpansions.set(expanded, explicit);
    return { expanded, initialized: new Set(), explicit };
  });
}

export function getExpandedToolCards(sessionKey: string): Map<string, boolean> {
  return getToolCardExpansionState(sessionKey).expanded;
}

export function getExpandedUserMessages(sessionKey: string): Map<string, boolean> {
  for (const [cachedKey, state] of expandedUserMessagesBySession) {
    if (areUiSessionKeysEquivalent(cachedKey, sessionKey)) {
      if (cachedKey !== sessionKey) {
        expandedUserMessagesBySession.delete(cachedKey);
        setSessionCacheValue(expandedUserMessagesBySession, sessionKey, state);
      }
      return state;
    }
  }
  return getOrCreateSessionCacheValue(expandedUserMessagesBySession, sessionKey, () => new Map());
}

export function syncReasoningExpansionState(
  expanded: Map<string, boolean>,
  items: readonly (ChatItem | MessageGroup)[],
  reasoning: ChatReasoning | null | undefined,
  showReasoning: boolean,
): void {
  const tracked = reasoningDisclosures.get(expanded) ?? new Map<string, TrackedLiveReasoning>();
  const active = activeChatReasoning(reasoning);
  const blocks = reasoning?.items ?? [];
  const preview = (block: ChatReasoning["items"][number]) =>
    showReasoning && block.receipt?.persisted
      ? undefined
      : block === active
        ? `reasoning:${items[findLiveStreamIndex(items)]?.key}`
        : `reasoning:reasoning:${reasoning?.runId}:${block.itemId}`;
  const move = (from: string, to: string) => {
    if (from === to) {
      return;
    }
    if (!expanded.has(to)) {
      writeExpansionState(expanded, to, true);
    }
    if (!from.startsWith("reasoning:reasoning:")) {
      deleteExpansionState(expanded, from);
    }
  };
  for (const [key, source] of tracked) {
    const { disclosureId, runId, thinking } = source;
    if (!expanded.get(disclosureId) || (reasoning && reasoning.runId !== runId)) {
      tracked.delete(key);
      continue;
    }
    const block = blocks.find((entry) => entry.itemId === key);
    const next = block && preview(block);
    if (next) {
      move(disclosureId, next);
      tracked.delete(key);
      continue;
    }
    const receipt = block?.receipt ?? source.receipt;
    source.receipt = receipt;
    let target: string | undefined;
    let saved = false;
    let groups = 0;
    for (let i = items.length - 1; i >= 0 && groups < 4; i--) {
      const item = items[i]!;
      if (item.kind !== "group") {
        continue;
      }
      groups++;
      if (item.role !== "assistant" || item.runId !== (receipt?.runId ?? runId)) {
        continue;
      }
      for (const entry of item.messages) {
        const id = readChatThreadMessageIdentity(entry.message)?.id;
        const text = extractThinkingCached(entry.message);
        if (text && (receipt ? receipt.messageId === id : text.startsWith(thinking))) {
          target = target === undefined ? `reasoning:${entry.key}` : "";
          saved = Boolean(id);
        }
      }
    }
    if (target) {
      move(disclosureId, target);
      source.disclosureId = target;
    }
    if (saved || (!target && !receipt && !reasoning)) {
      tracked.delete(key);
    }
  }
  if (reasoning) {
    for (const block of blocks) {
      const disclosureId = preview(block);
      if (disclosureId && expanded.get(disclosureId)) {
        tracked.set(block.itemId, {
          disclosureId,
          runId: reasoning.runId,
          thinking: block.text,
          receipt: block.receipt,
        });
      }
    }
  }
  reasoningDisclosures.set(expanded, tracked);
}

type GroupDisclosure = readonly [id: string, callId: string | undefined, kind: string];
const groupDisclosures = createTranscriptMemo<readonly GroupDisclosure[]>();

function readGroupDisclosures(group: MessageGroup): readonly GroupDisclosure[] {
  return groupDisclosures(group, [], () =>
    group.messages.flatMap((entry): GroupDisclosure[] => {
      const cards = extractToolCardsCached(entry.message);
      const standalone = isStandaloneToolMessageForDisplay(entry.message);
      const imageCard =
        cards.length === 1 && unwrapToolCallForDisplay(cards[0]!).name === "view_image"
          ? cards[0]
          : undefined;
      const imageMessage = Boolean(
        imageCard &&
        standalone &&
        resolveMessageVisibleContent(entry.message, normalizeMessage(entry.message)) !== "none",
      );
      const imageIdentity = imageCard?.callId
        ? JSON.stringify([imageCard.runId, imageCard.callId])
        : undefined;
      const disclosures = cards.map((card, index): GroupDisclosure => [
        `${entry.key}:toolcard:${index}`,
        imageCard ? (imageMessage ? undefined : imageIdentity) : card.callId,
        imageCard ? "image" : "card",
      ]);
      if (standalone) {
        disclosures.push([
          `toolmsg:${entry.key}`,
          imageCard ? (imageMessage ? imageIdentity : undefined) : cards[0]?.callId,
          imageCard ? "image" : "message",
        ]);
      }
      return disclosures;
    }),
  );
}

export function syncToolCardExpansionState(
  sessionKey: string,
  items: readonly (ChatItem | MessageGroup)[],
  autoExpandToolCalls: boolean,
  isFilteredProjection = false,
  inlineCommands?: InlineCommandDisclosurePolicy,
  transcriptItems?: readonly SystemEventRenderItem[],
  bubbleMode = false,
): void {
  const state = getToolCardExpansionState(sessionKey);
  const { expanded, initialized, explicit, lastSync } = state;
  if (
    lastSync?.items.deref() === items &&
    lastSync.isFilteredProjection === isFilteredProjection &&
    lastSync.autoExpandToolCalls === autoExpandToolCalls &&
    lastSync.inlineCommands === inlineCommands &&
    lastSync.transcriptItems?.deref() === transcriptItems &&
    lastSync.bubbleMode === bubbleMode
  ) {
    return;
  }
  const currentToolCardIds = new Set<string>();
  const calls = new Map<string, string>();
  const retainDisclosure = (id: string, callId: string | undefined, kind: string) => {
    currentToolCardIds.add(id);
    if (callId) {
      calls.set(id, `${kind}:${callId}`);
    }
    if (!initialized.has(id)) {
      if (!explicit.has(id)) {
        if (autoExpandToolCalls) {
          writeExpansionState(expanded, id, true);
        } else {
          expanded.set(id, false);
        }
      }
      initialized.add(id);
    }
  };
  for (const item of items) {
    if (item.kind !== "group") {
      continue;
    }
    for (const disclosure of readGroupDisclosures(item)) {
      retainDisclosure(...disclosure);
    }
    const callId = transcriptItems
      ? undefined
      : item.messages
          .flatMap(({ message }) => extractToolCardsCached(message))
          .find((card) => card.callId)?.callId;
    if (callId) {
      calls.set(`activity:${item.key}`, `activity:${callId}`);
    }
  }
  const previousCalls = new Set(state.calls?.values());
  for (const item of transcriptItems ?? []) {
    for (const [id, candidates] of activityDisclosureCalls(
      item,
      bubbleMode,
      Boolean(inlineCommands),
    )) {
      if (id.startsWith("lifecycle:")) {
        retainDisclosure(id, undefined, "lifecycle");
      }
      calls.set(id, candidates.find((call) => previousCalls.has(call)) ?? candidates[0]!);
    }
  }
  if (!isFilteredProjection) {
    carryMovedDisclosures(state, state.calls, calls, writeExpansionState);
    if (calls.size > 0) {
      const represented = new Set(calls.values());
      for (const [id, call] of state.calls ?? []) {
        if (
          (id.startsWith("activity:") || id.startsWith("lifecycle:")) &&
          explicit.has(id) &&
          !calls.has(id) &&
          !represented.has(call)
        ) {
          calls.set(id, call);
        }
      }
      state.calls = calls;
    }
  }
  if (autoExpandToolCalls && !lastSync?.autoExpandToolCalls) {
    for (const id of initialized) {
      if (!explicit.has(id)) {
        writeExpansionState(expanded, id, true);
      }
    }
  }
  if (!isFilteredProjection) {
    for (const disclosureId of initialized) {
      if (!currentToolCardIds.has(disclosureId) && !explicit.has(disclosureId)) {
        initialized.delete(disclosureId);
        deleteExpansionState(expanded, disclosureId);
      }
    }
  }
  state.lastSync = {
    items: new WeakRef(items),
    transcriptItems: transcriptItems ? new WeakRef(transcriptItems) : undefined,
    bubbleMode,
    isFilteredProjection,
    autoExpandToolCalls,
    inlineCommands,
  };
}
