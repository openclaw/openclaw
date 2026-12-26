import { normalizeAgentRunTerminalDeliverySnapshot } from "../../agents/agent-run-terminal-delivery.js";
import {
  AGENT_RUN_TERMINAL_RETRY_GRACE_MS,
  buildAgentRunTerminalOutcome,
  buildAgentRunTerminalOutcomeFromLifecycleEvent,
  hasExecutionSettlement,
  isStickyAgentRunTerminalOutcome,
  mergeAgentRunTerminalOutcome,
} from "../../agents/agent-run-terminal-outcome.js";
import { normalizeAgentRunTerminalReceipt } from "../../agents/agent-run-terminal-receipt.js";
import {
  mergeAgentRunTerminalReplySnapshot,
  normalizeAgentRunTerminalReplySnapshot,
} from "../../agents/agent-run-terminal-reply.js";
import { onAgentEvent, type AgentEventPayload } from "../../infra/agent-events.js";
import {
  getAgentRunContext,
  getAgentRunLifecycleGeneration,
} from "../../infra/agent-run-registry.js";
import type { ChatRef } from "../../sessions/chat-ref.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { setSafeTimeout } from "../../utils/timer-delay.js";
import type { DedupeEntry } from "../server-shared.js";
import { parseDedupeObservation } from "./agent-job-dedupe-observation.js";
import type { AgentJobObservation, AgentJobSession, AgentJobTerminalSnapshot } from "./types.js";

const AGENT_RUN_CACHE_TTL_MS = 10 * 60_000;
const AGENT_RUN_CACHE_MAX_ENTRIES = 5_000;

type AgentJobSource = "agent" | "chat" | "lifecycle";
type StoredAgentJobSnapshot = Omit<AgentJobTerminalSnapshot, "pendingError"> & {
  pendingError?: never;
};
type AgentRunObservation = StoredAgentJobSnapshot & {
  session?: AgentJobSession;
  runId: string;
  source: AgentJobSource;
  recordedAt: number;
  version: number;
};
type AgentRunSnapshot = AgentRunObservation & { cachedAt: number };
type PendingAgentRunTerminal = {
  phase: "end" | "error";
  snapshot: AgentRunObservation;
  timer?: NodeJS.Timeout;
};
type AgentJobRecord = {
  cachedAt: number;
  snapshotsBySource: Map<AgentJobSource, AgentRunSnapshot>;
};
type AgentJobWaiter = (lifecycleReset?: boolean) => void;

type AgentJobState = {
  jobs: Map<string, AgentJobRecord>;
  oldestCachedAt: number;
  runStarts: Map<string, number>;
  pendingTerminals: Map<string, PendingAgentRunTerminal>;
  waiters: Map<string, Set<AgentJobWaiter>>;
  resumes: Map<string, { runId: string; at: number }>;
  resumeWaiters: Map<string, Set<() => void>>;
  resumedReplies: Map<string, { payloads: unknown[]; at: number }>;
  resumedReplyWaiters: Map<string, Set<() => void>>;
  version: number;
};

const agentJobState = resolveGlobalSingleton<AgentJobState>(
  Symbol.for("openclaw.agentJobState"),
  () => ({
    jobs: new Map(),
    oldestCachedAt: Infinity,
    runStarts: new Map(),
    pendingTerminals: new Map(),
    waiters: new Map(),
    resumes: new Map(),
    resumeWaiters: new Map(),
    resumedReplies: new Map(),
    resumedReplyWaiters: new Map(),
    version: 0,
  }),
  (state) => {
    for (const pending of state.pendingTerminals.values()) {
      clearTimeout(pending.timer);
    }
    state.jobs.clear();
    state.oldestCachedAt = Infinity;
    state.runStarts.clear();
    state.pendingTerminals.clear();
    state.resumes.clear();
    state.resumedReplies.clear();
    const waiters = Array.from(state.waiters.values()).flatMap((entries) => Array.from(entries));
    state.waiters.clear();
    for (const waiter of waiters) {
      waiter(true);
    }
    const resumeWaiters = [state.resumeWaiters, state.resumedReplyWaiters].flatMap((map) =>
      Array.from(map.values()).flatMap((set) => Array.from(set)),
    );
    state.resumeWaiters.clear();
    state.resumedReplyWaiters.clear();
    for (const waiter of resumeWaiters) {
      waiter();
    }
  },
);
const agentJobs = agentJobState.jobs;
const agentRunStarts = agentJobState.runStarts;
const pendingAgentRunTerminals = agentJobState.pendingTerminals;
const agentRunWaiters = agentJobState.waiters;
const agentRunResumes = agentJobState.resumes;
const agentRunResumeWaiters = agentJobState.resumeWaiters;
const resumedAgentRunReplies = agentJobState.resumedReplies;
const resumedAgentRunReplyWaiters = agentJobState.resumedReplyWaiters;
let agentRunListenerStarted = false;

