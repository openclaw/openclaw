import { MAX_TIMER_TIMEOUT_MS } from "openclaw/plugin-sdk/number-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import {
  BROWSER_STARTUP_GRACE_MS,
  DEFAULT_BROWSER_LOCAL_CDP_READY_TIMEOUT_MS,
  DEFAULT_BROWSER_LOCAL_LAUNCH_TIMEOUT_MS,
} from "./constants.js";

export function resolveBrowserStartupTimeoutMs(cfg?: Parameters<typeof resolveTimeoutMs>[2]) {
  const launchMs = resolveTimeoutMs(
    "plugin.browser.local-launch",
    DEFAULT_BROWSER_LOCAL_LAUNCH_TIMEOUT_MS,
    cfg,
  );
  const readyMs = resolveTimeoutMs(
    "plugin.browser.local-cdp-ready",
    DEFAULT_BROWSER_LOCAL_CDP_READY_TIMEOUT_MS,
    cfg,
  );
  return resolveTimeoutMs(
    "plugin.browser.startup",
    Math.min(MAX_TIMER_TIMEOUT_MS, launchMs + readyMs + BROWSER_STARTUP_GRACE_MS),
    cfg,
  );
}
