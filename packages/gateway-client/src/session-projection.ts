import { asNullableRecord as readRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeNullableString as readNonemptyString } from "@openclaw/normalization-core/string-coerce";
import {
  canRecoverSessionProjectionFinal,
  findUniqueSnapshotTerminalMatch,
  isSessionProjectionToolContinuation,
  isToolUsePersistedFinalRow,
  isWholeAnswerReceipt,
  matchesReceiptTarget,
  readFinalContentIdentity,
  readSessionProjectionFinalMessageIdentity,
  receiptMessageId,
  sameAssistantPersistenceReceipt,
} from "./session-projection-final-identity.js";
import {
  hasDisplayableSessionMessage,
  isSessionProjectionErrorMessage,
} from "./session-projection-message-content.js";
import {
  readSessionMessageIdentity,
  sameTranscriptIdentity,
  isPersistedIdentity,
  normalizeSessionProjectionRunId,
  readAssistantStreamSegmentIdentity,
  type SessionMessageEnvelope,
  type SessionMessageIdentity,
  type SessionProjectionEntry,
} from "./session-projection-message-identity.js";
import { insertSessionProjectionEntry as insertEntry } from "./session-projection-order.js";
import {
  MAX_TRACKED_SESSION_RUNS,
  retainSessionProjectionRuns,
} from "./session-projection-run-retention.js";
export {
  hasSessionProjectionAcceptedFinal,
  readSessionProjectionFinalMessageIdentity,
} from "./session-projection-final-identity.js";
export {
  reduceSessionProjectionRunEvent,
  type SessionProjectionGatewayRunEvent,
  type SessionProjectionRunTransition,
} from "./session-projection-run-event.js";

export {
  normalizeSessionProjectionRunId,
  readAssistantStreamSegmentIdentity,
  readSessionMessageIdentity,
  readSessionMessageSequence,
} from "./session-projection-message-identity.js";
export {
  isSessionProjectionErrorMessage,
  projectSessionTerminalReplyMessage,
} from "./session-projection-message-content.js";
export type {
  SessionProjectionEntry,
  SessionMessageEnvelope,
  SessionMessageIdentity,
} from "./session-projection-message-identity.js";

export type SessionProjectionScope = {
  sessionKey?: string;
  sessionId?: string;
  agentId?: string;
  lifecycleRevision?: number | string;
  activeLeafEntryId?: string | null;
};

export type SessionProjectionSnapshotOptions = {
  shouldIncludeMessage?: (message: unknown) => boolean;
};

export type SessionProjectionRunStatus =
  | "streaming"
  | "completed"
  | "error"
  | "aborted"
  | "timeout"
  | "yielded";

export type SessionProjectionRun = {
  runId: string;
  receiptPrefix?: {
    key: string;
    entry: SessionProjectionEntry;
    marker: { runId: string; receiptStart: "after"; idempotencyKey?: string; receiptId?: string };
  };
  seq?: number;
  eventSeq?: number;
  status: SessionProjectionRunStatus;
  message?: unknown;
  acceptedFinalMessageIdentities?: readonly string[];
  inferredSnapshotTerminal?: {
    entry: SessionProjectionEntry;
    matchedIdentity: SessionMessageIdentity;
  };
  stopReason?: string;
  errorKind?: string;
  errorMessage?: string;
  suppressErrorNotice?: boolean;
};

export type SessionProjectionState = {
  scope: SessionProjectionScope;
  entries: readonly SessionProjectionEntry[];
  messages: readonly unknown[];
  runs: Readonly<Record<string, SessionProjectionRun>>;
  hasTransportGap: boolean;
  deferredReceiptPrefixes?: readonly ReceiptPrefix[];
};

const MAX_ACCEPTED_FINAL_MESSAGES_PER_RUN = 32;
const SESSION_PROJECTION_SCOPE_KEYS = [
  "sessionKey",
  "sessionId",
  "agentId",
  "lifecycleRevision",
  "activeLeafEntryId",
] as const;

type ScopedSessionProjectionEvent = SessionProjectionScope & { scope?: SessionProjectionScope };