export function captureAgentJobSession(
  routing:
    | Pick<AgentEventPayload, "sessionKey" | "sessionId" | "agentId" | "lifecycleGeneration">
    | undefined,
): AgentJobSession | undefined {
  if (!routing?.sessionKey || !routing.sessionId || !routing.lifecycleGeneration) {
    return undefined;
  }
  return {
    sessionKey: routing.sessionKey,
    sessionId: routing.sessionId,
    agentId: routing.agentId,
    lifecycleGeneration: routing.lifecycleGeneration,
  };
}

export function getAgentJobSession(
  runId: string,
  source?: "chat",
): Readonly<AgentJobSession> | undefined {
  pruneAgentRunCache();
  const job = agentJobs.get(runId);
  const session =
    (job && getCanonicalAgentRunSnapshot(job.snapshotsBySource, source)?.session) ??
    (source ? undefined : pendingAgentRunTerminals.get(runId)?.snapshot.session);
  return session?.lifecycleGeneration === getAgentRunLifecycleGeneration() ? session : undefined;
}

function nextAgentRunVersion(): number {
  agentJobState.version += 1;
  return agentJobState.version;
}

function pruneAgentRunCache(now = Date.now()) {
  if (now - agentJobState.oldestCachedAt <= AGENT_RUN_CACHE_TTL_MS) {
    return;
  }
  let oldestCachedAt = Infinity;
  for (const [runId, job] of agentJobs) {
    if (now - job.cachedAt <= AGENT_RUN_CACHE_TTL_MS) {
      oldestCachedAt = Math.min(oldestCachedAt, job.cachedAt);
      continue;
    }
    agentJobs.delete(runId);
  }
  agentJobState.oldestCachedAt = oldestCachedAt;
}

function enforceAgentRunCacheMaxEntries() {
  if (agentJobs.size <= AGENT_RUN_CACHE_MAX_ENTRIES) {
    return;
  }
  const toRemove = agentJobs.size - AGENT_RUN_CACHE_MAX_ENTRIES;
  let removed = 0;
  for (const runId of agentJobs.keys()) {
    if (removed >= toRemove) {
      break;
    }
    if ((agentRunWaiters.get(runId)?.size ?? 0) > 0) {
      continue;
    }
    agentJobs.delete(runId);
    removed += 1;
  }
}

function shouldPreserveTerminalSnapshot(
  existing: StoredAgentJobSnapshot,
  incoming: StoredAgentJobSnapshot,
): boolean {
  const existingOutcome = buildAgentRunTerminalOutcome(existing);
  const incomingOutcome = buildAgentRunTerminalOutcome(incoming);
  return mergeAgentRunTerminalOutcome(existingOutcome, incomingOutcome) === existingOutcome;
}

function sameAgentJobSession(
  left: Readonly<AgentJobSession> | undefined,
  right: Readonly<AgentJobSession> | undefined,
): boolean {
  return (
    left?.sessionKey === right?.sessionKey &&
    left?.sessionId === right?.sessionId &&
    left?.agentId === right?.agentId &&
    left?.lifecycleGeneration === right?.lifecycleGeneration
  );
}

