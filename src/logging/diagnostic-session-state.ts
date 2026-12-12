import { isIncognitoSessionKey } from "../shared/incognito-session-key.js";

export type SessionStateValue = "idle" | "processing" | "waiting";

export type SessionState = {
  sessionId?: string;
  sessionKey?: string;
  sessionFile?: string;
  lastActivity: number;
  generation?: number;
  stuckSince?: number;
  lastStuckWarnAgeMs?: number;
  lastLongRunningWarnAgeMs?: number;
  state: SessionStateValue;
  queueDepth: number;
  activeQueuedTurn?: boolean;
  commandPollCounts?: Map<string, { count: number; lastPollAt: number }>;
  reasoningSuppressedModels?: Map<string, string>;
};

export type SessionRef = {
  sessionId?: string;
  sessionKey?: string;
  sessionFile?: string;
};

export const diagnosticSessionStates = new Map<string, SessionState>();

const SESSION_STATE_TTL_MS = 30 * 60 * 1000;
const SESSION_STATE_PRUNE_INTERVAL_MS = 60 * 1000;
const SESSION_STATE_MAX_ENTRIES = 2000;
const MAX_REASONING_SUPPRESSED_MODELS = 16;

let lastSessionPruneAt = 0;

export function pruneDiagnosticSessionStates(now = Date.now(), force = false): void {
  const shouldPruneForSize = diagnosticSessionStates.size > SESSION_STATE_MAX_ENTRIES;
  if (!force && !shouldPruneForSize && now - lastSessionPruneAt < SESSION_STATE_PRUNE_INTERVAL_MS) {
    return;
  }
  lastSessionPruneAt = now;

  let trackOldest = diagnosticSessionStates.size === SESSION_STATE_MAX_ENTRIES + 1;
  let oldest: [string, SessionState] | undefined;
  for (const entry of diagnosticSessionStates.entries()) {
    const [key, state] = entry;
    const ageMs = now - state.lastActivity;
    const isIdle = state.state === "idle";
    if (isIdle && state.queueDepth <= 0 && ageMs > SESSION_STATE_TTL_MS) {
      diagnosticSessionStates.delete(key);
      trackOldest = false;
    } else if (trackOldest && (!oldest || state.lastActivity < oldest[1].lastActivity)) {
      oldest = entry;
    }
  }

  if (diagnosticSessionStates.size <= SESSION_STATE_MAX_ENTRIES) {
    return;
  }
  // Insertions normally exceed the cap by one; equal ages keep Map order.
  if (oldest) {
    diagnosticSessionStates.delete(oldest[0]);
    return;
  }
  const ordered = Array.from(diagnosticSessionStates.entries()).toSorted(
    (a, b) => a[1].lastActivity - b[1].lastActivity,
  );
  for (const [key] of ordered) {
    diagnosticSessionStates.delete(key);
    if (diagnosticSessionStates.size <= SESSION_STATE_MAX_ENTRIES) {
      break;
    }
  }
}

function resolveSessionKey({ sessionKey, sessionId }: SessionRef) {
  return sessionKey ?? sessionId ?? "unknown";
}

function findStateEntryBySessionId(sessionId: string): [string, SessionState] | undefined {
  for (const entry of diagnosticSessionStates.entries()) {
    const [, state] = entry;
    if (state.sessionId === sessionId) {
      return entry;
    }
  }
  return undefined;
}

function sessionStatePriority(state: SessionStateValue): number {
  const priorities = {
    idle: 0,
    waiting: 1,
    processing: 2,
  } satisfies Record<SessionStateValue, number>;
  return priorities[state];
}

