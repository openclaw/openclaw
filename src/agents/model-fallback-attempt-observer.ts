import { AsyncLocalStorage } from "node:async_hooks";
import type { ModelCandidate } from "./model-fallback.types.js";

type ModelFallbackAttemptObservation = {
  runId: string;
  report?: (model: ModelCandidate) => void;
};

const observation = new AsyncLocalStorage<ModelFallbackAttemptObservation>();

/** Bind the observer to the executing candidate, including after a hook changes its route. */
export async function withModelFallbackAttemptObserver<T>(
  runId: string,
  report: (model: ModelCandidate) => void | Promise<void>,
  run: () => Promise<T>,
): Promise<T> {
  let notification: Promise<void> | undefined;
  const scope: ModelFallbackAttemptObservation = {
    runId,
    report(model) {
      scope.report = undefined;
      notification = Promise.resolve(report(model));
    },
  };
  try {
    return await observation.run(scope, run);
  } finally {
    // A retained request continuation must not report into a settled candidate.
    scope.report = undefined;
    await notification;
  }
}

export function reportModelFallbackAttempt(runId: string, model: ModelCandidate): void {
  const scope = observation.getStore();
  if (scope?.runId === runId) {
    scope.report?.(model);
  }
}