export type SessionProjectionEvent = ScopedSessionProjectionEvent &
  (
    | {
        type: "snapshotLoaded";
        messages: readonly unknown[];
        options?: SessionProjectionSnapshotOptions;
      }
    | ({
        type: "messagePersisted";
        message: unknown;
        envelope?: SessionMessageEnvelope;
      } & SessionMessageEnvelope)
    | { type: "sendPending"; message: unknown; runId?: string; idempotencyKey?: string }
    | {
        type: "sendAcknowledged";
        runId?: string;
        idempotencyKey?: string;
        previousRunId?: string;
      }
    | { type: "sendFailed"; runId: string }
    | { type: "runDelta"; runId: string; seq?: number; eventSeq?: number; message?: unknown }
    | (Omit<SessionProjectionRun, "acceptedFinalMessageIdentities"> & {
        type: "runTerminal";
        status: Exclude<SessionProjectionRunStatus, "streaming">;
      })
    | { type: "sessionReset" }
    | { type: "transportGap" }
    | { type: "reconnected" }
  );

export function isLocallyOptimisticSessionMessage(message: unknown): boolean {
  const record = readRecord(message);
  const role = readNonemptyString(record?.role)?.toLowerCase();
  if (role !== "user" && role !== "assistant") {
    return false;
  }
  if (readRecord(record?.openclawStreamFallback)) {
    return false;
  }
  const metadata = readRecord(record?.["__openclaw"]);
  return !metadata || Object.keys(metadata).every((key) => key === "idempotencyKey");
}

function createEntry(
  message: unknown,
  options?: { envelope?: SessionMessageEnvelope; live?: boolean; pendingRunId?: string | null },
): SessionProjectionEntry {
  const identity = readSessionMessageIdentity(message, options?.envelope);
  const fallback = readRecord(readRecord(message)?.openclawStreamFallback);
  const provisionalFallback = Boolean(
    fallback && identity?.role === "assistant" && !isPersistedIdentity(identity),
  );
  const inferredPendingRunId =
    options?.live !== true && isLocallyOptimisticSessionMessage(message) ? identity?.runId : null;
  const pendingRunId = normalizeSessionProjectionRunId(
    options?.pendingRunId ?? inferredPendingRunId,
  );
  return {
    message,
    identity,
    afterSequence:
      options?.envelope?.afterSequence !== undefined
        ? options.envelope.afterSequence
        : provisionalFallback && typeof fallback?.afterSequence === "number"
          ? fallback.afterSequence
          : undefined,
    live: options?.live === true || provisionalFallback,
    pending: pendingRunId !== null,
    pendingRunId,
  };
}

function isSavedReceipt(prefix: SessionProjectionEntry, saved: SessionProjectionEntry) {
  return (
    saved.identity &&
    isPersistedIdentity(saved.identity) &&
    sameAssistantPersistenceReceipt(prefix.identity, saved.identity)
  );
}

function createProjectionEntries(
  messages: readonly unknown[],
  cached?: ReceiptCache,
  include?: SessionProjectionSnapshotOptions["shouldIncludeMessage"],
) {
  const entries: SessionProjectionEntry[] = [];
  let pendingUserRunId: string | null = null;
  for (const message of messages) {
    const entry = createEntry(message);
    const id = entry.identity;
    const previous = cached && entries.at(-1);
    if (cached && previous && isSavedReceipt(previous, entry)) {
      const prefix = readReceiptPrefix(previous);
      if (prefix) {
        rememberPrefix(cached, prefix);
        entries.pop();
      }
    }
    if (include?.(message) === false) {
      if (cached && id?.runId && id.role === "assistant" && !id.isImported) {
        const group = receiptGroup(cached, id.runId);
        consumeReceipt(group, id, true);
      }
      continue;
    }
    if (id?.role === "user") {
      pendingUserRunId = entry.pendingRunId;
    } else if (pendingUserRunId) {
      if (!isLocallyOptimisticSessionMessage(message)) {
        pendingUserRunId = null;
      } else if (!entry.pending) {
        entry.pending = true;
        entry.pendingRunId = pendingUserRunId;
      }
    }
    entries.push(entry);
  }
  return entries;
}

export function createSessionProjection(
  scope: SessionProjectionScope = {},
  messages: readonly unknown[] = [],
): SessionProjectionState {
  const entries = createProjectionEntries(messages);
  return {
    scope: { ...scope },
    entries,
    messages: entries.map((entry) => entry.message),
    runs: {},
    hasTransportGap: false,
  };
}

function scopesMatch(left: SessionProjectionScope, right: SessionProjectionScope): boolean {
  return SESSION_PROJECTION_SCOPE_KEYS.every(
    (key) => left[key] === undefined || right[key] === undefined || left[key] === right[key],
  );
}

