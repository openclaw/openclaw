import { isDeepStrictEqual } from "node:util";
import { normalizeOptionalString as normalizeLifecycleRunId } from "@openclaw/normalization-core/string-coerce";
import { isAgentLifecycleYieldedWaiting } from "../../agents/agent-lifecycle-parent-state.js";
import {
  buildAgentRunTerminalOutcomeFromLifecycleEvent,
  classifyAgentRunTerminalOutcome,
  type AgentRunTerminalOutcome,
} from "../../agents/agent-run-terminal-outcome.js";
import type { QueuedOperatorRecoverySource } from "../../gateway/operator-run-recovery-source.codec.js";
import {
  isAcpSessionKey,
  isCronSessionKey,
  isSubagentSessionKey,
} from "../../routing/session-key.js";
import type { ProviderReviewTerminalFact } from "../../sessions/provider-review-terminal.js";
import { buildUpdatedSessionGoalStatus } from "./goals-transitions.js";
import {
  createLiveRestartResumeMarker,
  isRestartResumeEntryOutOfScope,
  resolveRestartResumeScope,
  selectPendingRestartShellCalls,
} from "./session-restart-resume-scope.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

export type SessionLifecycleProviderReview = Pick<
  ProviderReviewTerminalFact,
  "target" | "expectedWriterRunId" | "review"
>;

export type SessionLifecycleRestartRequester = {
  runId: string;
  sessionId: string;
  sourceInputId?: string;
  /** Proven backend execution; accepted input alone does not own shell receipts. */
  sourceRunId?: string;
  operatorSource: QueuedOperatorRecoverySource | null;
};

export type SessionLifecyclePatchInput = {
  event: LifecycleEventLike;
  currentLifecycleGeneration: string;
  lastRunError?: string;
  canonicalKey: string;
  lifecycleRevision?: string;
  exactCronRun: boolean;
  gatewayShutdown?: true;
  restartRequester?: SessionLifecycleRestartRequester;
  providerReview?: SessionLifecycleProviderReview;
  /** When the newest visible assistant row in the transcript arrived; drives unread at run end. */
  visibleActivityAt?: number;
  expectedWriter?: {
    allowUnstartedFailure?: true;
    requireYielded?: true;
    runId: string;
    sessionId: string;
    lifecycleRevision?: string;
  };
};

export type SessionLifecyclePatchEffects = {
  failedRun?: {
    runId: string;
    error: unknown;
    errorKind?: "state_contention";
    suppressErrorNotice?: boolean;
    notice?: string;
    summaryAsTitle?: true;
    desktopNotice?: string;
    /** The run's provider error observation; the failure recorder bounds what it keeps. */
    errorObservation?: unknown;
  };
};

export type LifecyclePhase = "start" | "end" | "error";

export type LifecycleEventLike = { ts: number; sessionId?: string } & {
  contextClaimId?: string;
  runId?: string;
  clientRunId?: string;
  lifecycleGeneration?: string;
  data?: {
    phase?: unknown;
    startedAt?: unknown;
    endedAt?: unknown;
    aborted?: unknown;
    stopReason?: unknown;
    error?: unknown;
    errorKind?: unknown;
    suppressErrorNotice?: unknown;
    /** Host-authored failure copy the requester already saw; recorded verbatim. */
    errorNotice?: unknown;
    summaryAsTitle?: unknown;
    /** Desktop-only presentation; shared transcript copy stays unchanged. */
    desktopErrorNotice?: unknown;
    errorObservation?: unknown;
    executionStarted?: unknown;
    livenessState?: unknown;
    timeoutPhase?: unknown;
    providerStarted?: unknown;
    yielded?: unknown;
    status?: unknown;
  };
};

type LifecycleSessionShape = Pick<
  SessionEntry,
  | "updatedAt"
  | "lastRunError"
  | "suppressErrorNotice"
  | "lastRunId"
  | "startedAt"
  | "endedAt"
  | "runtimeMs"
  | "lastActivityAt"
  | "abortedLastRun"
>;

type PersistedLifecycleSessionShape = Pick<
  SessionEntry,
  | keyof LifecycleSessionShape
  | "status"
  | "lifecycleRunId"
  | "lifecycleRestartScope"
  | "lifecycleRestartRequester"
>;

