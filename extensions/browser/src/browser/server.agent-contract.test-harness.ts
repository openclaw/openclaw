import {
  getBrowserControlServerBaseUrl,
  installBrowserControlServerHooks,
  startBrowserControlServerFromConfig,
} from "./server.control-server.test-harness.js";
import { getBrowserTestFetch } from "./test-support/fetch.js";

type StartupFetch = (
  url: string,
  init: { method: "POST" },
) => Promise<{ json(): Promise<unknown> }>;

export function installAgentContractHooks() {
  installBrowserControlServerHooks();
}

export async function startServerAndBase(fetch?: StartupFetch): Promise<string> {
  const started = await startBrowserControlServerFromConfig();
  if (!started?.server?.listening) {
    throw new Error("Browser control server did not start its HTTP listener");
  }
  const base = getBrowserControlServerBaseUrl();
  const realFetch = fetch ?? getBrowserTestFetch();
  const response = await realFetch(`${base}/start`, { method: "POST" });
  await response.json();
  return base;
}

export async function postJson<T>(url: string, body?: unknown): Promise<T> {
  const realFetch = getBrowserTestFetch();
  const res = await realFetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return (await res.json()) as T;
}