function mergeSessionState(target: SessionState, source: SessionState): void {
  const sourceIsNewer = source.lastActivity > target.lastActivity;
  const sourceIsSameAgeAndMoreActive =
    source.lastActivity === target.lastActivity &&
    sessionStatePriority(source.state) > sessionStatePriority(target.state);
  target.sessionId ??= source.sessionId;
  target.sessionKey ??= source.sessionKey;
  if (source.sessionFile && (sourceIsNewer || !target.sessionFile)) {
    target.sessionFile = source.sessionFile;
  }
  if (sourceIsNewer || sourceIsSameAgeAndMoreActive) {
    target.state = source.state;
  }
  target.stuckSince = undefined;
  target.generation = Math.max(target.generation ?? 0, source.generation ?? 0);
  target.lastActivity = Math.max(target.lastActivity, source.lastActivity);
  // Queue depth is additive when session id/key aliases collapse into one diagnostic entry.
  target.queueDepth += source.queueDepth;
  target.activeQueuedTurn ||= source.activeQueuedTurn;
  target.lastStuckWarnAgeMs =
    target.lastStuckWarnAgeMs === undefined || source.lastStuckWarnAgeMs === undefined
      ? undefined
      : Math.max(target.lastStuckWarnAgeMs, source.lastStuckWarnAgeMs);
  target.lastLongRunningWarnAgeMs =
    target.lastLongRunningWarnAgeMs === undefined || source.lastLongRunningWarnAgeMs === undefined
      ? undefined
      : Math.max(target.lastLongRunningWarnAgeMs, source.lastLongRunningWarnAgeMs);
  if (source.commandPollCounts?.size) {
    const counts = (target.commandPollCounts ??= new Map());
    for (const [command, value] of source.commandPollCounts) {
      const existing = counts.get(command);
      if (!existing || value.lastPollAt > existing.lastPollAt) {
        counts.set(command, value);
      }
    }
  }
  if (source.reasoningSuppressedModels?.size) {
    const models = (target.reasoningSuppressedModels ??= new Map());
    for (const [key, model] of source.reasoningSuppressedModels) {
      if (models.size >= MAX_REASONING_SUPPRESSED_MODELS) {
        break;
      }
      models.set(key, model);
    }
  }
}

/** Gets or creates diagnostic state, merging aliases that share a session id. */
export function getDiagnosticSessionState(ref: SessionRef): SessionState {
  pruneDiagnosticSessionStates();
  const key = resolveSessionKey(ref);
  const direct = diagnosticSessionStates.get(key);
  if (ref.sessionId && direct?.sessionId && direct.sessionId !== ref.sessionId) {
    direct.reasoningSuppressedModels = undefined;
    direct.stuckSince = undefined;
  }
  // This owner merges id aliases before assigning them; an exact direct hit is already canonical.
  const sessionIdEntry =
    ref.sessionId && direct?.sessionId !== ref.sessionId
      ? findStateEntryBySessionId(ref.sessionId)
      : undefined;
  const existing = direct ?? sessionIdEntry?.[1];
  if (existing) {
    if (direct && sessionIdEntry && sessionIdEntry[1] !== direct) {
      // A run may learn its stable session key after an id-only state exists; merge instead of losing counters.
      mergeSessionState(direct, sessionIdEntry[1]);
      diagnosticSessionStates.delete(sessionIdEntry[0]);
    } else if (!direct && ref.sessionKey && sessionIdEntry) {
      diagnosticSessionStates.delete(sessionIdEntry[0]);
      diagnosticSessionStates.set(key, existing);
    }
    if (ref.sessionId) {
      existing.sessionId = ref.sessionId;
    }
    if (ref.sessionKey) {
      existing.sessionKey = ref.sessionKey;
    }
    if (ref.sessionFile) {
      existing.sessionFile = ref.sessionFile;
    }
    return existing;
  }
  const created: SessionState = {
    sessionId: ref.sessionId,
    sessionKey: ref.sessionKey,
    sessionFile: ref.sessionFile,
    lastActivity: Date.now(),
    generation: 0,
    state: "idle",
    queueDepth: 0,
  };
  diagnosticSessionStates.set(key, created);
  pruneDiagnosticSessionStates();
  return created;
}

function formatModelReasoningWarning(subject: string): string {
  return `${subject} emitted reasoning while configured reasoning: false; reasoning was hidden. Set reasoning: true on the model in models.providers.<provider>.models, or choose a non-thinking model.`;
}

/** Records presence only, with the same lifetime and bounds as other session diagnostics. */
export function recordReasoningSuppressedDiagnostic(
  ref: SessionRef,
  provider: string,
  model: string,
): string | undefined {
  const state = getDiagnosticSessionState(ref);
  const models = (state.reasoningSuppressedModels ??= new Map());
  const key = JSON.stringify([provider, model]);
  if (models.has(key) || models.size >= MAX_REASONING_SUPPRESSED_MODELS) {
    return undefined;
  }
  const label = JSON.stringify(`${provider}/${model}`.slice(0, 200));
  models.set(key, label);
  return formatModelReasoningWarning(`Model ${label}`);
}

