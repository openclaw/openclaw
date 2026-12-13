import { createChangeListeners } from "../../../src/shared/listeners.js";

// `null` is a refused Gateway reconnect rather than one failed resource.
let browserAuth:
  | {
      reportFailure: (url: string | null) => void;
      pendingCheck?: () => Promise<void> | undefined;
    }
  | undefined;
const restoredListeners = createChangeListeners({ snapshot: true });

export function bindBrowserHttpFailures(
  reportFailure: (url: string | null) => void,
  pendingCheck?: () => Promise<void> | undefined,
): () => void {
  browserAuth = { reportFailure, pendingCheck };
  return () => {
    browserAuth = undefined;
  };
}

/** The active classification only; reading this never starts an HTTP request. */
export function getPendingBrowserAuthCheck(): Promise<void> | undefined {
  return browserAuth?.pendingCheck?.();
}

export function reportBrowserAccessDenied(): void {
  browserAuth?.reportFailure(null);
}

export function subscribeBrowserAuthRestored(listener: () => void): () => void {
  const stop = restoredListeners.subscribe(listener);
  return () => {
    stop();
  };
}

export function notifyBrowserAuthRestored(): void {
  // A retry can replace its resource subscription during notification.
  restoredListeners.publish();
}

/** Preserve each caller's response, cancellation, and retry policy. */
export async function fetchControlUiResource(url: string, init?: RequestInit): Promise<Response> {
  const reportFailure = () => {
    if (!init?.signal?.aborted) {
      browserAuth?.reportFailure(url);
    }
  };
  try {
    const response = await fetch(url, init);
    if (response.status === 401) {
      reportFailure();
    }
    return response;
  } catch (error) {
    reportFailure();
    throw error;
  }
}
