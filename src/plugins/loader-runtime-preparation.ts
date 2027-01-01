import { throwIfSettledRejected } from "../infra/error-graph-internal.js";
import type { loadRuntimePluginCandidate } from "./loader-runtime-candidate.js";
import {
  assertPluginCacheCurrent,
  getPluginCache,
  getPluginCacheRetirementSignal,
} from "./plugin-cache.js";
import {
  isPluginSourceAcquisitionError,
  PluginInventoryRetiredError,
} from "./plugin-instance-error.js";

type CandidateSteps = ReturnType<typeof loadRuntimePluginCandidate>;
type RunCandidate = <T>(run: () => T) => T;
export type PendingPluginPreparation = {
  id: string;
  steps: CandidateSteps;
  prepare: () => Promise<void>;
};

export function* finishPluginCandidate(
  steps: CandidateSteps,
  initialStep: IteratorResult<(() => Promise<void>) | undefined, void>,
  runCandidate: RunCandidate,
): Generator<(() => Promise<void>) | undefined, void> {
  let step = initialStep;
  while (!step.done) {
    const prepare = step.value;
    const retirement = getPluginCacheRetirementSignal(getPluginCache());
    try {
      yield prepare && (() => runCandidate(prepare));
      // Retained recoveries see cancellation before cache disposal can begin.
      assertPluginCacheCurrent(retirement);
      step = runCandidate(() => steps.next());
    } catch (error) {
      step = runCandidate(() => steps.throw(error));
      // A non-strict candidate can record the failure. Retirement stops the entire load.
      if (retirement.aborted) {
        throw error;
      }
    }
  }
}
export function* finishPluginPreparations(
  preparing: PendingPluginPreparation[],
  runCandidate: RunCandidate,
): Generator<(() => Promise<void>) | undefined, void> {
  if (!preparing.length) {
    return;
  }
  const batch = preparing.splice(0);
  let resumed = false;
  let outcomes: PromiseSettledResult<void>[] | undefined;
  yield async () => {
    outcomes = await Promise.allSettled(
      batch.map(({ prepare }) => Promise.resolve().then(() => runCandidate(prepare))),
    );
    // The sync caller already acquired its source. Ignore only a superseded
    // source read so disposal and worker failures still reach the async caller.
    if (resumed) {
      const failures = outcomes.filter(
        (item) => item.status === "rejected" && !isPluginSourceAcquisitionError(item.reason),
      );
      throwIfSettledRejected(failures, "Plugin preparation failed after synchronous completion");
    }
  };
  resumed = true;
  let completed = 0;
  try {
    if (getPluginCache().retirement) {
      throw new PluginInventoryRetiredError();
    }
    for (const { steps } of batch) {
      const outcome = outcomes?.[completed];
      completed++;
      const step = runCandidate(() =>
        outcome?.status === "rejected" ? steps.throw(outcome.reason) : steps.next(),
      );
      yield* finishPluginCandidate(steps, step, runCandidate);
      yield;
      if (getPluginCache().retirement) {
        throw new PluginInventoryRetiredError();
      }
    }
  } catch (error) {
    const failures: unknown[] = [error];
    for (const { steps } of batch.slice(completed)) {
      try {
        runCandidate(() => steps.throw(new PluginInventoryRetiredError()));
      } catch (cleanupError) {
        failures.push(cleanupError);
      }
    }
    if (failures.length > 1) {
      throw new AggregateError(failures, "Plugin preparation and rollback failed", {
        cause: error,
      });
    }
    throw error;
  }
}
