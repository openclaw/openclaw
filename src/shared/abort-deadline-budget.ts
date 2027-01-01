import { AsyncLocalStorage } from "node:async_hooks";

type EnclosingJobBudget = () => number | undefined;

const activeJobBudget = new AsyncLocalStorage<EnclosingJobBudget>();

export function runWithJobBudget<T>(getRemainingMs: EnclosingJobBudget, run: () => T): T {
  return activeJobBudget.run(getRemainingMs, run);
}

export function readJobRemainingBudgetMs(): number | undefined {
  return activeJobBudget.getStore()?.();
}
