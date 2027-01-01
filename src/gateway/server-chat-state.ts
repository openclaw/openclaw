import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { AgentPlanStep } from "../channels/streaming.js";
import type { captureSessionEntryView } from "../config/sessions/session-entry-view.js";
import type { AgentEventPayload, AgentAssistantSourceReceipt } from "../infra/agent-events.js";
import type { ChatRef } from "../sessions/chat-ref.js";
import type { ChatCanvasBlock } from "./chat-display-projection.canvas.js";
import {
  createLiveAssistantTextProjection,
  MAX_LIVE_CHAT_BUFFER_CHARS,
  projectLiveAssistantBufferedText,
} from "./live-chat-projector.js";
import * as assistantText from "./server-chat-buffer.js";
import type { ChatRunProgressSnapshot } from "./server-chat-progress-snapshot.js";
import { updateChatRunProgressSnapshot } from "./server-chat-progress-snapshot.js";
import {
  createToolEventRecipientRegistry,
  type ChatRunToolRecipientState,
} from "./server-chat-tool-recipients.js";
import type { DedupeEntry } from "./server-shared.js";

export type ChatRunTiming = {
  ackedAtMs: number;
  connId: string;
  dispatchStartedAtMs?: number;
  firstAssistantEventSent?: boolean;
  receivedAtMs: number;
};

export type ChatRunRegistration = {
  sessionKey: string;
  agentId?: string;
  clientRunId: string;
  chatSendTiming?: ChatRunTiming;
  chatSend?: true;
  senderConnId?: string;
};

export type ChatRunEntry = ChatRunRegistration & {
  registeredSequence: number;
};

export type ChatAbortMarker = {
  abortedAtMs: number;
  sequence: number;
  pendingInputCancellation?: { chat: ChatRef; endCause: "user-stop" };
  unadmitted?: {
    attemptId: string;
    chat: ChatRef;
    view: ReturnType<typeof captureSessionEntryView>;
    response: DedupeEntry;
  };
};

let chatRunOrderingSequence = 0;

export function createChatAbortMarker(now = Date.now()): ChatAbortMarker {
  return { abortedAtMs: now, sequence: ++chatRunOrderingSequence };
}

export function chatAbortMarkerTimestampMs(marker: ChatAbortMarker): number {
  return marker.abortedAtMs;
}

export function chatAbortPendingInputEndCause(
  marker: ChatAbortMarker | undefined,
  chat: Pick<ChatRef, "agentId" | "storePath" | "sessionKey">,
): "user-stop" | undefined {
  const cancellation = marker?.pendingInputCancellation;
  if (
    cancellation?.chat.agentId === chat.agentId &&
    cancellation.chat.storePath === chat.storePath &&
    cancellation.chat.sessionKey === chat.sessionKey
  ) {
    return cancellation.endCause;
  }
  return undefined;
}

export function isChatAbortMarkerCurrent(
  marker: ChatAbortMarker | undefined,
  entry?: Pick<ChatRunEntry, "registeredSequence">,
): boolean {
  if (marker === undefined) {
    return false;
  }
  return !entry || marker.sequence >= entry.registeredSequence;
}

export type BufferedAgentEvent = {
  sessionKey?: string;
  agentId?: string;
  controlUiVisible?: boolean;
  isCurrent?: () => boolean;
  payload: AgentEventPayload & { spawnedBy?: string };
};

export type ChatRunPlanSnapshot = {
  steps: AgentPlanStep[];
  explanation?: string;
};

type ChatRunAgentTextState = {
  lastSentAt?: number;
  bufferedEvent?: BufferedAgentEvent;
  snapshot?: { text: string; itemId?: string };
};

type PendingLiveTextFlush = {
  timer: NodeJS.Timeout;
  flush: () => void;
};

type LiveDisplayState = NonNullable<assistantText.ChatRunBufferState["display"]>;

type PendingEvictionCursor = {
  projectedRawStart?: number;
  projectedRawEnd?: number;
  pendingEvictedDelta?: string;
};

const LIVE_PROJECTION_COMPACT_CHARS = MAX_LIVE_CHAT_BUFFER_CHARS + MAX_LIVE_CHAT_BUFFER_CHARS / 2;

