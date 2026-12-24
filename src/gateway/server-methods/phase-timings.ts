import { performance } from "node:perf_hooks";
import type { DiagnosticPhaseSnapshot } from "../../infra/diagnostic-events.js";

const MAX_RECORDED_INTERVALS = 256;

type PhaseInterval<Phase extends string> = {
  phase: Phase;
  startedAt: number;
  endedAt: number;
};

export function createPhaseTimings<Phase extends string>(recordIntervals = false) {
  const totals = new Map<Phase, number>();
  const intervals: PhaseInterval<Phase>[] = [];
  const truncated = new Set<Phase>();
  const active = new Set<(now: number) => void>();
  const add = (phase: Phase, startedAt: number, endedAt: number) => {
    totals.set(phase, (totals.get(phase) ?? 0) + endedAt - startedAt);
    if (recordIntervals && endedAt > startedAt) {
      if (intervals.length < MAX_RECORDED_INTERVALS) {
        intervals.push({ phase, startedAt, endedAt });
      } else {
        truncated.add(phase);
      }
    }
  };
  return {
    totals,
    intervals,
    truncated,
    add,
    flush(now: number) {
      for (const record of active) {
        record(now);
      }
    },
    clear() {
      totals.clear();
      intervals.length = 0;
      truncated.clear();
    },
    close() {
      active.clear();
    },
    scope(initialPhase: Phase) {
      let phase: Phase | undefined = initialPhase;
      let startedAt = performance.now();
      const record = (now: number) => {
        if (phase) {
          add(phase, startedAt, now);
        }
        startedAt = now;
      };
      active.add(record);
      const scope = {
        mark(next?: Phase) {
          if (active.has(record)) {
            record(performance.now());
            phase = next;
          }
        },
        finish(this: void) {
          scope.mark();
          active.delete(record);
        },
        [Symbol.dispose]() {
          scope.finish();
        },
      };
      return scope;
    },
  };
}

export function emitRecordedPhaseTimings<Phase extends string>(
  emit: (phase: DiagnosticPhaseSnapshot) => void,
  prefix: string,
  timing: Pick<ReturnType<typeof createPhaseTimings<Phase>>, "totals" | "intervals" | "truncated">,
  startedAtMonotonic: number,
  endedAtMonotonic: number,
  {
    details,
    phases = timing.totals.keys(),
  }: { details?: Readonly<Record<string, unknown>>; phases?: Iterable<Phase> } = {},
): void {
  const endedAt = Date.now();
  const epochOffset = endedAt - endedAtMonotonic;
  const startedAt = endedAt - (endedAtMonotonic - startedAtMonotonic);
  const intervalCounts = new Map<Phase, number>();
  const intervalDetails = Object.freeze({ ...details, interval: true });
  for (const interval of timing.intervals) {
    intervalCounts.set(interval.phase, (intervalCounts.get(interval.phase) ?? 0) + 1);
    emit({
      name: `${prefix}.${interval.phase}`,
      startedAt: epochOffset + interval.startedAt,
      endedAt: epochOffset + interval.endedAt,
      durationMs: interval.endedAt - interval.startedAt,
      details: intervalDetails,
    });
  }
  for (const phase of phases) {
    const durationMs = timing.totals.get(phase);
    if (durationMs === undefined) {
      continue;
    }
    const recorded = intervalCounts.get(phase);
    const truncated = timing.truncated.has(phase);
    emit({
      name: `${prefix}.${phase}`,
      startedAt,
      endedAt,
      durationMs,
      ...(details || recorded || truncated
        ? {
            details: Object.freeze({
              ...details,
              ...(recorded ? { intervals: recorded } : {}),
              ...(truncated ? { intervalsTruncated: true } : {}),
            }),
          }
        : {}),
    });
  }
}
