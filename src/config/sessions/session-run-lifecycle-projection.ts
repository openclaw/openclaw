import { isDeepStrictEqual } from "node:util";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString as normalizeLifecycleRunId } from "@openclaw/normalization-core/string-coerce";
import { isAgentLifecycleYieldedWaiting } from "../../agents/agent-lifecycle-parent-state.js";
import {
  buildAgentRunTerminalOutcomeFromLifecycleEvent,
  classifyAgentRunTerminalOutcome,
  type AgentRunTerminalOutcome,
} from "../../agents/agent-run-terminal-outcome.js";
import {
  isAcpSessionKey,
  isCronSessionKey,
  isSubagentSessionKey,
} from "../../routing/session-key.js";
import type { ProviderReviewTerminalFact } from "../../sessions/provider-review-terminal.js";
import {
  createLiveRestartResumeMarker,
  createRestartResumeMarker,
  isRestartResumeEntryOutOfScope,
  resolveRestartResumeScope,
} from "./session-restart-resume-scope.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

export type SessionLifecycleProviderReview = Pick<
  ProviderReviewTerminalFact,
  "target" | "expectedWriterRunId" | "review"
>;

export type SessionLifecyclePatchInput = {
  event: LifecycleEventLike;
  currentLifecycleGeneration: string;
  lastRunError?: string;
  canonicalKey: string;
  lifecycleRevision?: string;
  exactCronRun: boolean;
  gatewayShutdown?: true;
  restartOperatorSource?: NonNullable<SessionEntry["resumeAfterRestart"]>["operatorSource"];
  providerReview?: SessionLifecycleProviderReview;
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
  workflowDestination?: SessionEntry["$backgroundTurn"];
  failedRun?: {
    runId: string;
    error: unknown;
    errorKind?: "state_contention";
    sessionRefreshRequired?: true;
    suppressErrorNotice?: boolean;
    notice?: string;
    summaryAsTitle?: true;
    desktopNotice?: string;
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
    terminalReply?: unknown;
    startedAt?: unknown;
    endedAt?: unknown;
    aborted?: unknown;
    stopReason?: unknown;
    error?: unknown;
    errorKind?: unknown;
    sessionRefreshRequired?: unknown;
    suppressErrorNotice?: unknown;
    errorNotice?: unknown;
    summaryAsTitle?: unknown;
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
  | "$backgroundTurn"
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
}): Partial<PersistedLifecycleSessionShape> {
  const phase = resolveLifecyclePhase(params.event);
  const runId = normalizeLifecycleRunId(params.event.runId);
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
  const moved = params.entry?.$backgroundTurn;
  const settled = snapshot.status && resolveSettledLifecycleTerminalOutcome(params.event);
  return {
    ...snapshot,
    ...(settled &&
    moved &&
    snapshot.endedAt !== undefined &&
    ((moved.executionRunId ?? moved.runId) === runId || moved.runId === clientRunId)
      ? {
          $backgroundTurn: {
            ...moved,
            endedAt: moved.endedAt ?? snapshot.endedAt,
            status:
              moved.status ??
              (params.event.data?.stopReason === "restart" ? "interrupted" : snapshot.status),
          },
        }
      : {}),
    ...(phase === "start"
      ? {
          lifecycleRunId: runId,
          lifecycleRestartScope: resolveRestartResumeScope(),
          lastRunId: undefined,
        }
      : settled
        ? { lifecycleRunId: undefined, lastRunId: clientRunId }
        : {}),
  };
}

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
  const terminal = resolveSettledLifecycleTerminalOutcome(params.event);
  if (
    !terminal &&
    terminalRunId !== undefined &&
    (eventRunId === terminalRunId || eventClientRunId === terminalRunId)
  ) {
    return { patch: null };
  }
  const patch: Partial<PersistedLifecycleSessionShape> &
    Pick<SessionEntry, "providerReview" | "resumeAfterRestart"> =
    derivePersistedSessionLifecyclePatch({
      entry,
      event: params.event,
      currentLifecycleGeneration: params.currentLifecycleGeneration,
      lastRunError: params.lastRunError,
    });
  if (patch.$backgroundTurn?.sourceId === entry.sessionId) {
    const reply = asOptionalRecord(params.event.data?.terminalReply);
    if (
      entry.$backgroundTurn?.endedAt === undefined &&
      ((patch.status === "done" &&
        (params.event.data?.terminalReply === undefined ||
          reply?.disposition === "visible" ||
          (reply?.disposition === "empty" && !reply.code))) ||
        (patch.status === "killed" && params.event.data?.stopReason !== "restart") ||
        patch.status === "failed" ||
        patch.status === "timeout")
    ) {
      patch.$backgroundTurn.delivery = { pendingGeneration: params.currentLifecycleGeneration };
    }
    effects.workflowDestination = patch.$backgroundTurn;
  }
  if (providerReview && Object.keys(patch).length > 0) {
    patch.providerReview = providerReview.review;
  }
  if (terminal && (params.visibleActivityAt ?? 0) > (entry.lastActivityAt ?? 0)) {
    patch.lastActivityAt = params.visibleActivityAt;
  }
  if (
    params.gatewayShutdown &&
    patch.lifecycleRunId &&
    entry.lifecycleRunId &&
    patch.lifecycleRunId !== entry.lifecycleRunId &&
    entry.activeWriterRunId === patch.lifecycleRunId &&
    entry.resumeAfterRestart &&
    !restartResumeSkipReason(params.canonicalKey, entry)
  ) {
    patch.resumeAfterRestart = createRestartResumeMarker({
      sourceRunId: patch.lifecycleRunId,
      operatorSource: params.restartOperatorSource ?? { kind: "unavailable", reason: "no-source" },
    });
  } else if (
    params.gatewayShutdown &&
    patch.status === "done" &&
    eventRunId &&
    entry.lifecycleRunId === eventRunId &&
    entry.resumeAfterRestart?.sourceRunId === eventRunId
  ) {
    patch.resumeAfterRestart = undefined;
  }
  if (
    params.gatewayShutdown &&
    patch.status === "killed" &&
    terminal?.reason === "cancelled" &&
    terminal.stopReason === "restart" &&
    !restartResumeSkipReason(params.canonicalKey, entry)
  ) {
    const sourceRunId =
      entry.lifecycleRunId === eventRunId &&
      (params.event.data?.executionStarted === true ||
        (!isRestartResumeEntryOutOfScope(entry) &&
          entry.resumeAfterRestart?.sourceRunId === eventRunId))
        ? eventRunId
        : undefined;
    patch.resumeAfterRestart = createLiveRestartResumeMarker(entry, {
      sourceRunId,
      operatorSource: params.restartOperatorSource,
    });
  }
  if (
    (phase === "error" || phase === "end") &&
    eventRunId &&
    (patch.status === "failed" || patch.status === "timeout")
  ) {
    effects.failedRun = {
      runId: eventRunId,
      errorObservation: params.event.data?.errorObservation,
      ...(params.event.data?.sessionRefreshRequired === true
        ? { sessionRefreshRequired: true }
        : {}),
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
    effects: effects.failedRun || effects.workflowDestination ? effects : undefined,
  };
}
