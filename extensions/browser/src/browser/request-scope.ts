import { AsyncLocalStorage } from "node:async_hooks";
import type { BrowserRequest } from "./routes/types.js";

export const completedPageReads = new WeakSet<object>();

export type BrowserPageObservation = {
  read: boolean;
  startedOrOpened: boolean;
  signInForm?: "check" | "probe" | boolean;
  inputTypes?: string[];
};

type BrowserRequestScope = {
  managedOnly?: true;
  toolTab?: { select(targetId: string): void; signal: AbortSignal };
  allowLocalLoopback?: boolean;
  assertLocalLoopbackCurrent?: () => void;
  assertInvocationCurrent?: () => void;
  assertCurrent?: NonNullable<BrowserRequest["assertCurrent"]>;
  observed?: BrowserPageObservation;
};
const requestScope = new AsyncLocalStorage<{ scope: BrowserRequestScope; active: boolean }>();

export async function withBrowserRequestScope<T>(
  scope: BrowserRequestScope,
  run: () => Promise<T>,
): Promise<T> {
  const entry = { scope, active: true };
  if (scope.assertInvocationCurrent) {
    const assertCurrent = scope.assertInvocationCurrent;
    entry.scope = {
      ...scope,
      assertInvocationCurrent: () => {
        if (!entry.active) {
          throw new Error("Browser request has completed");
        }
        assertCurrent();
      },
    };
  }
  try {
    return await requestScope.run(entry, run);
  } finally {
    entry.active = false;
  }
}

export function getBrowserRequestScope(): BrowserRequestScope | undefined {
  const entry = requestScope.getStore();
  return entry?.active ? entry.scope : undefined;
}

export function noteBrowserPageAccess(effect: "read" | "startedOrOpened"): void {
  const observed = getBrowserRequestScope()?.observed;
  if (observed) {
    observed[effect] = true;
  }
}
