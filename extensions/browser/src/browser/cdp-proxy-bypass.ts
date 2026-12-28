import http from "node:http";
import https from "node:https";
import { isLoopbackHost } from "openclaw/plugin-sdk/ssrf-runtime";
import { registerManagedProxyBrowserCdpBypass } from "openclaw/plugin-sdk/ssrf-runtime-internal";

const directHttpAgent = new http.Agent();
const directHttpsAgent = new https.Agent();

export function getDirectAgentForCdp(url: string): http.Agent | https.Agent | undefined {
  const parsed = URL.parse(url);
  if (parsed && isLoopbackHost(parsed.hostname)) {
    return parsed.protocol === "https:" || parsed.protocol === "wss:"
      ? directHttpsAgent
      : directHttpAgent;
  }
  return undefined;
}

export function withManagedProxyForCdpUrl<T>(url: string, fn: () => T): T {
  const release = registerManagedProxyBrowserCdpBypass(url);
  let result: T;
  try {
    result = fn();
  } catch (err) {
    release?.();
    throw err;
  }

  const maybeThenable = result as unknown;
  if (
    typeof maybeThenable === "object" &&
    maybeThenable !== null &&
    "finally" in maybeThenable &&
    typeof maybeThenable.finally === "function"
  ) {
    return maybeThenable.finally(() => release?.()) as T;
  }
  release?.();
  return result;
}

export function assertManagedProxyAllowsCdpUrl(url: string): void {
  withManagedProxyForCdpUrl(url, () => undefined);
}
