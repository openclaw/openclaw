import http from "node:http";
import https from "node:https";
import { hasProxyEnvConfigured } from "openclaw/plugin-sdk/security-runtime";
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

const LOOPBACK_ENTRIES = "localhost,127.0.0.1,[::1]";

function noProxyValueCoversLocalhost(value: string | undefined): boolean {
  if (value === "*") {
    return true;
  }
  const entries = new Set(
    (value ?? "")
      .split(",")
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean),
  );
  return (
    entries.has("localhost") &&
    entries.has("127.0.0.1") &&
    (entries.has("[::1]") || entries.has("::1"))
  );
}

function appendLoopbackEntries(value: string | undefined): string {
  if (value === "*") {
    return "*";
  }
  return value ? `${value},${LOOPBACK_ENTRIES}` : LOOPBACK_ENTRIES;
}

let noProxyLeaseCount = 0;
type NoProxyName = "NO_PROXY" | "no_proxy";
let noProxySnapshot: Record<NoProxyName, string | undefined> | null = null;

export async function withNoProxyForCdpUrl<T>(url: string, fn: () => Promise<T>): Promise<T> {
  if (!isLoopbackHost(URL.parse(url)?.hostname ?? "") || !hasProxyEnvConfigured()) {
    return await fn();
  }
  if (
    noProxyLeaseCount === 0 &&
    !(
      noProxyValueCoversLocalhost(process.env.NO_PROXY) &&
      noProxyValueCoversLocalhost(process.env.no_proxy)
    )
  ) {
    const previous = { NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy };
    Object.assign(process.env, {
      NO_PROXY: appendLoopbackEntries(previous.NO_PROXY ?? previous.no_proxy),
      no_proxy: appendLoopbackEntries(previous.no_proxy ?? previous.NO_PROXY),
    });
    noProxySnapshot = previous;
  }
  noProxyLeaseCount += 1;
  try {
    return await fn();
  } finally {
    noProxyLeaseCount -= 1;
    if (noProxyLeaseCount === 0 && noProxySnapshot) {
      for (const name of ["NO_PROXY", "no_proxy"] as const) {
        if (noProxySnapshot[name] !== undefined) {
          process.env[name] = noProxySnapshot[name];
        } else {
          delete process.env[name];
        }
      }
      noProxySnapshot = null;
    }
  }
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