type GatewaySessionLifecycleSnapshot = Partial<
  Pick<SessionEntry, keyof LifecycleSessionShape | "status">
>;

export function restartResumeSkipReason(
  sessionKey: string,
  entry?: SessionEntry,
  directChat = entry?.resumeAfterRestart?.directChat === true,
) {
  if (isCronSessionKey(sessionKey)) {
    return "cron";
  }
  if (isAcpSessionKey(sessionKey) || entry?.acp || entry?.modelSelectionLocked) {
    return "external-owner";
  }
  if (isSubagentSessionKey(sessionKey) || (entry?.createdVia === "spawn" && !directChat)) {
    return "subagent";
  }
  if (entry?.archivedAt !== undefined) {
    return "archived";
  }
  return entry?.incognito ? "incognito" : undefined;
}

function isFiniteTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export function resolveLifecyclePhase(
  event: Pick<LifecycleEventLike, "data">,
): LifecyclePhase | null {
  const phase = event.data?.phase;
  return phase === "start" || phase === "end" || phase === "error" ? phase : null;
}

const SESSION_STATUS_BY_TERMINAL_CLASSIFICATION = {
  success: "done",
  timeout: "timeout",
  cancellation: "killed",
  failure: "failed",
} as const satisfies Record<
  ReturnType<typeof classifyAgentRunTerminalOutcome>,
  NonNullable<SessionEntry["status"]>
>;

function resolveTerminalOutcome(event: LifecycleEventLike): AgentRunTerminalOutcome {
  return buildAgentRunTerminalOutcomeFromLifecycleEvent({
    phase: event.data?.phase === "error" ? "error" : "end",
    data: event.data,
    endedAt: event.data?.endedAt ?? event.ts,
  });
}

function resolveSettledLifecycleTerminalOutcome(
  event: LifecycleEventLike,
): AgentRunTerminalOutcome | undefined {
  const phase = resolveLifecyclePhase(event);
  if (phase !== "end" && phase !== "error") {
    return undefined;
  }
  const outcome = resolveTerminalOutcome(event);
  return isAgentLifecycleYieldedWaiting({
    ...event.data,
    phase,
    stopReason: outcome.stopReason,
  })
    ? undefined
    : outcome;
}

function resolveLifecycleTimestamp(...values: unknown[]): number | undefined {
  return values.find(isFiniteTimestamp);
}

function resolveRuntimeMs(params: {
  startedAt?: number;
  endedAt?: number;
  existingRuntimeMs?: number;
}): number | undefined {
  const { startedAt, endedAt, existingRuntimeMs } = params;
  if (isFiniteTimestamp(startedAt) && isFiniteTimestamp(endedAt)) {
    return Math.max(0, endedAt - startedAt);
  }
  if (
    typeof existingRuntimeMs === "number" &&
    Number.isFinite(existingRuntimeMs) &&
    existingRuntimeMs >= 0
  ) {
    return existingRuntimeMs;
  }
  return undefined;
}

export function resolveSessionLifecycleTerminal(event: LifecycleEventLike) {
  const terminal = resolveSettledLifecycleTerminalOutcome(event);
  const status = terminal
    ? SESSION_STATUS_BY_TERMINAL_CLASSIFICATION[classifyAgentRunTerminalOutcome(terminal)]
    : undefined;
  return { terminal, status };
}

export function deriveSessionLifecycleSnapshot(params: {
  session?: Partial<Pick<SessionEntry, keyof LifecycleSessionShape>> | null;
  event: LifecycleEventLike;
  lastRunError?: string;
}): GatewaySessionLifecycleSnapshot {
  const phase = resolveLifecyclePhase(params.event);
  if (!phase) {
    return {};
  }

  const existing = params.session ?? undefined;
  const startedAt = resolveLifecycleTimestamp(
    params.event.data?.startedAt,
    existing?.startedAt,
    params.event.ts,
  );
  if (phase === "start") {
    // A start event clears terminal fields from the previous run so UI rows do
    // not show stale runtime/end state while the new run is active.
    const updatedAt = startedAt ?? existing?.updatedAt;
    return {
      updatedAt,
      status: undefined,
      lastRunError: undefined,
      suppressErrorNotice: false,
      startedAt,
      endedAt: undefined,
      runtimeMs: undefined,
      abortedLastRun: false,
    };
  }

  const endedAt = resolveLifecycleTimestamp(params.event.data?.endedAt, params.event.ts);
  const updatedAt = endedAt ?? existing?.updatedAt;
  const { terminal, status } = resolveSessionLifecycleTerminal(params.event);
  const stoppedForRestart = terminal?.reason === "cancelled" && terminal.stopReason === "restart";
  return {
    updatedAt,
    status,
    suppressErrorNotice: stoppedForRestart || params.event.data?.suppressErrorNotice === true,
    lastRunError: stoppedForRestart
      ? undefined
      : terminal && status
        ? params.lastRunError
        : undefined,
    startedAt,
    endedAt,
    runtimeMs: resolveRuntimeMs({ startedAt, endedAt, existingRuntimeMs: existing?.runtimeMs }),
    abortedLastRun: status === "killed",
  };
}