function copyDefined<T extends object>(
  target: T,
  source: Partial<T>,
  keys: readonly (keyof T)[],
): T {
  for (const key of keys) {
    const value = source[key];
    if (value !== undefined) {
      target[key] = value;
    }
  }
  return target;
}

function matchesEntry(right: SessionProjectionEntry, allowSnapshotPromotion = false) {
  const b = right.identity;
  const rightSegment = readAssistantStreamSegmentIdentity(right.message);
  return (left: SessionProjectionEntry) => {
    const a = left.identity;
    if (a?.role !== b?.role) {
      return false;
    }
    const leftSegment = readAssistantStreamSegmentIdentity(left.message);
    if (leftSegment?.itemId !== rightSegment?.itemId) {
      return false;
    }
    if (sameTranscriptIdentity(a, b)) {
      return "exact";
    }
    if (sameAssistantPersistenceReceipt(a, b)) {
      return "receipt";
    }
    if (a?.receiptId || b?.receiptId) {
      return false;
    }
    if (a?.role === "assistant" && a.idempotencyKey !== b?.idempotencyKey) {
      if (a.idempotencyKey && b?.idempotencyKey) {
        return false;
      }
      if (a.runId === b?.runId) {
        const keyed = a.idempotencyKey ? left : right;
        if (isWholeAnswerReceipt(keyed) || readReceiptPrefix(keyed)) {
          return false;
        }
      }
    }
    const pendingMatch = Boolean(
      left.pending &&
      right.pending &&
      left.pendingRunId &&
      left.pendingRunId === right.pendingRunId,
    );
    if (!a || !b || a.isImported || b.isImported || pendingMatch) {
      return pendingMatch;
    }
    if (
      a.role === "user" &&
      a.idempotencyKey &&
      b.idempotencyKey &&
      a.sendId === b.sendId &&
      (!isPersistedIdentity(a) || !isPersistedIdentity(b))
    ) {
      return true;
    }
    if (
      allowSnapshotPromotion &&
      right.live &&
      a.id &&
      !b.id &&
      a.sequence !== null &&
      a.sequence === b.sequence
    ) {
      return true;
    }
    if (left.pending !== right.pending) {
      const pending = left.pending ? left : right;
      const saved = left.pending ? b : a;
      if (
        pending.pendingRunId &&
        pending.pendingRunId === (saved.sendId ?? saved.runId) &&
        (a.sequence === null || b.sequence === null || a.sequence === b.sequence)
      ) {
        return true;
      }
    }
    if (a.role !== "assistant" || Boolean(a.id) === Boolean(b.id)) {
      return false;
    }
    const durable = a.id ? a : b;
    const provisional = a.id ? b : a;
    if (provisional.sequence !== null) {
      return false;
    }
    if (leftSegment) {
      return Boolean(leftSegment.runId && leftSegment.runId === rightSegment?.runId);
    }
    const { live, afterSequence, message: visible } = a.id ? right : left;
    if (
      !live ||
      !durable.runId ||
      durable.runId !== provisional.runId ||
      (afterSequence !== undefined &&
        (afterSequence === null || durable.sequence === null || durable.sequence <= afterSequence))
    ) {
      return false;
    }
    const message = a.id ? left.message : right.message;
    const record = readRecord(message);
    const metadata = readRecord(record?.["__openclaw"]);
    return (
      (!readNonemptyString(metadata?.mirrorOrigin) || metadata?.runTerminal === true) &&
      !isSessionProjectionToolContinuation(message) &&
      (record?.stopReason !== "toolUse" ||
        readFinalContentIdentity(message) === readFinalContentIdentity(visible))
    );
  };
}

function receiptKey(key: string | null, id: string | null) {
  return key ? `key:${key}` : id ? `id:${id}` : undefined;
}