function capPublishedLiveText(text: string): string {
  return text.length <= MAX_LIVE_CHAT_BUFFER_CHARS
    ? text
    : sliceUtf16Safe(text, -MAX_LIVE_CHAT_BUFFER_CHARS);
}

function capPublishedProjection<T extends { text: string; suppress: boolean }>(projection: T): T {
  if (projection.text.length <= MAX_LIVE_CHAT_BUFFER_CHARS) {
    return projection;
  }
  const text = capPublishedLiveText(projection.text);
  return { ...projection, text, suppress: !text };
}

function clearProjectionCursor(cursor: PendingEvictionCursor): void {
  delete cursor.projectedRawStart;
  delete cursor.projectedRawEnd;
  delete cursor.pendingEvictedDelta;
}

function captureEvictedProjectionDelta(
  cursor: PendingEvictionCursor,
  fullSource: string,
  fullStart: number,
): void {
  const projectedRawEnd = cursor.projectedRawEnd;
  if (projectedRawEnd === undefined) {
    return;
  }
  const fullEnd = fullStart + fullSource.length;
  if (projectedRawEnd < fullStart || projectedRawEnd > fullEnd) {
    clearProjectionCursor(cursor);
    return;
  }
  const delta = fullSource.slice(projectedRawEnd - fullStart);
  if (delta) {
    cursor.pendingEvictedDelta = (cursor.pendingEvictedDelta ?? "") + delta;
  }
  cursor.projectedRawEnd = fullEnd;
}

type ChatRunRecord = assistantText.ChatRunBufferState & {
  lastActivityAt: number;
  registrations?: ChatRunEntry[];
  buffer?: string;
  bufferIsCurrent?: () => boolean;
  releaseBufferAuthority?: () => void;
  liveTextGroup?: AbortController;
  liveTextEpoch?: { transcriptHandoff?: true };
  planSnapshot?: ChatRunPlanSnapshot;
  progressSnapshot?: ChatRunProgressSnapshot;
  canvasBlocks?: ChatCanvasBlock[];
  deltaSentAt?: number;
  agentText?: Partial<
    Record<"assistant" | "thinking" | "preamble" | "answer_candidate", ChatRunAgentTextState>
  >;
  abortMarker?: ChatAbortMarker;
  toolRecipient?: ChatRunToolRecipientState;
  pendingTextFlushes?: Partial<Record<"chat" | "agent", PendingLiveTextFlush>>;
};

type ChatRunRecordStore = ReturnType<typeof createChatRunRecordStore>;

function createChatRunRecordStore() {
  const runs = new Map<string, ChatRunRecord>();
  const getOrCreate = (runId: string) => {
    const existing = runs.get(runId);
    if (existing) {
      existing.lastActivityAt = Date.now();
      return existing;
    }
    const record: ChatRunRecord = { lastActivityAt: Date.now() };
    runs.set(runId, record);
    return record;
  };
  const releaseIfEmpty = (runId: string) => {
    const record = runs.get(runId);
    if (!record || Object.keys(record).length > 1) {
      return;
    }
    runs.delete(runId);
  };
  return { runs, getOrCreate, releaseIfEmpty };
}

function clearPendingLiveTextFlushes(record: ChatRunRecord): void {
  for (const pending of Object.values(record.pendingTextFlushes ?? {})) {
    clearTimeout(pending.timer);
  }
  delete record.pendingTextFlushes;
}

type ChatRunRegistry = {
  add: (sessionId: string, entry: ChatRunRegistration) => void;
  peek: (sessionId: string) => ChatRunEntry | undefined;
  shift: (sessionId: string) => ChatRunEntry | undefined;
  remove: (sessionId: string, clientRunId: string, sessionKey?: string) => ChatRunEntry | undefined;
};

