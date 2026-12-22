import { performance } from "node:perf_hooks";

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