function mergeSnapshot(
  existing: AgentRunSnapshot | undefined,
  incoming: AgentRunSnapshot,
): AgentRunSnapshot {
  if (!existing) {
    return incoming;
  }
  const canonical = shouldPreserveTerminalSnapshot(existing, incoming) ? existing : incoming;
  if (!sameAgentJobSession(existing.session, incoming.session)) {
    return canonical;
  }
  const terminalReply = mergeAgentRunTerminalReplySnapshot(
    existing.terminalReply,
    incoming.terminalReply,
  );
  const terminalDelivery = incoming.terminalDelivery ?? existing.terminalDelivery;
  const terminalReceipt = incoming.terminalReceipt ?? existing.terminalReceipt;
  return {
    ...canonical,
    ...(terminalDelivery ? { terminalDelivery } : {}),
    ...(terminalReceipt ? { terminalReceipt } : {}),
    ...(terminalReply ? { terminalReply } : {}),
    cachedAt: incoming.cachedAt,
    recordedAt: incoming.recordedAt,
    version: incoming.version,
  };
}

function recordAgentRunSnapshot(
  snapshot: Omit<AgentRunObservation, "version">,
  version = nextAgentRunVersion(),
) {
  const entry = { ...snapshot, cachedAt: Date.now(), version };
  pruneAgentRunCache(entry.cachedAt);

  const existing = agentJobs.get(entry.runId);
  const snapshotsBySource =
    existing?.snapshotsBySource ?? new Map<AgentJobSource, AgentRunSnapshot>();
  const sourceSnapshot = mergeSnapshot(snapshotsBySource.get(entry.source), entry);
  snapshotsBySource.set(entry.source, sourceSnapshot);
  agentJobs.set(entry.runId, {
    cachedAt: entry.cachedAt,
    snapshotsBySource,
  });
  agentJobState.oldestCachedAt = Math.min(agentJobState.oldestCachedAt, entry.cachedAt);
  enforceAgentRunCacheMaxEntries();
  for (const waiter of agentRunWaiters.get(entry.runId) ?? []) {
    waiter();
  }
}

export function recordYieldedAgentJobStop(
  chat: ChatRef,
  event: Pick<AgentEventPayload, "runId" | "sessionId" | "lifecycleGeneration" | "data">,
) {
  const session = getAgentJobSession(event.runId) ?? captureAgentJobSession({ ...chat, ...event });
  if (
    session?.sessionKey !== chat.sessionKey ||
    (session.agentId && session.agentId !== chat.agentId)
  ) {
    return;
  }
  const snapshot = createSnapshotFromLifecycleEvent({
    runId: event.runId,
    phase: "end",
    data: event.data,
    session,
  });
  recordAgentRunSnapshot(snapshot, snapshot.version);
}

function clearPendingAgentRunTerminals(runId: string) {
  clearTimeout(pendingAgentRunTerminals.get(runId)?.timer);
  pendingAgentRunTerminals.delete(runId);
}

export function beginAgentJob(runId: string, startedAt?: number) {
  nextAgentRunVersion();
  clearPendingAgentRunTerminals(runId);
  agentJobs.delete(runId);
  agentRunResumes.delete(runId);
  resumedAgentRunReplies.delete(runId);
  if (startedAt !== undefined) {
    agentRunStarts.set(runId, startedAt);
  }
}

function mergePendingAgentRunTerminal(snapshot: AgentRunObservation): AgentRunObservation {
  const pending = pendingAgentRunTerminals.get(snapshot.runId)?.snapshot;
  return pending && shouldPreserveTerminalSnapshot(pending, snapshot) ? pending : snapshot;
}

