import { performance } from "node:perf_hooks";
import { createQueuedDiagnosticPhaseEmitter } from "../../infra/diagnostic-events.js";
import type { AdmissionDiagnostics } from "../../infra/diagnostics-timeline.js";
import { formatAdmissionDiagnostics } from "../../process/command-lane-diagnostics.js";
import { createPhaseTimings } from "./phase-timings.js";

const PHASES = [
  "authority",
  "admission",
  "preparation",
  "attachments",
  "replyContext",
  "authoring",
  "persist",
  "runAdmission",
  "replyInitialization",
  "snapshot",
  "worktree",
  "effects",
  "response",
  "dispatch",
  "run",
] as const;
type ChatSendPhase = (typeof PHASES)[number] | `detail.${string}`;
type PostAckStage = "startup" | "steer" | "queued";
const DEPENDENCY_RETIRE_VERIFY =
  "attempt.setup.sandbox.workspace_selection.prepare.reconcile.dependency.retire.verify";

export type ChatSendDiagnostics = ReturnType<typeof startChatSendDiagnostics>;

const requestDiagnostics = new WeakMap<object, ChatSendDiagnostics>();

export function bindChatSendDiagnostics(
  request: object,
  diagnostics: ChatSendDiagnostics | undefined,
) {
  if (diagnostics) {
    requestDiagnostics.set(request, diagnostics);
  }
}

export function readChatSendDiagnostics(request: object): ChatSendDiagnostics | undefined {
  return requestDiagnostics.get(request);
}

export function startChatSendDiagnostics(log: { info(message: string): void }) {
  const emit = createQueuedDiagnosticPhaseEmitter();
  const timing = createPhaseTimings<ChatSendPhase>(emit !== undefined);
  const { totals, intervals, truncated } = timing;
  let dispatchScope: ReturnType<typeof timing.scope> | undefined;
  let stage: "request" | PostAckStage = "request";
  let startedAt = performance.now();
  let acknowledgedMs: number | undefined;
  let dependencyRetireVerifyAttempts = 0;
  let admissionState: AdmissionDiagnostics | undefined;
  let laneMs = 0,
    writerMs = 0,
    placementMs = 0;
  let finished = false;
  let identity: { sessionId: string; runId: string } | undefined;

  const orderedPhases = (): ChatSendPhase[] => [
    ...PHASES,
    ...[...totals.keys()].filter((name) => name.startsWith("detail.")).toSorted(),
  ];

  const report = () => {
    const now = performance.now();
    timing.flush(now);
    const elapsedMs = now - startedAt;
    try {
      if (emit) {
        const endedAt = Date.now();
        const epochOffset = endedAt - now;
        const intervalCounts = new Map<ChatSendPhase, number>();
        const intervalDetails = Object.freeze({ stage, ...identity, interval: true });
        for (const interval of intervals) {
          intervalCounts.set(interval.phase, (intervalCounts.get(interval.phase) ?? 0) + 1);
          emit({
            name: `chat.send.${interval.phase}`,
            startedAt: epochOffset + interval.startedAt,
            endedAt: epochOffset + interval.endedAt,
            durationMs: interval.endedAt - interval.startedAt,
            details: intervalDetails,
          });
        }
        for (const phase of orderedPhases()) {
          const durationMs = totals.get(phase);
          if (durationMs === undefined) {
            continue;
          }
          const recorded = intervalCounts.get(phase);
          emit({
            name: `chat.send.${phase}`,
            startedAt: endedAt - elapsedMs,
            endedAt,
            durationMs,
            details: Object.freeze({
              stage,
              ...identity,
              ...(recorded ? { intervals: recorded } : {}),
              ...(truncated.has(phase) ? { intervalsTruncated: true } : {}),
            }),
          });
        }
      }
      if (elapsedMs >= 1_000) {
        let message = `slow chat send ${Math.round(elapsedMs)}ms stage=${stage}`;
        if (identity) {
          message += ` sessionId=${identity.sessionId} runId=${identity.runId}`;
        }
        if (acknowledgedMs !== undefined) {
          message += ` ack=${Math.round(acknowledgedMs)}ms`;
        }
        for (const phase of orderedPhases()) {
          const durationMs = totals.get(phase);
          if (durationMs !== undefined) {
            message += ` ${phase}=${Math.round(durationMs)}ms`;
          }
        }
        if (dependencyRetireVerifyAttempts) {
          message += ` detail.${DEPENDENCY_RETIRE_VERIFY}.attempts=${dependencyRetireVerifyAttempts}`;
        }
        if (admissionState) {
          message += ` ${formatAdmissionDiagnostics({ ...admissionState, laneMs, writerMs, placementMs })}`;
        }
        log.info(message);
      }
    } catch {}
    timing.clear();
    dependencyRetireVerifyAttempts = 0;
    admissionState = undefined;
    laneMs = writerMs = placementMs = 0;
    startedAt = now;
    return elapsedMs;
  };

  const finish = (disposition?: {
    isSteered(): boolean;
    isEnqueued(): boolean;
    isTerminal(): boolean;
  }) => {
    if (!finished) {
      if (disposition?.isSteered()) {
        stage = "steer";
      } else if (disposition?.isEnqueued() || disposition?.isTerminal()) {
        stage = "queued";
      }
      report();
      finished = true;
      timing.close();
    }
  };
  const scope = (phase: ChatSendPhase) => {
    const current = finished ? undefined : timing.scope(phase);
    if (phase === "dispatch") {
      dispatchScope = current;
    }
    return current;
  };
  return {
    setRunIdentity(sessionId: string, runId: string) {
      identity = { sessionId, runId };
    },
    scope,
    observeSpan: (
      name: string,
      attributes: Record<string, unknown> | undefined,
      durationMs?: number,
      admission?: AdmissionDiagnostics,
    ) => {
      if (finished) {
        return undefined;
      }
      if (admission) {
        if (name === "laneMs") {
          laneMs += durationMs!;
        }
        if (name === "writerMs") {
          writerMs += durationMs!;
        }
        if (name === "placementMs") {
          placementMs += durationMs!;
        }
        admissionState = admission;
        return undefined;
      }
      const spanName = name === "agent.prepare" ? attributes?.stage : name;
      if (typeof spanName !== "string") {
        return undefined;
      }
      if (
        stage === "startup" &&
        spanName.startsWith("reply.admission.") &&
        spanName.endsWith("_wait")
      ) {
        stage = "queued";
      }
      const phase = `detail.${spanName}` as const;
      if (durationMs !== undefined) {
        const endedAt = performance.now();
        timing.add(phase, endedAt - durationMs, endedAt);
        return undefined;
      }
      if (spanName === DEPENDENCY_RETIRE_VERIFY) {
        dependencyRetireVerifyAttempts++;
      }
      if (spanName === "reply.run_prepared_reply") {
        dispatchScope?.mark("run");
        const detail = scope(phase);
        return () => {
          detail?.finish();
          dispatchScope?.mark("dispatch");
        };
      }
      return scope(phase)?.finish;
    },
    acknowledge(disposition: PostAckStage = "startup") {
      if (!finished && stage === "request") {
        acknowledgedMs = report();
        stage = disposition;
      }
    },
    finish,
    [Symbol.dispose]() {
      if (stage === "request") {
        finish();
      }
    },
  };
}
