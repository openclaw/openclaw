import { AsyncLocalStorage } from "node:async_hooks";
import type { DatabaseSync } from "node:sqlite";

export type ContinuationTurnExecutionContext = {
  db: DatabaseSync;
  turnRunId: string;
  entryIds: readonly string[];
  rootEntryIds: readonly string[];
  frozenContextEntryIds?: readonly string[];
  pendingActionId?: string | null;
  existingInvocationKey?: string | null;
  invocationHandle?: { invocationKey?: string };
};

const continuationTurnContextStorage = new AsyncLocalStorage<ContinuationTurnExecutionContext>();

/** @internal Directly tested; production calls via runWithAdoptedContinuationTurnContext. */
export function runWithContinuationTurnContext<T>(
  ctx: ContinuationTurnExecutionContext,
  fn: () => T,
): T {
  return continuationTurnContextStorage.run(ctx, fn);
}

export function getActiveContinuationTurnContext(): ContinuationTurnExecutionContext | undefined {
  return continuationTurnContextStorage.getStore();
}