function readReceiptPrefix(source: SessionProjectionRun | SessionProjectionEntry) {
  const cached = "identity" in source;
  const id = cached ? source.identity : null;
  const runId = cached ? id?.runId : source.runId;
  if (!runId || (id && (id.isImported || isPersistedIdentity(id)))) {
    return undefined;
  }
  const message = readRecord(source.message);
  const meta = readRecord(message?.["__openclaw"]);
  const start = meta?.receiptStart;
  const after = start === "after";
  if (
    (!after && (typeof start !== "number" || !Number.isSafeInteger(start) || start < 0)) ||
    meta?.runId !== runId ||
    message?.role !== "assistant" ||
    meta.id ||
    meta.seq
  ) {
    return undefined;
  }
  const idempotencyKey = readNonemptyString(meta.idempotencyKey);
  const receiptId =
    idempotencyKey || id?.idempotencyKey || readNonemptyString(message.idempotencyKey)
      ? null
      : readNonemptyString(meta.receiptId);
  const key = receiptKey(idempotencyKey, receiptId);
  const blocks = message.openclawDisplayContent ?? message.content;
  if (!key || !Array.isArray(blocks)) {
    return undefined;
  }
  const content: unknown[] = [];
  let text: unknown = "";
  let textCount = 0;
  for (const block of blocks) {
    const record = readRecord(block);
    if (record?.type === "text") {
      text = ++textCount === 1 ? record.text : "";
    } else if (record?.type === "canvas") {
      content.push(block);
    }
  }
  if (
    typeof text !== "string" ||
    (!after && (!text.slice(start).trim() || (text.codePointAt(start - 1) ?? 0) > 0xffff))
  ) {
    return undefined;
  }
  const prefix = (after ? text : text.slice(0, start)).trimEnd();
  if (prefix) {
    content.unshift({ type: "text", text: prefix });
  } else if ((start !== 0 && !after) || !content.length) {
    return undefined;
  }
  const marker = {
    runId,
    receiptStart: "after" as const,
    ...(idempotencyKey ? { idempotencyKey } : { receiptId: receiptId ?? undefined }),
  };
  return {
    key,
    marker,
    entry: createEntry({
      role: "assistant",
      content,
      timestamp: message.timestamp,
      ...(cached ? { __openclaw: marker } : {}),
    }),
  };
}

type ReceiptPrefix = NonNullable<SessionProjectionRun["receiptPrefix"]>;
type ReceiptGroup = Map<string, SessionProjectionEntry | null>;
type ReceiptCache = Map<string, ReceiptGroup>;

function consumeReceipt(group: ReceiptGroup, id: SessionMessageIdentity, filtered = false) {
  const byId = receiptKey(null, receiptMessageId(id));
  const byKey = receiptKey(id.idempotencyKey, null);
  const prefix = (byId && group.get(byId)) || (byKey && group.get(byKey));
  for (const key of [byId, byKey]) {
    if (key) {
      if (filtered) {
        group.set(key, null);
      } else {
        group.delete(key);
      }
    }
  }
  return prefix;
}

function receiptGroup(cache: ReceiptCache, runId: string) {
  let byKey = cache.get(runId);
  if (!byKey) {
    byKey = new Map();
    cache.set(runId, byKey);
  }
  return byKey;
}

function rememberPrefix(cache: ReceiptCache, prefix: ReceiptPrefix) {
  const byKey = receiptGroup(cache, prefix.marker.runId);
  if (!byKey.has(prefix.key)) {
    byKey.set(prefix.key, prefix.entry);
  }
}

function withEntries(
  state: SessionProjectionState,
  updated: readonly SessionProjectionEntry[],
  restored?: ReceiptCache,
  deferred = state.deferredReceiptPrefixes,
): SessionProjectionState {
  let cached = restored;
  if (deferred?.length) {
    cached ??= new Map();
    for (const prefix of deferred) {
      rememberPrefix(cached, prefix);
    }
  }
  let placements: Map<unknown, SessionProjectionEntry | null> | undefined;
  for (const entry of updated) {
    const id = entry.identity;
    if (id?.runId && id.role === "assistant" && !id.isImported && isPersistedIdentity(id)) {
      const active = state.runs[id.runId]?.receiptPrefix;
      const stored = cached?.get(id.runId);
      if (!active && !stored?.size) {
        continue;
      }
      const restoredPrefix = stored && consumeReceipt(stored, id);
      const prefix =
        active && matchesReceiptTarget(active.marker, id) ? active.entry : restoredPrefix;
      if (prefix && !placements?.has(prefix.message)) {
        placements ??= new Map();
        placements.set(prefix.message, null);
        placements.set(entry.message, prefix);
      }
    }
  }
  let entries = updated;
  if (placements) {
    const ordered: SessionProjectionEntry[] = [];
    for (const entry of updated) {
      const prefix = placements.get(entry.message);
      if (prefix) {
        ordered.push(prefix);
      }
      if (prefix !== null) {
        ordered.push(entry);
      }
    }
    entries = ordered;
  }
  const next = { ...state, entries, messages: entries.map((entry) => entry.message) };
  if (deferred) {
    const missing = deferred.filter(
      (prefix) => cached?.get(prefix.marker.runId)?.get(prefix.key) === prefix.entry,
    );
    if (missing.length) {
      next.deferredReceiptPrefixes = missing.slice(-MAX_TRACKED_SESSION_RUNS);
    } else {
      delete next.deferredReceiptPrefixes;
    }
  }
  return next;
}

