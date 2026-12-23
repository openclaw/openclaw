import { isMainThread, threadId } from "node:worker_threads";
import {
  type createStageTimingTracker,
  formatStageTimings,
  type StageTimingSummary,
} from "../../../shared/stage-timing.js";

export const EMBEDDED_RUN_ATTEMPT_DISPATCH_STAGE = {
  workspace: "attempt-workspace",
  prompt: "attempt-prompt",
  runtimePlan: "attempt-runtime-plan",
  dispatch: "attempt-dispatch",
} as const;

const EMBEDDED_RUN_STAGE_WARN_TOTAL_MS = 10_000;
const EMBEDDED_RUN_STAGE_WARN_STAGE_MS = 5_000;

export function createEmbeddedRunStageSummaryEmitter(options: {
  label: string;
  log: {
    isEnabled: (level: "trace") => boolean;
    warn: (message: string) => void;
    trace: (message: string) => void;
  };
  runId: string;
  sessionId?: string;
  tracker: ReturnType<typeof createStageTimingTracker>;
  waits?: ReadonlyMap<string, number>;
}): (phase: string) => void {
  return (phase) =>
    logEmbeddedRunStageSummary(
      options.tracker.snapshot(),
      options.log,
      () =>
        `[trace:embedded-run] ${options.label}: runId=${options.runId} sessionId=${options.sessionId} phase=${phase}`,
      undefined,
      options.waits,
    );
}

export function logEmbeddedRunStageSummary(
  summary: StageTimingSummary,
  log: Parameters<typeof createEmbeddedRunStageSummaryEmitter>[0]["log"],
  prefix: () => string,
  thresholds?: { totalThresholdMs?: number; stageThresholdMs?: number },
  waits?: ReadonlyMap<string, number>,
): void {
  const shouldWarn =
    summary.totalMs >= (thresholds?.totalThresholdMs ?? EMBEDDED_RUN_STAGE_WARN_TOTAL_MS) ||
    summary.stages.some(
      (stage) =>
        stage.durationMs >= (thresholds?.stageThresholdMs ?? EMBEDDED_RUN_STAGE_WARN_STAGE_MS),
    );
  if (shouldWarn || log.isEnabled("trace")) {
    const message = formatEmbeddedRunStageSummary(prefix(), summary, waits);
    log[shouldWarn ? "warn" : "trace"](message);
  }
}

function formatEmbeddedRunStageSummary(
  prefix: string,
  summary: StageTimingSummary,
  waits?: ReadonlyMap<string, number>,
): string {
  const stages = formatStageTimings(summary.stages);
  const detail = waits?.size
    ? ` waits=${Array.from(waits, ([name, duration]) => `${name}:${duration}ms`).join(",")}`
    : "";
  return `${prefix} pid=${process.pid} threadId=${threadId} isMainThread=${isMainThread} totalMs=${summary.totalMs} stages=${stages}${detail}`;
}