function createChatRunRegistryForStore(store: ChatRunRecordStore): ChatRunRegistry {
  const add = (sessionId: string, entry: ChatRunRegistration) => {
    const registeredEntry = { ...entry, registeredSequence: ++chatRunOrderingSequence };
    const record = store.getOrCreate(sessionId);
    (record.registrations ??= []).push(registeredEntry);
  };

  const peek = (sessionId: string) => store.runs.get(sessionId)?.registrations?.[0];

  const takeRegistration = (sessionId: string, clientRunId?: string, sessionKey?: string) => {
    const record = store.runs.get(sessionId);
    if (!record) {
      return undefined;
    }
    const queue = record.registrations;
    if (!queue || queue.length === 0) {
      return undefined;
    }
    const idx =
      clientRunId === undefined
        ? 0
        : queue.findIndex(
            (entry) =>
              entry.clientRunId === clientRunId && (!sessionKey || entry.sessionKey === sessionKey),
          );
    if (idx < 0) {
      return undefined;
    }
    const [entry] = queue.splice(idx, 1);
    if (!queue.length) {
      delete record.registrations;
      store.releaseIfEmpty(sessionId);
    }
    return entry;
  };

  return { add, peek, shift: (sessionId) => takeRegistration(sessionId), remove: takeRegistration };
}

export type ChatRunState = ReturnType<typeof createChatRunState>;