export function derivePersistedSessionLifecyclePatch(params: {
  entry?: Partial<Omit<PersistedLifecycleSessionShape, "status">> | null;
  event: LifecycleEventLike;
  currentLifecycleGeneration: string;
  lastRunError?: string;
  restartRequester?: SessionLifecycleRestartRequester;
}): Partial<PersistedLifecycleSessionShape> {
  const phase = resolveLifecyclePhase(params.event);
  const runId = normalizeLifecycleRunId(params.event.runId);
  // An admitted input can stop before execution; a queued sibling cannot end its owner.
  if (
    (phase === "end" || phase === "error") &&
    params.event.data?.executionStarted === false &&
    (!runId || params.entry?.lifecycleRunId !== runId)
  ) {
    return {};
  }
  const snapshot = deriveSessionLifecycleSnapshot({
    session: params.entry,
    event: params.event,
    lastRunError: params.lastRunError,
  });
  const clientRunId = normalizeLifecycleRunId(params.event.clientRunId) ?? runId;
  // Execution ownership survives yielded outcomes until the continuation settles.
  return {
    ...snapshot,
    ...(phase === "start"
      ? {
          lifecycleRunId: runId,
          lifecycleRestartScope: resolveRestartResumeScope(),
          ...(params.restartRequester?.runId === runId
            ? { lifecycleRestartRequester: params.restartRequester }
            : {}),
          lastRunId: undefined,
        }
      : snapshot.status && resolveSettledLifecycleTerminalOutcome(params.event)
        ? {
            lifecycleRunId: undefined,
            lifecycleRestartRequester: undefined,
            lastRunId: clientRunId,
          }
        : {}),
  };
}

/**
 * Reject pre-reset runs and explicitly older runs sharing one session so late
 * lifecycle events cannot overwrite a newer run's authoritative state.
 */
export function isStaleLifecycleEventForSession(params: {
  owningSessionId?: string;
  currentSessionId?: string;
  eventRunId?: unknown;
  currentRunId?: unknown;
  eventStartedAt?: unknown;
  currentStartedAt?: number;
}): boolean {
  if (
    params.owningSessionId &&
    params.currentSessionId &&
    params.owningSessionId !== params.currentSessionId
  ) {
    return true;
  }
  const eventRunId = normalizeLifecycleRunId(params.eventRunId);
  const currentRunId = normalizeLifecycleRunId(params.currentRunId);
  // Matching ownership is stronger than producer timestamps. Missing or
  // different identities retain the legacy timestamp fence.
  if (eventRunId && currentRunId && eventRunId === currentRunId) {
    return false;
  }
  return (
    isFiniteTimestamp(params.eventStartedAt) &&
    isFiniteTimestamp(params.currentStartedAt) &&
    params.eventStartedAt < params.currentStartedAt
  );
}

function acceptsCronRunContinuationLifecycleEvent(params: {
  entry: SessionEntry;
  event: LifecycleEventLike;
}): boolean {
  const marker = params.entry.cronRunContinuation;
  if (marker?.phase === "running") {
    return true;
  }
  const runId = params.event.runId?.trim();
  return Boolean(marker?.phase === "continuing" && runId && marker.ownerRunId === runId);
}

