import type { Dispatcher } from "undici";
import type { EnvHttpProxyAgentProxyOptions } from "./proxy-env.js";
import type { PinnedDispatcherPolicy } from "./ssrf.js";
import {
  createHttp1Agent,
  createHttp1EnvHttpProxyAgent,
  createHttp1ProxyAgent,
} from "./undici-runtime.js";

/** Builds a dispatcher for a policy whose caller owns destination validation. */
export function createPolicyDispatcherWithoutPinnedDns(
  dispatcherPolicy?: PinnedDispatcherPolicy,
  timeoutMs?: number,
  streamTimeoutMs?: number,
  envProxyOptions?: EnvHttpProxyAgentProxyOptions,
): Dispatcher | null {
  if (!dispatcherPolicy && streamTimeoutMs === undefined) {
    return null;
  }
  const streamTimeouts = { bodyTimeout: streamTimeoutMs, headersTimeout: streamTimeoutMs };

  if (!dispatcherPolicy || dispatcherPolicy.mode === "direct") {
    return createHttp1Agent({ ...streamTimeouts, connect: dispatcherPolicy?.connect }, timeoutMs);
  }

  if (dispatcherPolicy.mode === "env-proxy") {
    return createHttp1EnvHttpProxyAgent(
      {
        ...streamTimeouts,
        ...envProxyOptions,
        ...(dispatcherPolicy.connect ? { connect: { ...dispatcherPolicy.connect } } : {}),
        ...(dispatcherPolicy.proxyTls ? { proxyTls: { ...dispatcherPolicy.proxyTls } } : {}),
      },
      timeoutMs,
    );
  }

  const proxyUrl = dispatcherPolicy.proxyUrl.trim();
  const requestTls = dispatcherPolicy.proxyTls;
  return createHttp1ProxyAgent(
    { ...streamTimeouts, uri: proxyUrl, ...(requestTls ? { requestTls: { ...requestTls } } : {}) },
    timeoutMs,
  );
}