export function restoreSessionReceiptPrefixes(
  state: SessionProjectionState,
): SessionProjectionState {
  return state.deferredReceiptPrefixes?.length ||
    Object.values(state.runs).some((run) => run.receiptPrefix)
    ? withEntries(state, state.entries)
    : state;
}

function readAdditionalReceiptPrefix(
  provisional: SessionProjectionEntry,
  saved: SessionProjectionEntry,
  run: SessionProjectionRun | undefined,
) {
  if (
    run?.receiptPrefix &&
    saved.identity &&
    matchesReceiptTarget(run.receiptPrefix.marker, saved.identity)
  ) {
    return undefined;
  }
  return readReceiptPrefix(provisional);
}

export function projectLiveSessionMessage(
  initialState: SessionProjectionState,
  message: unknown,
  envelope?: SessionMessageEnvelope,
  scope: SessionProjectionScope = {},
): SessionProjectionState {
  let state = initialState;
  if (!scopesMatch(state.scope, scope)) {
    return state;
  }
  const incoming = createEntry(message, { envelope, live: true });
  if (!incoming.identity) {
    return state;
  }
  const accepts = matchesEntry(incoming);
  let count = 0;
  let single = -1;
  let receipt = false;
  const exact = state.entries.findIndex((entry, index) => {
    const kind = accepts(entry);
    if (kind === "exact") {
      receipt = false;
      return true;
    }
    if (kind) {
      count++;
      single = index;
      receipt = kind === "receipt";
    }
    return false;
  });
  const index = exact >= 0 ? exact : single;
  const existing = state.entries[index];
  if (!existing || (exact < 0 && count > 1)) {
    if (
      count &&
      readReceiptPrefix(incoming) &&
      state.entries.some((entry) => accepts(entry) && readReceiptPrefix(entry))
    ) {
      return state;
    }
    return withEntries(state, insertEntry(state.entries, incoming, state.runs));
  }
  const saved = existing.identity;
  if (exact < 0 && saved) {
    const savedFirst = receipt ? isPersistedIdentity(saved) : Boolean(saved.id);
    const durable = savedFirst ? existing : incoming;
    const provisional = savedFirst ? incoming : existing;
    const runId = provisional.identity?.runId;
    const run = runId ? state.runs[runId] : undefined;
    if (durable.identity && isPersistedIdentity(durable.identity)) {
      const prefix = receipt && readAdditionalReceiptPrefix(provisional, durable, run);
      if (
        prefix ||
        (!receipt && durable.identity.id && isToolUsePersistedFinalRow(durable.message))
      ) {
        const snapshot = savedFirst
          ? state.entries
          : insertEntry(state.entries.toSpliced(index, 1), incoming, state.runs);
        if (prefix) {
          const cached: ReceiptCache = new Map();
          rememberPrefix(cached, prefix);
          return withEntries(state, snapshot, cached);
        }
        const match = findUniqueSnapshotTerminalMatch(provisional, [durable], run, snapshot);
        if (!match) {
          return withEntries(state, insertEntry(state.entries, incoming, state.runs));
        }
        if (match.inferred && runId && run) {
          const inferredSnapshotTerminal = {
            entry: provisional,
            matchedIdentity: durable.identity,
          };
          state = {
            ...state,
            runs: { ...state.runs, [runId]: { ...run, inferredSnapshotTerminal } },
          };
        }
      }
    }
  }
  if (
    !existing.pending &&
    ((existing.message === message && existing.live) ||
      (!incoming.identity.id && saved && (saved.id || (receipt && isPersistedIdentity(saved)))))
  ) {
    return state;
  }
  const sequence = incoming.identity.sequence;
  if (
    sequence !== null &&
    (existing.pending || saved?.sequence === null) &&
    state.entries.some(
      ({ identity }, i) =>
        identity?.sequence != null &&
        (i < index ? identity.sequence > sequence : identity.sequence < sequence),
    )
  ) {
    return withEntries(state, insertEntry(state.entries.toSpliced(index, 1), incoming, state.runs));
  }
  return withEntries(state, state.entries.toSpliced(index, 1, incoming));
}