export function matchesProviderReviewWriter(
  entry: SessionEntry,
  fact: SessionLifecycleProviderReview,
): boolean {
  return (
    entry.sessionId === fact.target.sessionId &&
    entry.lifecycleRevision === fact.target.lifecycleRevision &&
    (entry.activeWriterRunId === fact.expectedWriterRunId ||
      entry.lifecycleRunId === fact.expectedWriterRunId) &&
    (entry.activeWriterRunId === undefined ||
      entry.activeWriterRunId === fact.expectedWriterRunId) &&
    (entry.lifecycleRunId === undefined || entry.lifecycleRunId === fact.expectedWriterRunId) &&
    (!entry.providerReview || isDeepStrictEqual(entry.providerReview, fact.review))
  );
}

export function projectSessionLifecyclePatch(
  entry: SessionEntry,
  params: SessionLifecyclePatchInput,
): { patch: Partial<SessionEntry> | null; effects?: SessionLifecyclePatchEffects } {
  const phase = resolveLifecyclePhase(params.event);
  if (!phase) {
    return { patch: null };
  }
  const { providerReview, lifecycleRevision, exactCronRun } = params;
  const owningSessionId = params.event.sessionId || undefined;
  const effects: SessionLifecyclePatchEffects = {};
  if (providerReview && !matchesProviderReviewWriter(entry, providerReview)) {
    return { patch: null };
  }
  const expected = params.expectedWriter;
  // Preparation can fail before a writer starts. Only its captured input may
  // terminalize an otherwise unowned row; session, revision and time fences remain.
  const unstartedFailure =
    expected?.allowUnstartedFailure === true &&
    phase === "error" &&
    params.event.runId === expected.runId &&
    entry.activeWriterRunId === undefined &&
    entry.lifecycleRunId === undefined;
  if (
    expected &&
    (entry.sessionId !== expected.sessionId ||
      entry.lifecycleRevision !== expected.lifecycleRevision ||
      (!unstartedFailure &&
        entry.activeWriterRunId !== expected.runId &&
        entry.lifecycleRunId !== expected.runId) ||
      (entry.activeWriterRunId !== undefined && entry.activeWriterRunId !== expected.runId) ||
      (entry.lifecycleRunId !== undefined && entry.lifecycleRunId !== expected.runId))
  ) {
    return { patch: null };
  }
  if (
    expected?.requireYielded &&
    (entry.status !== undefined ||
      !Number.isFinite(entry.endedAt) ||
      entry.pendingFinalDelivery !== undefined)
  ) {
    return { patch: null };
  }
  if (exactCronRun && !acceptsCronRunContinuationLifecycleEvent({ entry, event: params.event })) {
    // Exact cron rows transfer lifecycle ownership from the initial run to
    // one claimed continuation. Ready or replaced claims reject late events.
    return { patch: null };
  }
  if (
    (phase !== "start" && entry.lifecycleRevision !== lifecycleRevision) ||
    isStaleLifecycleEventForSession({
      owningSessionId,
      currentSessionId: entry.sessionId,
      eventRunId: params.event.runId,
      currentRunId: entry.lifecycleRunId,
      eventStartedAt: params.event.data?.startedAt,
      currentStartedAt: entry.startedAt,
    })
  ) {
    return { patch: null };
  }
  const eventRunId = normalizeLifecycleRunId(params.event.runId);
  const eventClientRunId = normalizeLifecycleRunId(params.event.clientRunId);
  const terminalRunId = normalizeLifecycleRunId(entry.lastRunId);
  if (
    phase === "start" &&
    terminalRunId !== undefined &&
    (eventRunId === terminalRunId || eventClientRunId === terminalRunId)
  ) {
    // A delayed start from a terminalized run must not reopen the row after
    // its end write commits; lifecycle events are delivered in order, but
    // their async persistence can settle out of order.
    return { patch: null };
  }
  const patch: Partial<PersistedLifecycleSessionShape> &
    Pick<SessionEntry, "providerReview" | "goal" | "resumeAfterRestart"> =
    derivePersistedSessionLifecyclePatch({
      entry,
      event: params.event,
      currentLifecycleGeneration: params.currentLifecycleGeneration,
      lastRunError: params.lastRunError,
      restartRequester:
        params.restartRequester?.sessionId === entry.sessionId
          ? params.restartRequester
          : undefined,
    });
  if (providerReview && Object.keys(patch).length > 0) {
    patch.providerReview = providerReview.review;
  }
  const endedAt = patch.endedAt ?? params.event.ts;
  const terminal = resolveSettledLifecycleTerminalOutcome(params.event);
  if (terminal && (params.visibleActivityAt ?? 0) > (entry.lastActivityAt ?? 0)) {
    // Unread follows the chat: a run that appended no visible reply leaves activity alone.
    patch.lastActivityAt = params.visibleActivityAt;
  }
  if (
    params.gatewayShutdown &&
    patch.status === "killed" &&
    terminal?.reason === "cancelled" &&
    terminal.stopReason === "restart" &&
    !restartResumeSkipReason(params.canonicalKey, entry)
  ) {
    // A timed-out shutdown marker must not turn cancellation into a lost continuation.
    // A matching execution can supersede the earlier marker before shutdown captures its replacement.
    const retained =
      eventRunId &&
      entry.lifecycleRunId === eventRunId &&
      (entry.resumeAfterRestart?.sourceRunId === eventRunId ||
        entry.resumeAfterRestart?.sourceInputId === eventRunId ||
        (eventClientRunId && entry.resumeAfterRestart?.sourceInputId === eventClientRunId)) &&
      !isRestartResumeEntryOutOfScope(entry)
        ? entry.resumeAfterRestart
        : undefined;
    const sourceRunId =
      entry.lifecycleRunId === eventRunId &&
      (params.event.data?.executionStarted === true ||
        retained?.sourceRunId === eventRunId ||
        (entry.lifecycleRestartRequester &&
          entry.lifecycleRestartRequester.runId === eventRunId &&
          entry.lifecycleRestartRequester.sessionId === entry.sessionId &&
          entry.lifecycleRestartRequester.sourceRunId === eventRunId))
        ? eventRunId
        : undefined;
    const captured = params.restartRequester ?? entry.lifecycleRestartRequester;
    const requester =
      captured &&
      captured.runId === eventRunId &&
      captured.sessionId === entry.sessionId &&
      entry.lifecycleRunId === eventRunId
        ? captured
        : undefined;
    patch.resumeAfterRestart = createLiveRestartResumeMarker(entry, {
      ...retained,
      sourceInputId: requester?.sourceInputId ?? retained?.sourceInputId,
      sourceRunId,
      operatorSource: requester
        ? requester.operatorSource
        : retained?.operatorSource !== undefined
          ? retained.operatorSource
          : selectPendingRestartShellCalls(entry, { sourceRunId })?.notice?.operatorSource,
    });
  }
  const stopped =
    patch.status === "killed" &&
    (terminal?.reason === "aborted" ||
      (terminal?.reason === "cancelled" && terminal.stopReason !== "restart"));
  if (
    (patch.status === "failed" || patch.status === "timeout" || stopped) &&
    entry.goal?.status === "active" &&
    entry.goal.updatedAt <= endedAt
  ) {
    // Commit a definitive failure or interruption with its goal pause and frozen timer.
    // Restart, supersession, and yielded work retain their continuation custody.
    // A delayed terminal must not undo a newer resume or replacement goal.
    patch.goal = buildUpdatedSessionGoalStatus(
      entry,
      {
        status: "paused",
        note: stopped
          ? "Paused after an interruption. Resume to continue."
          : `Paused after an error. ${patch.lastRunError ?? (patch.status === "timeout" ? "Run timed out." : "Run failed.")}`,
      },
      endedAt,
    );
  }
  if (
    (phase === "error" || phase === "end") &&
    eventRunId &&
    (patch.status === "failed" || patch.status === "timeout")
  ) {
    effects.failedRun = {
      runId: eventRunId,
      errorObservation: params.event.data?.errorObservation,
      suppressErrorNotice: params.event.data?.suppressErrorNotice === true,
      errorKind:
        params.event.data?.errorKind === "state_contention" ? "state_contention" : undefined,
      error:
        resolveTerminalOutcome(params.event).error ??
        (patch.status === "timeout" ? "Run timed out" : undefined),
      ...(typeof params.event.data?.errorNotice === "string"
        ? { notice: params.event.data.errorNotice }
        : {}),
      ...(params.event.data?.summaryAsTitle === true ? { summaryAsTitle: true } : {}),
      ...(typeof params.event.data?.desktopErrorNotice === "string"
        ? { desktopNotice: params.event.data.desktopErrorNotice }
        : {}),
    };
  }
  return {
    patch: Object.keys(patch).length > 0 ? patch : null,
    effects: effects.failedRun ? effects : undefined,
  };
}
