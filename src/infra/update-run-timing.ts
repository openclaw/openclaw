import { UPDATE_RUN_PHASES } from "../../packages/gateway-protocol/src/update-run-vocabulary.js";
import type { UpdateRunPhase, UpdateRunStep } from "./update-run-record.js";

type TimedStepInput = Pick<UpdateRunStep, "step" | "status" | "startedAtMs" | "endedAtMs">;

type UpdateRunTimingInput = {
  createdAtMs: number;
  finishedAtMs: number | null;
  downtimeMs?: number | null;
  steps: readonly TimedStepInput[];
};

const UPDATE_RUN_SPAN_LIMIT_MS = 60 * 60 * 1000;

export type UpdateRunSpan =
  | { state: "measured"; ms: number }
  | { state: "open"; startedAtMs: number }
  | { state: "skew" }
  | { state: "unrecorded" };

type UpdateRunTimedStep = {
  step: string;
  status: UpdateRunStep["status"];
  span: UpdateRunSpan;
};

type UpdateRunPhaseTiming = UpdateRunTimedStep & {
  step: Exclude<UpdateRunPhase, "finished">;
  children: UpdateRunTimedStep[];
};

export type UpdateRunTiming = {
  total: UpdateRunSpan;
  phases: UpdateRunPhaseTiming[];
  other: UpdateRunSpan;
  unplaced: UpdateRunTimedStep[];
  pluginsTail: UpdateRunSpan | null;
  downtime: UpdateRunSpan | null;
  updater: "release" | "legacy";
};

const MARKER_STEP = /^(?:notice|diagnostic):|^finalize:doctor-lint:/u;

function measureUpdateRunSpan(startedAtMs?: number, endedAtMs?: number): UpdateRunSpan {
  if (startedAtMs === undefined) {
    return { state: "unrecorded" };
  }
  if (endedAtMs === undefined) {
    return { state: "open", startedAtMs };
  }
  const ms = endedAtMs - startedAtMs;
  return ms < 0 || ms > UPDATE_RUN_SPAN_LIMIT_MS ? { state: "skew" } : { state: "measured", ms };
}

export function isReleaseUpdateRun(run: { steps: readonly Pick<UpdateRunStep, "step">[] }) {
  return run.steps.some((step) => step.step.startsWith("prepare:"));
}

export function projectUpdateRunTiming(run: UpdateRunTimingInput): UpdateRunTiming {
  const total = measureUpdateRunSpan(run.createdAtMs, run.finishedAtMs ?? undefined);
  const phases: Array<UpdateRunPhaseTiming & { window: TimedStepInput }> = [];
  const subSteps: TimedStepInput[] = [];
  for (const step of run.steps) {
    if (MARKER_STEP.test(step.step)) {
      continue;
    }
    const phase = UPDATE_RUN_PHASES.find((name) => name === step.step);
    if (!phase) {
      subSteps.push(step);
    } else if (phase !== "finished") {
      phases.push({
        step: phase,
        status: step.status,
        span: measureUpdateRunSpan(step.startedAtMs, step.endedAtMs),
        children: [],
        window: step,
      });
    }
  }
  phases.sort((a, b) => UPDATE_RUN_PHASES.indexOf(a.step) - UPDATE_RUN_PHASES.indexOf(b.step));
  const unplaced: UpdateRunTimedStep[] = [];
  let pluginsTail: UpdateRunSpan | null = null;
  for (const step of subSteps) {
    const timed = {
      step: step.step,
      status: step.status,
      span: measureUpdateRunSpan(step.startedAtMs, step.endedAtMs),
    };
    if (step.step === "plugins" && run.finishedAtMs !== null && step.endedAtMs !== undefined) {
      pluginsTail = measureUpdateRunSpan(run.finishedAtMs, step.endedAtMs);
    }
    const at = step.startedAtMs ?? step.endedAtMs;
    const owner =
      at === undefined
        ? undefined
        : phases.find(
            ({ window }) =>
              window.startedAtMs !== undefined &&
              at >= window.startedAtMs &&
              (window.endedAtMs === undefined || at < window.endedAtMs),
          );
    (owner ? owner.children : unplaced).push(timed);
  }
  let other: UpdateRunSpan = { state: "unrecorded" };
  if (total.state === "measured") {
    const known = phases.reduce(
      (sum, phase) => sum + (phase.span.state === "measured" ? phase.span.ms : 0),
      0,
    );
    other = known > total.ms ? { state: "skew" } : { state: "measured", ms: total.ms - known };
  }
  const downtime =
    run.downtimeMs === null || run.downtimeMs === undefined
      ? null
      : measureUpdateRunSpan(0, run.downtimeMs);
  return {
    total,
    phases: phases.map(({ window: _window, ...phase }) => phase),
    other,
    unplaced,
    pluginsTail,
    downtime,
    updater: isReleaseUpdateRun(run) ? "release" : "legacy",
  };
}