export function reconcileSessionProjectionSnapshot(
  state: SessionProjectionState,
  messages: readonly unknown[],
  scope: SessionProjectionScope = {},
  options: SessionProjectionSnapshotOptions = {},
): SessionProjectionState {
  if (!scopesMatch(state.scope, scope)) {
    return createSessionProjection(
      scope,
      options.shouldIncludeMessage ? messages.filter(options.shouldIncludeMessage) : messages,
    );
  }
  const cached: ReceiptCache = new Map();
  let entries = createProjectionEntries(messages, cached, options.shouldIncludeMessage);
  const runs = { ...state.runs };
  let deferred = state.deferredReceiptPrefixes?.filter(
    (prefix) => options.shouldIncludeMessage?.(prefix.entry.message) !== false,
  );
  let index = 0;
  for (const current of state.entries) {
    index++;
    if (!current.live && !current.pending) {
      const prefix = readReceiptPrefix(current);
      if (prefix && options.shouldIncludeMessage?.(current.message) !== false) {
        const saved = state.entries[index];
        if (saved && isSavedReceipt(current, saved)) {
          if (options.shouldIncludeMessage?.(saved.message) !== false) {
            (deferred ??= []).push(prefix);
          }
        } else {
          rememberPrefix(cached, prefix);
        }
      }
      continue;
    }
    const identity = current.identity;
    const receiptRunId =
      current.live && identity?.role === "assistant" && !identity.isImported && identity.runId;
    if (options.shouldIncludeMessage?.(current.message) === false) {
      if (receiptRunId && identity) {
        consumeReceipt(receiptGroup(cached, receiptRunId), identity, true);
      }
      continue;
    }
    if (receiptRunId && identity && cached.has(receiptRunId)) {
      const key = receiptKey(identity.idempotencyKey, receiptMessageId(identity));
      if (key && cached.get(receiptRunId)?.get(key) === null) {
        continue;
      }
    }
    const matches = entries.filter(matchesEntry(current, true));
    const run = current.identity?.runId ? runs[current.identity.runId] : undefined;
    const terminalMatch = findUniqueSnapshotTerminalMatch(current, matches, run, entries, true);
    if (terminalMatch) {
      const saved = matches.length === 1 ? matches[0] : undefined;
      if (current.live && saved && isSavedReceipt(current, saved)) {
        const prefix = readAdditionalReceiptPrefix(current, saved, run);
        if (prefix && options.shouldIncludeMessage?.(prefix.entry.message) !== false) {
          rememberPrefix(cached, prefix);
        }
      }
      if (
        terminalMatch.inferred &&
        terminalMatch.entry?.identity &&
        current.identity?.runId &&
        run
      ) {
        runs[current.identity.runId] = {
          ...run,
          inferredSnapshotTerminal: {
            entry: current,
            matchedIdentity: terminalMatch.entry.identity,
          },
        };
      }
      continue;
    }
    entries = insertEntry(entries, current, runs);
  }
  for (const [runId, previous] of Object.entries(runs)) {
    let run = previous;
    const prefix = run.receiptPrefix;
    if (
      prefix &&
      (options.shouldIncludeMessage?.(prefix.entry.message) === false ||
        cached.get(runId)?.get(prefix.key) === null)
    ) {
      run = { ...run };
      delete run.receiptPrefix;
      runs[runId] = run;
    }
    const inferred = run.inferredSnapshotTerminal;
    if (!inferred) {
      continue;
    }
    if (
      options.shouldIncludeMessage?.(inferred.entry.message) !== false &&
      entries.some((entry) => sameTranscriptIdentity(entry.identity, inferred.matchedIdentity))
    ) {
      const matches = entries.filter(matchesEntry(inferred.entry, true));
      const terminalMatch = findUniqueSnapshotTerminalMatch(inferred.entry, matches, run, entries);
      if (terminalMatch?.inferred) {
        continue;
      }
      if (!terminalMatch) {
        entries = insertEntry(entries, inferred.entry, runs);
      }
    }
    const { inferredSnapshotTerminal: _inferred, ...settledRun } = run;
    runs[runId] = settledRun;
  }
  return withEntries(
    { ...state, runs, scope: { ...state.scope, ...scope }, hasTransportGap: false },
    entries,
    cached,
    deferred,
  );
}

