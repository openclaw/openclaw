const abortRemainingBudgetMs: unique symbol = Symbol("openclaw.abortRemainingBudgetMs");

type BudgetedAbortSignal = AbortSignal & {
  [abortRemainingBudgetMs]?: () => number | undefined;
};

/** Publish an enclosing owner's monotonic remaining budget on its abort signal. */
export function attachAbortRemainingBudgetMs(
  signal: AbortSignal,
  getRemainingMs: () => number | undefined,
): void {
  (signal as BudgetedAbortSignal)[abortRemainingBudgetMs] = getRemainingMs;
}

/** Read an enclosing owner's remaining budget, if one was published. */
export function readAbortRemainingBudgetMs(signal: AbortSignal | undefined): number | undefined {
  if (!signal) {
    return undefined;
  }
  return (signal as BudgetedAbortSignal)[abortRemainingBudgetMs]?.();
}
