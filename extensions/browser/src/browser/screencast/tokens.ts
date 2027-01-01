import type { SsrFPolicy } from "openclaw/plugin-sdk/security-runtime";
import { createOneTimeTicketStore } from "openclaw/plugin-sdk/websocket-runtime";
import { createBrowserTabObservation } from "../../browser-runtime-state.js";

export type BrowserScreencastTokenParams = {
  profileName: string;
  observePasskeys?: boolean;
  targetId: string;
  cdpUrl: string;
  cdpPolicy: SsrFPolicy;
  maxWidth: number;
  maxHeight: number;
  quality: number;
  maxFps?: number;
  profileSignal: AbortSignal;
  lifecycleSignal: AbortSignal;
  requesterSignal?: AbortSignal;
  isRequesterCurrent?: () => boolean;
  releaseRequester?: () => void;
  assertCurrent: () => void;
  checkNavigationAllowed: (url: string) => Promise<void>;
};

const tokens = createOneTimeTicketStore<BrowserScreencastTokenParams>({
  ttlMs: 60_000,
  onExpire: (params) => params.releaseRequester?.(),
});

export function mintBrowserScreencastToken(params: BrowserScreencastTokenParams): {
  token: string;
  expiresAtMs: number;
} {
  const observer = createBrowserTabObservation(Boolean(params.requesterSignal));
  observer.select(params.targetId);
  const signal = params.requesterSignal
    ? AbortSignal.any([params.requesterSignal, observer.signal])
    : observer.signal;
  const release = params.releaseRequester;
  const onAbort = () => params.releaseRequester?.();
  params.requesterSignal = signal;
  let released = false;
  params.releaseRequester = () => {
    if (released) {
      return;
    }
    released = true;
    signal.removeEventListener("abort", onAbort);
    observer.release();
    release?.();
  };
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) {
    params.releaseRequester();
  }
  return tokens.mint(params, { revokeSignal: signal });
}

export function consumeBrowserScreencastToken(
  token: string,
): BrowserScreencastTokenParams | undefined {
  const params = token === token.trim() ? tokens.consume(token) : undefined;
  if (params && (params.requesterSignal?.aborted || params.isRequesterCurrent?.() === false)) {
    params.releaseRequester?.();
    return undefined;
  }
  return params;
}

export function clearBrowserScreencastTokens(): void {
  tokens.clear();
}