function schedulePendingAgentRunTerminal(
  phase: PendingAgentRunTerminal["phase"],
  snapshot: AgentRunObservation,
) {
  const terminalSnapshot = mergePendingAgentRunTerminal(snapshot);
  if (terminalSnapshot !== snapshot) {
    terminalSnapshot.version = snapshot.version;
    return;
  }
  const replacesPendingTimeout = pendingAgentRunTerminals.get(snapshot.runId)?.phase === "end";
  clearPendingAgentRunTerminals(snapshot.runId);
  const timer = setSafeTimeout(() => {
    const pending = pendingAgentRunTerminals.get(snapshot.runId);
    if (!pending || pending.timer !== timer) {
      return;
    }
    if (
      pending.phase === "error" &&
      !replacesPendingTimeout &&
      buildAgentRunTerminalOutcome(pending.snapshot).reason === "failed" &&
      agentRunWaiters.has(snapshot.runId)
    ) {
      pending.timer = undefined;
      return;
    }
    pendingAgentRunTerminals.delete(snapshot.runId);
    recordAgentRunSnapshot(pending.snapshot, pending.snapshot.version);
  }, AGENT_RUN_TERMINAL_RETRY_GRACE_MS).unref();
  pendingAgentRunTerminals.set(snapshot.runId, { phase, snapshot, timer });
}

function createPendingErrorTimeoutSnapshot(snapshot: AgentJobObservation): AgentJobObservation {
  return {
    status: "timeout",
    startedAt: snapshot.startedAt,
    error: snapshot.error,
    pendingError: true,
    session: snapshot.session,
    ...(snapshot.providerStarted !== undefined
      ? { providerStarted: snapshot.providerStarted }
      : {}),
    ...(snapshot.terminalDelivery ? { terminalDelivery: snapshot.terminalDelivery } : {}),
  };
}

function createSnapshotFromLifecycleEvent(params: {
  runId: string;
  phase: "end" | "error";
  data?: Record<string, unknown>;
  session?: AgentJobSession;
}): AgentRunObservation {
  const { runId, phase, data } = params;
  const startedAt =
    typeof data?.startedAt === "number" ? data.startedAt : agentRunStarts.get(runId);
  const endedAt = typeof data?.endedAt === "number" ? data.endedAt : undefined;
  const terminalOutcome = buildAgentRunTerminalOutcomeFromLifecycleEvent({
    phase,
    data,
    startedAt,
    endedAt,
  });
  const legacyBareAbort =
    !hasExecutionSettlement(data) &&
    terminalOutcome.reason === "aborted" &&
    data?.stopReason == null &&
    data?.status == null;
  const terminalDelivery = normalizeAgentRunTerminalDeliverySnapshot(data?.terminalDelivery);
  const terminalReply = normalizeAgentRunTerminalReplySnapshot(data?.terminalReply);
  const normalizedTerminalReceipt = normalizeAgentRunTerminalReceipt(data?.terminalReceipt);
  const terminalReceipt =
    normalizedTerminalReceipt?.runId === runId ? normalizedTerminalReceipt : undefined;
  return {
    runId,
    source: "lifecycle",
    session: params.session,
    recordedAt: Date.now(),
    status: legacyBareAbort ? "timeout" : terminalOutcome.status,
    startedAt,
    endedAt,
    error: legacyBareAbort ? undefined : terminalOutcome.error,
    stopReason: legacyBareAbort ? undefined : terminalOutcome.stopReason,
    livenessState: terminalOutcome.livenessState,
    ...(data?.yielded === true ? { yielded: true } : {}),
    ...(terminalOutcome.timeoutPhase ? { timeoutPhase: terminalOutcome.timeoutPhase } : {}),
    ...(terminalOutcome.providerStarted !== undefined
      ? { providerStarted: terminalOutcome.providerStarted }
      : {}),
    ...(terminalDelivery ? { terminalDelivery } : {}),
    ...(terminalReply ? { terminalReply } : {}),
    ...(terminalReceipt ? { terminalReceipt } : {}),
    version: nextAgentRunVersion(),
  };
}