function updateRun(
  state: SessionProjectionState,
  incoming: SessionProjectionRun,
): SessionProjectionState {
  const incomingErrorMessage = incoming.suppressErrorNotice
    ? null
    : readNonemptyString(incoming.errorMessage);
  const incomingSeq =
    typeof incoming.seq === "number" && Number.isSafeInteger(incoming.seq) && incoming.seq >= 0
      ? incoming.seq
      : undefined;
  const finalIdentity =
    incoming.status === "completed" || incoming.status === "yielded"
      ? readSessionProjectionFinalMessageIdentity(incoming.message)
      : null;
  const current = state.runs[incoming.runId];
  const resumesErrorProjection =
    current?.status === "error" &&
    incoming.status === "streaming" &&
    current.seq !== undefined &&
    incomingSeq !== undefined &&
    incomingSeq > current.seq &&
    isSessionProjectionErrorMessage(current.message, current.errorMessage);
  let run: SessionProjectionRun;

  if (current && current.status !== "streaming" && !resumesErrorProjection) {
    const previous = current.acceptedFinalMessageIdentities;
    const first = finalIdentity && readSessionProjectionFinalMessageIdentity(current.message);
    const empty = !hasDisplayableSessionMessage(current.message);
    const acceptFinal =
      finalIdentity &&
      first !== finalIdentity &&
      !previous?.includes(finalIdentity) &&
      (empty
        ? canRecoverSessionProjectionFinal(current.message, incoming.message)
        : current.status === incoming.status || previous?.length);
    const recoverError =
      !current.suppressErrorNotice &&
      !readNonemptyString(current.errorMessage) &&
      incomingErrorMessage;
    const advance =
      incoming.status !== "streaming" &&
      current.seq !== incomingSeq &&
      (incomingSeq === undefined || current.seq === undefined || incomingSeq > current.seq);
    const suppress = incoming.suppressErrorNotice === true && !current.suppressErrorNotice;
    if (!acceptFinal && !recoverError && !advance && !suppress) {
      return state;
    }
    run = { ...current };
    if (advance) {
      run.seq = incomingSeq;
    }
    if (suppress) {
      run.suppressErrorNotice = true;
      run.errorMessage = undefined;
    }
    if (recoverError) {
      run.errorMessage = recoverError;
      if (incoming.errorKind) {
        run.errorKind = incoming.errorKind;
      }
    }
    if (acceptFinal) {
      if (empty || !previous) {
        run.message = incoming.message;
        if (incoming.status === "completed") {
          run.receiptPrefix = readReceiptPrefix(incoming);
        }
      }
      run.acceptedFinalMessageIdentities = [
        ...(previous ?? (first ? [first] : [])),
        finalIdentity,
      ].slice(-MAX_ACCEPTED_FINAL_MESSAGES_PER_RUN);
    }
  } else {
    run = { ...(resumesErrorProjection ? {} : current), ...incoming, seq: incomingSeq };
    if (incomingErrorMessage || incoming.suppressErrorNotice) {
      run.errorMessage = incomingErrorMessage ?? undefined;
    } else if (incoming.errorMessage !== undefined) {
      delete run.errorMessage;
    }
    if (finalIdentity) {
      run.acceptedFinalMessageIdentities = [finalIdentity];
    }
    const prefix = incoming.status === "completed" && readReceiptPrefix(incoming);
    if (prefix) {
      run.receiptPrefix = prefix;
    }
  }
  const resumedState = resumesErrorProjection
    ? withEntries(
        state,
        state.entries.filter(
          (entry) =>
            !(
              (entry.identity?.runId === incoming.runId || entry.message === current.message) &&
              (readRecord(entry.message)?.stopReason === "error" ||
                entry.message === current.message) &&
              isSessionProjectionErrorMessage(entry.message, current.errorMessage)
            ),
        ),
      )
    : state;
  let otherRuns = state.runs;
  if (current?.status === "streaming" && incoming.status !== "streaming") {
    const { [incoming.runId]: _current, ...remaining } = state.runs;
    otherRuns = remaining;
  }
  const runs = { ...otherRuns, [incoming.runId]: run };
  const next = {
    ...resumedState,
    runs: current?.status === run.status ? runs : retainSessionProjectionRuns(runs),
  };
  if (next.runs !== runs) {
    let entries: SessionProjectionEntry[] | undefined;
    for (let i = 1; i < next.entries.length; i++) {
      const id = next.entries[i]?.identity;
      if (!id?.runId || next.runs[id.runId]) {
        continue;
      }
      const prefix = runs[id.runId]?.receiptPrefix;
      if (
        prefix &&
        prefix.entry === next.entries[i - 1] &&
        matchesReceiptTarget(prefix.marker, id)
      ) {
        entries ??= next.entries.slice();
        entries[i - 1] = createEntry({
          ...readRecord(prefix.entry.message),
          __openclaw: prefix.marker,
        });
      }
    }
    if (entries) {
      return withEntries(next, entries);
    }
  }
  return run.receiptPrefix !== current?.receiptPrefix ? withEntries(next, next.entries) : next;
}