export function readModelReasoningWarning(includeSensitive = true): string | undefined {
  pruneDiagnosticSessionStates();
  const models = new Set<string>();
  for (const state of diagnosticSessionStates.values()) {
    if (isIncognitoSessionKey(state.sessionKey)) {
      continue;
    }
    for (const model of state.reasoningSuppressedModels?.values() ?? []) {
      models.add(model);
      if (models.size === 4) {
        break;
      }
    }
    if (models.size === 4) {
      break;
    }
  }
  return models.size
    ? formatModelReasoningWarning(
        includeSensitive
          ? `Model${models.size > 1 ? "s" : ""} ${[...models].join(", ")}`
          : "A model",
      )
    : undefined;
}

/** Looks up diagnostic state without creating a new entry. */
export function peekDiagnosticSessionState(ref: SessionRef): SessionState | undefined {
  const key = resolveSessionKey(ref);
  return (
    diagnosticSessionStates.get(key) ??
    (ref.sessionId ? findStateEntryBySessionId(ref.sessionId)?.[1] : undefined)
  );
}

/** Classify optional output without admitting new diagnostic state. */
export function resolveDiagnosticSessionKey(ref: SessionRef): string | undefined {
  return ref.sessionKey ?? peekDiagnosticSessionState(ref)?.sessionKey;
}

export function isIncognitoDiagnosticSession(ref: SessionRef): boolean {
  return (
    isIncognitoSessionKey(ref.sessionKey) ||
    isIncognitoSessionKey(peekDiagnosticSessionState(ref)?.sessionKey)
  );
}

export function readStuckSessionHealth(includeSamples: boolean, now = Date.now()) {
  let stuckCount = 0;
  const stuckSamples: { sessionKey: string; idleMs: number }[] = [];
  for (const state of diagnosticSessionStates.values()) {
    if (state.stuckSince === undefined) {
      continue;
    }
    stuckCount++;
    if (!includeSamples || !state.sessionKey || isIncognitoDiagnosticSession(state)) {
      continue;
    }
    const sample = {
      sessionKey: state.sessionKey,
      idleMs: Math.floor(Math.max(0, now - state.stuckSince)),
    };
    const rank = stuckSamples.findIndex((other) => sample.idleMs > other.idleMs);
    if (rank !== -1 || stuckSamples.length < 5) {
      stuckSamples.splice(rank === -1 ? stuckSamples.length : rank, 0, sample);
      if (stuckSamples.length > 5) {
        stuckSamples.pop();
      }
    }
  }
  return includeSamples ? { stuckCount, stuckSamples } : { stuckCount };
}

/** Renews this observation and invalidates recovery captured before the progress. */
export function touchDiagnosticSessionState(state: SessionState): void {
  state.lastActivity = Date.now();
  state.generation = (state.generation ?? 0) + 1;
  state.stuckSince = undefined;
  state.lastStuckWarnAgeMs = undefined;
  state.lastLongRunningWarnAgeMs = undefined;
}

/** Retires collector observations without resetting independent tool-loop or poll policy. */
export function retireDiagnosticSessionObservations(): void {
  for (const state of diagnosticSessionStates.values()) {
    state.generation = (state.generation ?? 0) + 1;
    state.state = "idle";
    state.queueDepth = 0;
    state.activeQueuedTurn = false;
    state.lastActivity = Date.now();
    state.stuckSince = undefined;
    state.lastStuckWarnAgeMs = undefined;
    state.lastLongRunningWarnAgeMs = undefined;
  }
}

/** @internal Test-support reset; see diagnostic.test-support.ts. */
export function resetDiagnosticSessionStateForTest(): void {
  diagnosticSessionStates.clear();
  lastSessionPruneAt = 0;
}

export function isDiagnosticSessionStateCurrent(params: {
  sessionId?: string;
  sessionKey?: string;
  generation?: number;
  state?: SessionStateValue;
}): boolean {
  if (params.generation === undefined) {
    return true;
  }
  const state = peekDiagnosticSessionState(params);
  if (!state) {
    return false;
  }
  return (
    (state.generation ?? 0) === params.generation &&
    (params.state === undefined || state.state === params.state)
  );
}
