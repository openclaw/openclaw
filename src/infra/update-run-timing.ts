// Timing facts derived from a public update run. Control UI and the Gateway's debug
// report share this projection so both read the same durations from the same record.
import { UPDATE_RUN_PHASES } from "../../packages/gateway-protocol/src/update-run-vocabulary.js";
import type { UpdateRunPhase, UpdateRunStep } from "./update-run-record.js";

type TimedStepInput = Pick<UpdateRunStep, "step" | "status" | "startedAtMs" | "endedAtMs">;

/** The wire record and the ledger record both satisfy this shape. */
type UpdateRunTimingInput = {
  createdAtMs: number;
  finishedAtMs: number | null;
  downtimeMs?: number | null;
  steps: readonly TimedStepInput[];
};

/** A recorded duration outside zero to one hour is a clock problem, not an update fact. */
const UPDATE_RUN_SPAN_LIMIT_MS = 60 * 60 * 1000;

export type UpdateRunSpan =
  | { state: "measured"; ms: number }
  /** Started, no recorded end. Never filled in from `updatedAtMs`. */
  | { state: "open"; startedAtMs: number }
  /** Negative or longer than one hour: shown as "—", never clamped. */
  | { state: "skew" }
  | { state: "unrecorded" };

type UpdateRunTimedStep = {
  step: string;
  status: UpdateRunStep["status"];
  span: UpdateRunSpan;
};

type UpdateRunPhaseTiming = UpdateRunTimedStep & {
  step: Exclude<UpdateRunPhase, "finished">;
  /** Sub-steps that started inside this phase, such as `prepare:*` during staging. */
  children: UpdateRunTimedStep[];
};

export type UpdateRunTiming = {
  /** `createdAtMs` to settlement (`finishedAtMs`). Plugin catch-up is outside it. */
  total: UpdateRunSpan;
  /** Phase segments: sequential, so they never overlap each other. */
  phases: UpdateRunPhaseTiming[];
  /** Total minus measured phases; skew when the phases exceed the total. */
  other: UpdateRunSpan;
  /** Steps outside every phase window, or without timestamps, in record order. */
  unplaced: UpdateRunTimedStep[];
  /** Plugin catch-up after settlement, measured from settlement to its end. */
  pluginsTail: UpdateRunSpan | null;
  /** Gateway downtime, only when the updater measured it. */
  downtime: UpdateRunSpan | null;
  /** See `isReleaseUpdateRun`. */
  updater: "release" | "legacy";
};

// Delivery receipts and ledger diagnostics have no duration and are not update work.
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

/** Side-by-side release updates record `prepare:*` steps; in-place updates do not. */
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
