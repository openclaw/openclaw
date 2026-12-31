import { MAX_TIMER_TIMEOUT_MS, resolveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { resolveBrowserStartupTimeoutMs } from "./browser/startup-timeout.js";

const DEFAULT_BROWSER_PROXY_TIMEOUT_MS = 20_000;
const BROWSER_PROXY_GATEWAY_TIMEOUT_SLACK_MS = 5_000;

type TimeoutConfig = Parameters<typeof resolveTimeoutMs>[2];

export function resolveBrowserProxyTimeoutMs(timeoutMs?: number, cfg?: TimeoutConfig): number {
  return resolveTimerTimeoutMs(
    timeoutMs,
    resolveTimeoutMs("plugin.browser.proxy.request", DEFAULT_BROWSER_PROXY_TIMEOUT_MS, cfg),
  );
}

export type BrowserRequestTimeoutSource = "explicit" | "inferred";

export function resolveBrowserProxyTimeouts(
  timeoutMs?: number,
  cfg?: TimeoutConfig,
  source: BrowserRequestTimeoutSource = "explicit",
) {
  const startupMs = resolveBrowserStartupTimeoutMs(cfg);
  const slackMs = resolveTimeoutMs(
    "plugin.browser.proxy.transport-grace",
    BROWSER_PROXY_GATEWAY_TIMEOUT_SLACK_MS,
    cfg,
  );
  const configuredMs =
    source === "inferred" ? resolveTimeoutMs("plugin.browser.proxy.request", 0, cfg) : 0;
  const proxyTimeoutMs = Math.min(
    configuredMs || resolveBrowserProxyTimeoutMs(timeoutMs, cfg),
    Math.max(1, MAX_TIMER_TIMEOUT_MS - startupMs - 2 * slackMs),
  );
  const nodeInvokeTimeoutMs = Math.min(MAX_TIMER_TIMEOUT_MS, proxyTimeoutMs + startupMs + slackMs);
  const gatewayTimeoutMs = Math.min(MAX_TIMER_TIMEOUT_MS, nodeInvokeTimeoutMs + slackMs);
  return { proxyTimeoutMs, nodeInvokeTimeoutMs, gatewayTimeoutMs };
}