function ensureAgentRunListener() {
  if (agentRunListenerStarted) {
    return;
  }
  agentRunListenerStarted = true;
  onAgentEvent((evt) => {
    if (!evt || evt.stream !== "lifecycle") {
      return;
    }
    const phase = evt.data?.phase;
    if (phase === "start") {
      const startedAt = typeof evt.data?.startedAt === "number" ? evt.data.startedAt : Date.now();
      beginAgentJob(evt.runId, startedAt);
      const resumed = getAgentRunContext(evt.runId)?.resumesRunId;
      if (resumed) {
        recordAgentRunResume(resumed, evt.runId);
      }
      return;
    }
    if (phase !== "end" && phase !== "error") {
      return;
    }
    const snapshot = createSnapshotFromLifecycleEvent({
      runId: evt.runId,
      phase,
      data: evt.data,
      session: captureAgentJobSession(evt),
    });
    agentRunStarts.delete(evt.runId);
    const executionSettled = hasExecutionSettlement(evt.data);
    if (
      !executionSettled &&
      (phase === "error"
        ? evt.data?.fallbackExhaustedFailure !== true
        : snapshot.status === "timeout")
    ) {
      schedulePendingAgentRunTerminal(phase, snapshot);
      return;
    }
    const terminalSnapshot = mergePendingAgentRunTerminal(snapshot);
    clearPendingAgentRunTerminals(evt.runId);
    recordAgentRunSnapshot(terminalSnapshot, snapshot.version);
  });
}

function parseDedupeKey(key: string): { runId: string; source: "agent" | "chat" } | undefined {
  const separator = key.indexOf(":");
  if (separator === -1) {
    return undefined;
  }
  const source = key.slice(0, separator);
  const runId = key.slice(separator + 1);
  if ((source !== "agent" && source !== "chat") || !runId) {
    return undefined;
  }
  return { runId, source };
}

export function setGatewayDedupeEntry(params: {
  dedupe: Map<string, DedupeEntry>;
  key: string;
  entry: DedupeEntry;
  startNewAttempt?: true;
  session?: Readonly<AgentJobSession>;
}) {
  pruneAgentRunCache();
  const key = parseDedupeKey(params.key);
  const lifecycle = key && agentJobs.get(key.runId)?.snapshotsBySource.get("lifecycle");
  const execution =
    lifecycle && sameAgentJobSession(lifecycle.session, params.session) ? lifecycle : undefined;
  const existing = params.dedupe.get(params.key);
  const existingObservation = existing ? parseDedupeObservation(existing) : undefined;
  const incomingObservation = parseDedupeObservation(params.entry, execution);
  const existingOutcome =
    existingObservation?.state === "terminal"
      ? buildAgentRunTerminalOutcome(existingObservation.snapshot)
      : undefined;
  const incomingOutcome =
    incomingObservation.state === "terminal"
      ? buildAgentRunTerminalOutcome(incomingObservation.snapshot)
      : undefined;
  if (
    existingOutcome &&
    isStickyAgentRunTerminalOutcome(existingOutcome) &&
    !(params.startNewAttempt && incomingObservation.state === "active") &&
    (!incomingOutcome ||
      mergeAgentRunTerminalOutcome(existingOutcome, incomingOutcome) === existingOutcome)
  ) {
    return;
  }

  const entry = existing?.requestIdentity
    ? { ...params.entry, requestIdentity: existing.requestIdentity }
    : params.entry;
  params.dedupe.set(params.key, entry);
  if (!key) {
    return;
  }
  if (incomingObservation.state === "active") {
    beginAgentJob(key.runId);
    for (const waiter of agentRunWaiters.get(key.runId) ?? []) {
      waiter();
    }
    return;
  }
  if (incomingObservation.state === "terminal") {
    if (
      key.source === "chat" &&
      incomingObservation.snapshot.status === "ok" &&
      lifecycle?.status === "ok" &&
      lifecycle.yielded === true
    ) {
      incomingObservation.snapshot.yielded = true;
      incomingObservation.snapshot.livenessState = lifecycle.livenessState;
    }
    recordAgentRunSnapshot({
      ...incomingObservation.snapshot,
      runId: key.runId,
      source: key.source,
      session: params.session ? { ...params.session } : undefined,
      recordedAt: params.entry.ts,
    });
  }
}

function mergeAgentRunSnapshotsByFreshness(
  left: AgentRunSnapshot | undefined,
  right: AgentRunSnapshot | undefined,
  clock: "recordedAt" | "version",
): AgentRunSnapshot | undefined {
  if (!left || !right) {
    return left ?? right;
  }
  return right[clock] > left[clock] ? mergeSnapshot(left, right) : mergeSnapshot(right, left);
}