export function reduceSessionProjection(
  state: SessionProjectionState,
  event: SessionProjectionEvent,
): SessionProjectionState {
  const scope = copyDefined<SessionProjectionScope>(
    { ...event.scope },
    event,
    SESSION_PROJECTION_SCOPE_KEYS,
  );
  if (event.type === "messagePersisted") {
    return projectLiveSessionMessage(state, event.message, event.envelope ?? event, scope);
  }
  if (event.type === "snapshotLoaded") {
    return scopesMatch(state.scope, scope)
      ? reconcileSessionProjectionSnapshot(state, event.messages, scope, event.options)
      : state;
  }
  if (event.type === "sessionReset") {
    const { sessionKey, sessionId, agentId } = state.scope;
    return scopesMatch({ sessionKey, sessionId, agentId }, scope)
      ? createSessionProjection({ ...state.scope, ...scope })
      : state;
  }
  if (!scopesMatch(state.scope, scope)) {
    return state;
  }
  switch (event.type) {
    case "sendPending": {
      const pendingRunId = normalizeSessionProjectionRunId(event.idempotencyKey ?? event.runId);
      const incoming = createEntry(event.message, { pendingRunId });
      if (!pendingRunId || !incoming.identity) {
        return state;
      }
      const seed = state.entries.find((entry) => entry.message === event.message);
      if (
        seed &&
        !seed.pending &&
        incoming.identity.id === null &&
        !incoming.identity.isImported &&
        incoming.identity.runId === pendingRunId
      ) {
        return withEntries(
          state,
          state.entries.map((entry) =>
            entry === seed ? { ...seed, pending: true, pendingRunId } : entry,
          ),
        );
      }
      return seed || state.entries.some(matchesEntry(incoming))
        ? state
        : withEntries(state, insertEntry(state.entries, incoming, state.runs));
    }
    case "sendAcknowledged": {
      const runId = normalizeSessionProjectionRunId(event.idempotencyKey ?? event.runId);
      const previousRunId = normalizeSessionProjectionRunId(event.previousRunId);
      if (!runId || !previousRunId || previousRunId === runId) {
        return state;
      }
      let changed = false;
      const entries = state.entries.flatMap((entry) => {
        if (!entry.pending || entry.pendingRunId !== previousRunId) {
          return [entry];
        }
        changed = true;
        const rekeyed = { ...entry, pendingRunId: runId };
        const matches = matchesEntry(rekeyed);
        return state.entries.some((candidate) => !candidate.pending && matches(candidate))
          ? []
          : [rekeyed];
      });
      return changed ? withEntries(state, entries) : state;
    }
    case "sendFailed": {
      const runId = normalizeSessionProjectionRunId(event.runId);
      const entries = state.entries.filter(
        (entry) => !entry.pending || entry.pendingRunId !== runId,
      );
      return entries.length === state.entries.length ? state : withEntries(state, entries);
    }
    case "runDelta":
      return updateRun(state, {
        runId: event.runId,
        seq: event.seq,
        status: "streaming",
        ...(event.message === undefined
          ? {}
          : { message: event.message, eventSeq: event.eventSeq }),
      });
    case "runTerminal": {
      const run: SessionProjectionRun = {
        runId: event.runId,
        status: event.status,
        seq: event.seq,
      };
      return updateRun(
        state,
        copyDefined(run, event, [
          "message",
          "stopReason",
          "errorKind",
          "suppressErrorNotice",
          "errorMessage",
        ]),
      );
    }
    case "transportGap":
      return state.hasTransportGap ? state : { ...state, hasTransportGap: true };
    case "reconnected":
      return state;
    default:
      return state;
  }
}
