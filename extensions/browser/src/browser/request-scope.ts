import { AsyncLocalStorage } from "node:async_hooks";
import type { BrowserLoginOutcome, PrivateBrowserPage } from "./operator-control.js";
import type { BrowserRequest } from "./routes/types.js";

/** Result identity stays inside the browser runtime; serialized results cannot attest a read. */
export const completedPageReads = new WeakSet<object>();

type BrowserRequestScope = {
  managedOnly?: true;
  privatePage?: { cdpUrl: string; targetId: string; view: PrivateBrowserPage };
  login?: {
    sessionKey: string;
    signal?: AbortSignal;
    wait: (completion: Promise<BrowserLoginOutcome>) => void;
  };
  /** Host-prepared local execution parity, never read from tool arguments. */
  allowLocalLoopback?: boolean;
  assertLocalLoopbackCurrent?: () => void;
  assertInvocationCurrent?: () => void;
  assertCurrent?: NonNullable<BrowserRequest["assertCurrent"]>;
  /** What local routes observed for one tool call; only those routes record into it. */
  observed?: { read: boolean; startedOrOpened: boolean };
};
// Read at request admission and in route handlers. Callbacks that outlive that point or run
// from shared event listeners must bind to the owning request (`AsyncLocalStorage.snapshot()`).
const requestScope = new AsyncLocalStorage<{ scope: BrowserRequestScope; active: boolean }>();

/** Carry host-prepared policy through the in-process Browser transport. */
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
    // Detached callbacks can inherit ALS but cannot retain a completed request's grant.
    entry.active = false;
  }
}

export function getBrowserRequestScope(): BrowserRequestScope | undefined {
  const entry = requestScope.getStore();
  return entry?.active ? entry.scope : undefined;
}

export function getBoundBrowserTargetId(page: PrivateBrowserPage["page"]): string | undefined {
  const bound = getBrowserRequestScope()?.privatePage;
  return bound?.view.page === page ? bound.targetId : undefined;
}

export function noteBrowserPageAccess(effect: "read" | "startedOrOpened"): void {
  const observed = getBrowserRequestScope()?.observed;
  if (observed) {
    observed[effect] = true;
  }
}