function getCanonicalAgentRunSnapshot(
  snapshotsBySource: Map<AgentJobSource, AgentRunSnapshot>,
  source?: "agent" | "chat",
): AgentRunSnapshot | undefined {
  const dedupe = source
    ? snapshotsBySource.get(source)
    : mergeAgentRunSnapshotsByFreshness(
        snapshotsBySource.get("agent"),
        snapshotsBySource.get("chat"),
        "recordedAt",
      );
  if (source && !dedupe) {
    return undefined;
  }
  return mergeAgentRunSnapshotsByFreshness(snapshotsBySource.get("lifecycle"), dedupe, "version");
}

function getAgentRunSnapshot(params: {
  runId: string;
  source?: "agent" | "chat";
}): AgentRunSnapshot | undefined {
  pruneAgentRunCache();
  const job = agentJobs.get(params.runId);
  return job ? getCanonicalAgentRunSnapshot(job.snapshotsBySource, params.source) : undefined;
}

function recordTimed<T extends { at: number }>(
  entries: Map<string, T>,
  waiters: Map<string, Set<() => void>>,
  key: string,
  entry: T,
) {
  for (const [stale, value] of entries) {
    if (entry.at - value.at > AGENT_RUN_CACHE_TTL_MS) {
      entries.delete(stale);
    }
  }
  entries.set(key, entry);
  for (const waiter of waiters.get(key) ?? []) {
    waiter();
  }
}

function readTimed<T extends { at: number }>(entries: Map<string, T>, key: string) {
  const entry = entries.get(key);
  return entry && Date.now() - entry.at <= AGENT_RUN_CACHE_TTL_MS ? entry : undefined;
}

function addTimedWaiter(waiters: Map<string, Set<() => void>>, key: string, waiter: () => void) {
  ensureAgentRunListener();
  const entries = waiters.get(key) ?? new Set<() => void>();
  entries.add(waiter);
  waiters.set(key, entries);
  return () => {
    entries.delete(waiter);
    if (entries.size === 0) {
      waiters.delete(key);
    }
  };
}

function recordAgentRunResume(yieldedRunId: string, runId: string) {
  recordTimed(agentRunResumes, agentRunResumeWaiters, yieldedRunId, { runId, at: Date.now() });
}

export function readAgentRunResume(yieldedRunId: string): string | undefined {
  return readTimed(agentRunResumes, yieldedRunId)?.runId;
}

export function onAgentRunResume(yieldedRunId: string, waiter: () => void): () => void {
  return addTimedWaiter(agentRunResumeWaiters, yieldedRunId, waiter);
}

export function recordResumedAgentRunReply(runId: string, payloads: readonly unknown[]) {
  recordTimed(resumedAgentRunReplies, resumedAgentRunReplyWaiters, runId, {
    payloads: [...payloads],
    at: Date.now(),
  });
}

export function readResumedAgentRunReply(runId: string): unknown[] | undefined {
  return readTimed(resumedAgentRunReplies, runId)?.payloads;
}

export function onResumedAgentRunReply(runId: string, waiter: () => void): () => void {
  return addTimedWaiter(resumedAgentRunReplyWaiters, runId, waiter);
}

export function retainAgentJob(runId: string) {
  const job = agentJobs.get(runId);
  if (job) {
    job.cachedAt = Date.now();
  }
}

function addAgentRunWaiter(runId: string, waiter: AgentJobWaiter): () => void {
  const waiters = agentRunWaiters.get(runId) ?? new Set<AgentJobWaiter>();
  waiters.add(waiter);
  agentRunWaiters.set(runId, waiters);
  return () => {
    waiters.delete(waiter);
    if (waiters.size === 0) {
      agentRunWaiters.delete(runId);
      const pendingError = pendingAgentRunTerminals.get(runId);
      if (pendingError?.phase === "error" && !pendingError.timer) {
        pendingAgentRunTerminals.delete(runId);
        recordAgentRunSnapshot(pendingError.snapshot, pendingError.snapshot.version);
      }
    }
  };
}