export function createChatRunState(isConnectionActive?: (connId: string) => boolean) {
  const store = createChatRunRecordStore();
  const registry = createChatRunRegistryForStore(store);
  const toolEventRecipients = createToolEventRecipientRegistry(store, isConnectionActive);

  const recordProgressEvent = (
    runId: string,
    event: AgentEventPayload,
    mode?: "full" | "summary",
  ) => {
    const progressSnapshot = updateChatRunProgressSnapshot(
      store.runs.get(runId)?.progressSnapshot,
      event,
      mode,
    );
    if (progressSnapshot) {
      store.getOrCreate(runId).progressSnapshot = progressSnapshot;
    }
  };

  const clearRun = (runId: string) => {
    const record = store.runs.get(runId);
    if (!record) {
      return;
    }
    delete record.rawBuffer;
    delete record.rawOffset;
    delete record.evictionCarry;
    delete record.evictionState;
    delete record.assistantItems;
    delete record.buffer;
    delete record.bufferIsCurrent;
    record.releaseBufferAuthority?.();
    delete record.releaseBufferAuthority;
    record.liveTextGroup?.abort();
    delete record.liveTextGroup;
    delete record.liveTextEpoch;
    delete record.display;
    delete record.planSnapshot;
    delete record.progressSnapshot;
    delete record.canvasBlocks;
    delete record.deltaSentAt;
    delete record.assistantScope;
    delete record.assistantScopeOffset;
    delete record.assistantSnapshot;
    delete record.assistantOccurrenceId;
    delete record.managedMediaUrls;
    clearPendingLiveTextFlushes(record);
    delete record.agentText;
    store.releaseIfEmpty(runId);
  };

  const clear = () => {
    for (const record of store.runs.values()) {
      clearPendingLiveTextFlushes(record);
      record.releaseBufferAuthority?.();
      record.liveTextGroup?.abort();
    }
    store.runs.clear();
  };

  const projectBuffer = (
    record: ChatRunRecord | undefined,
    options?: { final?: boolean },
  ): ReturnType<typeof projectLiveAssistantBufferedText> & { displayText?: string } => {
    if (!record) {
      return projectLiveAssistantBufferedText("");
    }
    const source = record.rawBuffer;
    if (source === undefined) {
      return projectLiveAssistantBufferedText(capPublishedLiveText(record.buffer ?? ""));
    }
    const projectionOptions = {
      ...options,
      managedMediaUrls: record.managedMediaUrls ? [...record.managedMediaUrls] : undefined,
    };
    const rawText = source;
    const rawOffset = record.rawOffset ?? 0;
    const rawEnd = rawOffset + rawText.length;
    const tail = assistantText.bufferVisibleText(record);
    const contextEvicted = rawOffset > 0;
    const createProjector = (finalMode: boolean) =>
      createLiveAssistantTextProjection({
        managedMediaUrls: projectionOptions.managedMediaUrls,
        final: finalMode,
        runtimeContextInitialDepth: contextEvicted
          ? record.evictionState?.runtimeContextDepth
          : undefined,
      });
    const createTailProjector = (initialLineStart: boolean) =>
      createLiveAssistantTextProjection({
        managedMediaUrls: projectionOptions.managedMediaUrls,
        streaming: true,
        runtimeContextInitialLineStart: initialLineStart,
        runtimeContextInitialDepth: contextEvicted
          ? record.evictionState?.runtimeContextDepth
          : undefined,
        pendingMediaTail: true,
      });
    const evictionCarry = contextEvicted ? (record.evictionCarry ?? "") : "";
    let tailStartsAtLineStart = true;
    let tailStartsAtRawOffset = true;
    if (tail !== source) {
      let firstVisibleStart: number | undefined;
      for (const item of record.assistantItems?.values() ?? []) {
        if (typeof item.end !== "number" || item.end <= rawOffset) {
          continue;
        }
        if (item.committed && item.published !== false) {
          continue;
        }
        firstVisibleStart = Math.min(
          firstVisibleStart ?? Number.POSITIVE_INFINITY,
          Math.max(rawOffset, item.start ?? 0),
        );
      }
      if (firstVisibleStart !== undefined && firstVisibleStart > rawOffset) {
        tailStartsAtRawOffset = false;
        const relativeStart = firstVisibleStart - rawOffset;
        const previousChar = rawText[relativeStart - 1];
        const firstChar = rawText[relativeStart];
        tailStartsAtLineStart =
          previousChar === "\n" ||
          previousChar === "\r" ||
          firstChar === "\n" ||
          firstChar === "\r";
      }
    }
    const tailCarry =
      contextEvicted &&
      (record.evictionState?.runtimeContextDepth ?? 0) > 0 &&
      tailStartsAtLineStart &&
      !tailStartsAtRawOffset &&
      evictionCarry &&
      !evictionCarry.endsWith("\n")
        ? `${evictionCarry}\n`
        : evictionCarry;
    const projectorSource = evictionCarry + rawText;
    const projectTail = (
      full: LiveDisplayState["current"],
      finalMode: boolean,
    ): LiveDisplayState["current"] => {
      if (tail === source) {
        return capPublishedProjection(full);
      }
      if (full.suppress) {
        return { ...full, text: "", suppress: true };
      }
      const text = createProjector(finalMode).replace(tailCarry + tail).text;
      return capPublishedProjection({
        ...full,
        text,
        suppress: !text,
      });
    };
    const projectLiveTail = (
      displayState: LiveDisplayState,
    ): LiveDisplayState["current"] | undefined => {
      const tailSource = contextEvicted ? tailCarry + tail : tail;
      const previousSource = displayState.tailProjectedSource;
      let projected: LiveDisplayState["current"];
      if (
        displayState.tailProjector &&
        previousSource !== undefined &&
        tailSource.startsWith(previousSource)
      ) {
        const delta = tailSource.slice(previousSource.length);
        if (!delta) {
          return undefined;
        }
        projected = displayState.tailProjector.append(delta);
      } else {
        displayState.tailProjector = createTailProjector(tailStartsAtLineStart);
        projected = displayState.tailProjector.replace(tailSource);
      }
      displayState.tailProjectedSource = tailSource;
      return capPublishedProjection(projected);
    };
    const advanceCursor = (
      cursor: PendingEvictionCursor,
      projector: ReturnType<typeof createLiveAssistantTextProjection>,
      rebuild: boolean,
    ): LiveDisplayState["current"] | undefined => {
      const projectedStart = cursor.projectedRawStart;
      const projectedEnd = cursor.projectedRawEnd;
      const shouldRebuild =
        rebuild ||
        projectedStart === undefined ||
        projectedEnd === undefined ||
        projectedEnd < rawOffset ||
        projectedEnd > rawEnd ||
        rawEnd - projectedStart > LIVE_PROJECTION_COMPACT_CHARS;
      if (shouldRebuild) {
        const next = projector.replace(projectorSource);
        cursor.projectedRawStart = rawOffset;
        cursor.projectedRawEnd = rawEnd;
        delete cursor.pendingEvictedDelta;
        return next;
      }
      const pending = cursor.pendingEvictedDelta ?? "";
      const suffix = projectedEnd === rawEnd ? "" : rawText.slice(projectedEnd - rawOffset);
      const delta = `${pending}${suffix}`;
      cursor.projectedRawEnd = rawEnd;
      delete cursor.pendingEvictedDelta;
      return delta ? projector.append(delta) : undefined;
    };
    let display = record.display;
    if (options?.final) {
      const complete = capPublishedProjection(createProjector(true).replace(projectorSource));
      return {
        ...complete,
        ...(tail !== source || contextEvicted
          ? { displayText: projectTail(complete, true).text }
          : {}),
      };
    }
    if (!display) {
      const projector = createProjector(false);
      const liveFull = projector.replace(projectorSource);
      display = record.display = {
        projector,
        current: liveFull,
        projectedRawStart: rawOffset,
        projectedRawEnd: rawEnd,
        textScope: record.assistantScope,
        toolTextAfterSeq: record.progressSnapshot?.lastSeq ?? 0,
        unsentDelta: null,
      };
      display.current =
        tail === source
          ? capPublishedProjection(liveFull)
          : (projectLiveTail(display) ?? capPublishedProjection(liveFull));
    } else {
      const previous = display.current.suppress ? "" : display.current.text;
      const rebuild = display.reset === true;
      if (rebuild) {
        clearProjectionCursor(display);
        delete display.tailProjector;
        delete display.tailProjectedSource;
        display.projector = createProjector(false);
      }
      let next: LiveDisplayState["current"] | undefined;
      if (tail !== source) {
        clearProjectionCursor(display);
        next = projectLiveTail(display);
      } else {
        const nextFull = advanceCursor(display, display.projector, rebuild);
        next = nextFull ? projectTail(nextFull, false) : undefined;
      }
      if (next) {
        const visible = next.suppress ? "" : next.text;
        next.delta =
          next.delta !== null &&
          visible.length === previous.length + next.delta.length &&
          visible.startsWith(previous)
            ? next.delta
            : null;
        if (next.delta === null || display.textScope !== record.assistantScope) {
          display.toolTextAfterSeq = record.progressSnapshot?.lastSeq ?? 0;
          display.textScope = record.assistantScope;
        }
        display.current = next;
        display.unsentDelta =
          display.unsentDelta !== null && display.current.delta !== null
            ? display.unsentDelta + display.current.delta
            : null;
      }
      delete display.reset;
    }
    record.buffer = display.current.text;
    return display.current;
  };

  const resolveBuffer = (runId: string, options?: { final?: boolean }) => {
    const record = store.runs.get(runId);
    return projectBuffer(record?.bufferIsCurrent?.() === false ? undefined : record, options);
  };

  const takeBufferDelta = (runId: string, text: string) => {
    const projected = resolveBuffer(runId);
    const record = store.getOrCreate(runId);
    const display = (record.display ??= {
      projector: createLiveAssistantTextProjection({
        runtimeContextInitialDepth: record.evictionState?.runtimeContextDepth,
      }),
      current: {
        ...projectLiveAssistantBufferedText(capPublishedLiveText(record.buffer ?? "")),
        delta: null,
      },
      unsentDelta: null,
    });
    const visible = projected.suppress ? "" : projected.text;
    const previous = display.sentText;
    const append =
      previous === undefined
        ? text
        : display.unsentDelta === null
          ? null
          : text === visible
            ? display.unsentDelta
            : text.startsWith(previous)
              ? text.slice(previous.length)
              : null;
    display.sentText = text;
    display.unsentDelta = visible.startsWith(text) ? visible.slice(text.length) : null;
    return append === null && (text !== "" || previous !== "")
      ? { deltaText: text, replace: true as const }
      : append
        ? { deltaText: append }
        : undefined;
  };

  return {
    runs: store.runs,
    registry,
    toolEventRecipients,
    getOrCreate: store.getOrCreate,
    resolveBuffer,
    captureFinalBuffer: (runId: string) => {
      const record = store.runs.get(runId);
      const snapshot = record?.bufferIsCurrent?.() === false ? undefined : record && { ...record };
      return () => projectBuffer(snapshot, { final: true });
    },
    updateBuffer: (
      runId: string,
      input: Parameters<typeof assistantText.updateBuffer>[1],
      source?: AgentAssistantSourceReceipt,
      appendBase?: string,
    ) => {
      const record = store.getOrCreate(runId);
      return assistantText.updateBuffer(
        record,
        input,
        source,
        appendBase,
        (fullSource, retainedSource, reset) => {
          const managedMediaUrls = record.managedMediaUrls
            ? [...record.managedMediaUrls]
            : undefined;
          const droppedLength = Math.max(0, fullSource.length - retainedSource.length);
          const droppedSource = fullSource.slice(0, droppedLength);
          const previousState = reset.source ? undefined : record.evictionState;
          const carryTracker = createLiveAssistantTextProjection({
            managedMediaUrls,
            runtimeContextInitialDepth: previousState?.runtimeContextDepth,
          });
          carryTracker.replace((reset.source ? "" : (record.evictionCarry ?? "")) + droppedSource);
          const carryState = carryTracker.getEvictionCarry();
          if (carryState?.prefix || carryState?.state) {
            if (carryState.prefix) {
              record.evictionCarry = carryState.prefix;
            } else {
              delete record.evictionCarry;
            }
            if (carryState.state) {
              record.evictionState = carryState.state;
            } else {
              delete record.evictionState;
            }
          } else {
            delete record.evictionCarry;
            delete record.evictionState;
          }
          const display = record.display;
          if (!display) {
            return;
          }
          if (reset.source || reset.display || display.reset) {
            display.reset = true;
            clearProjectionCursor(display);
            return;
          }
          const fullEnd = (record.rawOffset ?? 0) + retainedSource.length;
          const fullStart = fullEnd - fullSource.length;
          captureEvictedProjectionDelta(display, fullSource, fullStart);
        },
      );
    },
    retireBuffer: (runId: string, itemIds: readonly string[]) =>
      assistantText.retireBuffer(store.getOrCreate(runId), itemIds),
    retireSource: (runId: string, source: AgentAssistantSourceReceipt) =>
      assistantText.retireSource(store.runs.get(runId), source),
    takeBufferDelta,
    flushPendingText: (runId: string) => {
      const record = store.runs.get(runId);
      if (!record) {
        return;
      }
      const pending = Object.values(record.pendingTextFlushes ?? {});
      clearPendingLiveTextFlushes(record);
      for (const flush of pending) {
        flush.flush();
      }
    },
    hasAbortMarker: (runId: string) => store.runs.get(runId)?.abortMarker !== undefined,
    deleteAbortMarker: (runId: string) => {
      const record = store.runs.get(runId);
      if (!record) {
        return;
      }
      delete record.abortMarker;
      store.releaseIfEmpty(runId);
    },
    recordProgressEvent,
    clearRun,
    clear,
  };
}

