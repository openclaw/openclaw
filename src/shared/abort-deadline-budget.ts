import { AsyncLocalStorage } from "node:async_hooks";
import { getAgentRunContext } from "../infra/agent-run-registry.js";

const abortRemainingBudgetMs: unique symbol = Symbol("openclaw.abortRemainingBudgetMs");

type BudgetedAbortSignal = AbortSignal & {
  [abortRemainingBudgetMs]?: () => number | undefined;
};

type EnclosingJobBudget = () => number | undefined;

const activeJobBudget = new AsyncLocalStorage<EnclosingJobBudget>();

export function attachAbortRemainingBudgetMs(
  signal: AbortSignal,
  getRemainingMs: EnclosingJobBudget,
): void {
  (signal as BudgetedAbortSignal)[abortRemainingBudgetMs] = getRemainingMs;
}

export function readAbortRemainingBudgetMs(signal: AbortSignal | undefined): number | undefined {
  if (!signal) {
    return undefined;
  }
  return (signal as BudgetedAbortSignal)[abortRemainingBudgetMs]?.();
}

export function runWithJobBudget<T>(getRemainingMs: EnclosingJobBudget, run: () => T): T {
  return activeJobBudget.run(getRemainingMs, run);
}

export function readJobRemainingBudgetMs(): number | undefined {
  return activeJobBudget.getStore()?.();
}

export function readEnclosingJobBudgetMs(runId?: string, signal?: AbortSignal): number | undefined {
  return (
    readJobRemainingBudgetMs() ??
    readAbortRemainingBudgetMs(signal) ??
    (runId ? getAgentRunContext(runId)?.getRemainingJobBudgetMs?.() : undefined)
  );
}
