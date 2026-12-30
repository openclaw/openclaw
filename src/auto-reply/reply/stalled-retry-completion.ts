import type { SessionTarget } from "../../sessions/session-controller.target.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

export type StalledRetryFacts = {
  sessionId: string;
  previousWriterRunId: string | undefined;
  target: SessionTarget | undefined;
  partialRejected: boolean;
};

const stalledRetries = resolveGlobalSingleton(
  Symbol.for("openclaw.stalledRetryCompletions"),
  () => new WeakMap<object, StalledRetryFacts>(),
);

export function recordStalledRetryCompletion<T extends object>(
  completion: T,
  facts: StalledRetryFacts,
): T {
  stalledRetries.set(completion, facts);
  return completion;
}

export function readStalledRetryCompletion(completion: object): StalledRetryFacts | undefined {
  return stalledRetries.get(completion);
}