export type SessionEventSubscriberRegistry = {
  subscribe: (connId: string) => void;
  unsubscribe: (connId: string) => void;
  getAll: () => ReadonlySet<string>;
};

export type SessionMessageSubscriberRegistry = {
  subscribe: (
    connId: string,
    sessionKey: string,
    opts?: {
      includeApprovals?: boolean;
      includeLiveToolOutput?: boolean;
      provisional?: boolean;
      mode?: "narration";
      subscriptionId?: string;
    },
  ) => SessionMessageSubscription | undefined;
  unsubscribe: (connId: string, sessionKey: string, subscriptionId?: string) => void;
  unsubscribeAll: (connId: string) => void;
  get: (sessionKey: string) => ReadonlySet<string>;
  getApprovals: (sessionKey: string) => ReadonlySet<string>;
  getLiveToolOutput: (sessionKey: string) => ReadonlySet<string>;
  getNarration: (sessionKey: string) => ReadonlySet<string>;
  onChange: (
    listener: (sessionKey: string, connId: string, baselineOnly?: true) => void,
  ) => () => void;
};

type SessionMessageSubscription = (() => void) & { commit: () => void };

type SessionMessageSubscriptionMode = {
  includeApprovals: boolean;
  includeLiveToolOutput: boolean;
  mode?: "narration";
};

