import { afterEach, vi } from "vitest";

export function restoreMocksAndGlobals(): void {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
}

export function useMockCleanup(options: {
  clearBody?: boolean;
  realTimers?: boolean;
  unstubGlobals?: boolean;
}): void {
  afterEach(() => {
    if (options.clearBody) {
      document.body.replaceChildren();
    }
    if (options.realTimers) {
      vi.useRealTimers();
    }
    if (options.unstubGlobals) {
      restoreMocksAndGlobals();
    } else {
      vi.restoreAllMocks();
    }
  });
}

export function mockDocumentVisibility(initial: DocumentVisibilityState = "visible") {
  let visibility = initial;
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  return (next: DocumentVisibilityState) => {
    visibility = next;
    document.dispatchEvent(new Event("visibilitychange"));
  };
}