export function projectAgentJobObservation(snapshot: AgentJobObservation): AgentJobObservation {
  return {
    session: snapshot.session,
    status: snapshot.status,
    startedAt: snapshot.startedAt,
    endedAt: snapshot.endedAt,
    error: snapshot.error,
    stopReason: snapshot.stopReason,
    livenessState: snapshot.livenessState,
    yielded: snapshot.yielded,
    pendingError: snapshot.pendingError,
    timeoutPhase: snapshot.timeoutPhase,
    providerStarted: snapshot.providerStarted,
    ...(snapshot.terminalDelivery ? { terminalDelivery: snapshot.terminalDelivery } : {}),
    payloads: snapshot.payloads,
    terminalReceipt: snapshot.terminalReceipt,
    terminalReply: snapshot.terminalReply,
  };
}

export async function waitForAgentJob(params: {
  runId: string;
  timeoutMs: number;
  source?: "agent" | "chat";
  canRestoreCompletion?: () => boolean;
  readRestoredCompletion?: () => Promise<AgentJobObservation | undefined> | undefined;
  stopWaiting?: () => boolean;
}): Promise<AgentJobObservation | null> {
  ensureAgentRunListener();
  const cached = getAgentRunSnapshot(params);
  if (cached) {
    return projectAgentJobObservation(cached);
  }
  const signal = getAsyncWorkSignal();
  if (signal?.aborted) {
    return null;
  }
  const mayRestore = () =>
    params.canRestoreCompletion?.() &&
    !pendingAgentRunTerminals.has(params.runId) &&
    !agentRunStarts.has(params.runId);
  const readRecovery = () => (mayRestore() ? params.readRestoredCompletion?.() : undefined);
  const currentRecovery = (restored: AgentJobObservation | undefined) => {
    const published = getAgentRunSnapshot(params);
    return published
      ? projectAgentJobObservation(published)
      : restored && mayRestore()
        ? restored
        : null;
  };
  if (params.timeoutMs <= 0) {
    let restored: AgentJobObservation | undefined;
    try {
      const recovery = readRecovery();
      if (!recovery) {
        return null;
      }
      restored = await recovery;
    } catch {}
    return currentRecovery(restored);
  }

  return await new Promise((resolve) => {
    let settled = false;
    let removeWaiter = () => {};
    const finish = (snapshot: AgentJobObservation | null) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutHandle);
      signal?.removeEventListener("abort", onClose);
      removeWaiter();
      resolve(snapshot);
    };
    const onClose = () => finish(null);
    const onWake = (lifecycleReset = false) => {
      if (lifecycleReset) {
        finish({ status: "timeout", timeoutPhase: "gateway_draining" });
        return;
      }
      if (params.stopWaiting?.()) {
        finish(null);
        return;
      }
      const snapshot = getAgentRunSnapshot(params);
      if (snapshot) {
        finish(projectAgentJobObservation(snapshot));
      }
    };
    removeWaiter = addAgentRunWaiter(params.runId, onWake);
    const timeoutHandle = setSafeTimeout(() => {
      if (!params.source) {
        const pending = pendingAgentRunTerminals.get(params.runId);
        const snapshot = pending?.snapshot;
        if (pending?.phase === "error") {
          finish(
            !pending.timer ||
              isStickyAgentRunTerminalOutcome(buildAgentRunTerminalOutcome(pending.snapshot))
              ? projectAgentJobObservation(pending.snapshot)
              : createPendingErrorTimeoutSnapshot(pending.snapshot),
          );
          return;
        }
        if (snapshot && buildAgentRunTerminalOutcome(snapshot).reason === "hard_timeout") {
          finish(projectAgentJobObservation(snapshot));
          return;
        }
      }
      finish(null);
    }, params.timeoutMs).unref();
    signal?.addEventListener("abort", onClose, { once: true });
    if (signal?.aborted) {
      onClose();
    } else {
      onWake();
      if (!settled) {
        void readRecovery()?.then(
          (restored) => {
            if (!settled) {
              const snapshot = currentRecovery(restored);
              if (snapshot) {
                finish(snapshot);
              }
            }
          },
          () => {},
        );
      }
    }
  });
}

ensureAgentRunListener();