type ProvisionalSubscriptionState = {
  committed?: { sequence: number; mode: SessionMessageSubscriptionMode };
  inflight: Map<number, SessionMessageSubscriptionMode>;
};

type SessionMessageSubscriptionOwners = Map<string | undefined, ProvisionalSubscriptionState>;

export function createSessionEventSubscriberRegistry(
  isConnectionActive?: (connId: string) => boolean,
  onSubscriptionChange?: (connId: string) => void,
): SessionEventSubscriberRegistry {
  const connIds = new Set<string>();
  const empty = new Set<string>();

  return {
    subscribe: (connId: string) => {
      const normalized = connId.trim();
      if (!normalized || isConnectionActive?.(normalized) === false) {
        return;
      }
      onSubscriptionChange?.(normalized);
      connIds.add(normalized);
    },
    unsubscribe: (connId: string) => {
      const normalized = connId.trim();
      if (!normalized) {
        return;
      }
      onSubscriptionChange?.(normalized);
      connIds.delete(normalized);
    },
    getAll: () => (connIds.size > 0 ? connIds : empty),
  };
}

export function createSessionMessageSubscriberRegistry(
  isConnectionActive?: (connId: string) => boolean,
  onSubscriptionChange?: (connId: string) => void,
): SessionMessageSubscriberRegistry {
  const sessionToConnIds = new Map<string, Set<string>>();
  const connections = new Map<string, Map<string, SessionMessageSubscriptionOwners>>();
  const approvalSessionToConnIds = new Map<string, Set<string>>();
  const liveToolOutputSessionToConnIds = new Map<string, Set<string>>();
  const narrationSessionToConnIds = new Map<string, Set<string>>();
  const changeListeners = new Set<Parameters<SessionMessageSubscriberRegistry["onChange"]>[0]>();
  const empty = new Set<string>();
  let subscriptionSequence = 0;

  const setMembership = (
    index: Map<string, Set<string>>,
    connId: string,
    sessionKey: string,
    subscribed: boolean,
  ) => {
    const connIds = index.get(sessionKey);
    if (subscribed) {
      const nextConnIds = connIds ?? new Set<string>();
      nextConnIds.add(connId);
      index.set(sessionKey, nextConnIds);
      return;
    }
    connIds?.delete(connId);
    if (connIds?.size === 0) {
      index.delete(sessionKey);
    }
  };
  const setSubscription = (
    connId: string,
    sessionKey: string,
    mode?: SessionMessageSubscriptionMode,
  ) => {
    const subscribed = mode !== undefined;
    const narration = mode?.mode === "narration";
    const changed =
      (sessionToConnIds.get(sessionKey)?.has(connId) === true) !== subscribed ||
      (narrationSessionToConnIds.get(sessionKey)?.has(connId) === true) !== narration;
    setMembership(sessionToConnIds, connId, sessionKey, subscribed);
    setMembership(approvalSessionToConnIds, connId, sessionKey, mode?.includeApprovals === true);
    setMembership(
      liveToolOutputSessionToConnIds,
      connId,
      sessionKey,
      mode?.includeLiveToolOutput === true,
    );
    setMembership(narrationSessionToConnIds, connId, sessionKey, narration);
    if (changed) {
      changeListeners.forEach((listener) => listener(sessionKey, connId));
    }
    return changed;
  };
  const updateSubscription = (
    connId: string,
    sessionKey: string,
    owners?: SessionMessageSubscriptionOwners,
  ) => {
    let mode: SessionMessageSubscriptionMode | undefined;
    const include = (interest: SessionMessageSubscriptionMode) => {
      if (!mode) {
        mode = { ...interest };
      } else {
        mode.includeApprovals ||= interest.includeApprovals;
        mode.includeLiveToolOutput ||= interest.includeLiveToolOutput;
        if (interest.mode !== "narration") {
          mode.mode = undefined;
        }
      }
    };
    for (const owner of owners?.values() ?? []) {
      if (owner.committed) {
        include(owner.committed.mode);
      }
      for (const interest of owner.inflight.values()) {
        include(interest);
      }
    }
    return setSubscription(connId, sessionKey, mode);
  };

  const registry: SessionMessageSubscriberRegistry = {
    subscribe: (connId: string, sessionKey: string, opts) => {
      const normalizedConnId = connId.trim();
      const normalizedSessionKey = sessionKey.trim();
      if (
        !normalizedConnId ||
        !normalizedSessionKey ||
        isConnectionActive?.(normalizedConnId) === false
      ) {
        return undefined;
      }
      onSubscriptionChange?.(normalizedConnId);
      const states =
        connections.get(normalizedConnId) ?? new Map<string, SessionMessageSubscriptionOwners>();
      const owners: SessionMessageSubscriptionOwners =
        states.get(normalizedSessionKey) ?? new Map();
      const subscriptionId = opts?.subscriptionId;
      const state: ProvisionalSubscriptionState = owners.get(subscriptionId) ?? {
        inflight: new Map(),
      };
      owners.set(subscriptionId, state);
      states.set(normalizedSessionKey, owners);
      connections.set(normalizedConnId, states);
      subscriptionSequence += 1;
      const provisionalRecency = subscriptionSequence;
      const mode: SessionMessageSubscriptionMode = {
        includeApprovals: opts?.includeApprovals === true,
        includeLiveToolOutput: opts?.includeLiveToolOutput === true,
        mode: opts?.mode,
      };
      state.inflight.set(provisionalRecency, mode);
      updateSubscription(normalizedConnId, normalizedSessionKey, owners);
      const settle = (succeeded: boolean) => {
        if (
          !state.inflight.has(provisionalRecency) ||
          connections.get(normalizedConnId)?.get(normalizedSessionKey)?.get(subscriptionId) !==
            state
        ) {
          return;
        }
        if (succeeded && provisionalRecency >= (state.committed?.sequence ?? -Infinity)) {
          state.committed = {
            sequence: provisionalRecency,
            mode,
          };
        }
        state.inflight.delete(provisionalRecency);
        if (!state.committed && state.inflight.size === 0) {
          onSubscriptionChange?.(normalizedConnId);
          owners.delete(subscriptionId);
        }
        if (owners.size === 0) {
          states.delete(normalizedSessionKey);
        }
        updateSubscription(normalizedConnId, normalizedSessionKey, owners);
        if (states.size === 0) {
          connections.delete(normalizedConnId);
        }
      };
      const rollback = (() => settle(false)) as SessionMessageSubscription;
      rollback.commit = () => settle(true);
      if (!opts?.provisional) {
        rollback.commit();
        return undefined;
      }
      return rollback;
    },
    unsubscribe: (connId: string, sessionKey: string, subscriptionId?: string) => {
      const normalizedConnId = connId.trim();
      const normalizedSessionKey = sessionKey.trim();
      if (!normalizedConnId || !normalizedSessionKey) {
        return;
      }
      onSubscriptionChange?.(normalizedConnId);
      const states = connections.get(normalizedConnId);
      const owners = states?.get(normalizedSessionKey);
      owners?.delete(subscriptionId);
      if (owners?.size === 0) {
        states?.delete(normalizedSessionKey);
      }
      if (states?.size === 0) {
        connections.delete(normalizedConnId);
      }
      if (!updateSubscription(normalizedConnId, normalizedSessionKey, owners)) {
        changeListeners.forEach((listener) =>
          listener(normalizedSessionKey, normalizedConnId, true),
        );
      }
    },
    unsubscribeAll: (connId: string) => {
      const normalizedConnId = connId.trim();
      if (!normalizedConnId) {
        return;
      }
      onSubscriptionChange?.(normalizedConnId);
      const states = connections.get(normalizedConnId);
      if (!states) {
        return;
      }
      connections.delete(normalizedConnId);
      for (const sessionKey of states.keys()) {
        setSubscription(normalizedConnId, sessionKey);
      }
    },
    get: (sessionKey) => sessionToConnIds.get(sessionKey.trim()) ?? empty,
    getApprovals: (sessionKey) => approvalSessionToConnIds.get(sessionKey.trim()) ?? empty,
    getLiveToolOutput: (sessionKey) =>
      liveToolOutputSessionToConnIds.get(sessionKey.trim()) ?? empty,
    getNarration: (sessionKey) => narrationSessionToConnIds.get(sessionKey.trim()) ?? empty,
    onChange: (listener) => {
      changeListeners.add(listener);
      return () => changeListeners.delete(listener);
    },
  };
  return registry;
}
