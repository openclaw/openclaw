import { channel } from "node:diagnostics_channel";
import { performance } from "node:perf_hooks";
import {
  areDiagnosticsEnabledForProcess,
  createQueuedDiagnosticPhaseEmitter,
} from "../infra/diagnostic-events.js";
import {
  getActiveDiagnosticTraceContext,
  runWithDiagnosticTraceContext,
} from "../infra/diagnostic-trace-context.js";
import type { SubsystemLogger } from "../logging/subsystem.js";
import { createStageTimingTracker } from "../shared/stage-timing.js";
import { createPhaseTimings, emitRecordedPhaseTimings } from "./server-methods/phase-timings.js";

export const SLOW_GATEWAY_REQUEST_MS = 1_000;
const stages = channel("openclaw.gateway.request.stages");

export type SessionSubscribePhase =
  | "setup"
  | "projectionReadiness"
  | "accessFacts"
  | "handlerPreparation"
  | "retainedReadAdmission"
  | "replayPreparation"
  | "initialHistory"
  | "observerCommit"
  | "response"
  | "cleanup";

export function startSlowRequestDiagnostics<Phase extends string>(
  log: Pick<SubsystemLogger, "warn" | "isEnabled">,
  message: string,
  operation: string,
  initialPhase: Phase,
  details?: () => Record<string, unknown>,
  observedSpans: readonly string[] = [],
) {
  const emit = createQueuedDiagnosticPhaseEmitter();
  if (
    !emit &&
    !stages.hasSubscribers &&
    (!areDiagnosticsEnabledForProcess() || !log.isEnabled("warn"))
  ) {
    return undefined;
  }
  let checkpoint = performance.now();
  const startedAt = checkpoint;
  const timing = createStageTimingTracker(() => checkpoint);
  const trace = getActiveDiagnosticTraceContext();
  const spans = new Map<string, number>();
  const phaseTimings = emit ? createPhaseTimings<string>(true) : undefined;
  let finished = false;
  let phase = initialPhase;
  const mark = (next: Phase) => {
    const previous = checkpoint;
    checkpoint = performance.now();
    if (phaseTimings && checkpoint > previous) {
      phaseTimings.add(phase, previous, checkpoint);
    }
    timing.mark(phase);
    phase = next;
  };
  return {
    mark,
    observeSpan: (name: string) => {
      if (finished || !observedSpans.includes(name)) {
        return undefined;
      }
      const started = performance.now();
      return () => {
        if (!finished) {
          const ended = performance.now();
          spans.set(name, (spans.get(name) ?? 0) + ended - started);
          if (phaseTimings && ended > started) {
            phaseTimings.add(`detail.${name}`, started, ended);
          }
        }
      };
    },
    [Symbol.dispose]() {
      mark(phase);
      finished = true;
      const elapsedMs = checkpoint - startedAt;
      if (emit && phaseTimings) {
        emitRecordedPhaseTimings(emit, operation, phaseTimings, startedAt, checkpoint);
      }
      const warn =
        elapsedMs >= SLOW_GATEWAY_REQUEST_MS &&
        areDiagnosticsEnabledForProcess() &&
        log.isEnabled("warn");
      if (!warn && !stages.hasSubscribers) {
        return;
      }
      try {
        const phaseDurationsMs: Record<string, number> = {};
        for (const stage of timing.snapshot().stages) {
          phaseDurationsMs[stage.name] = (phaseDurationsMs[stage.name] ?? 0) + stage.durationMs;
        }
        for (const [name, duration] of spans) {
          phaseDurationsMs[`detail.${name}`] = Math.round(duration);
        }
        stages.publish({ operation, elapsedMs, phaseDurationsMs });
        if (!warn) {
          return;
        }
        runWithDiagnosticTraceContext(trace, () =>
          log.warn(message, {
            operation,
            elapsedMs: Math.round(elapsedMs),
            phaseDurationsMs,
            ...details?.(),
          }),
        );
      } catch {}
    },
  };
}
