import {
  addTimerTimeoutGraceMs,
  clampTimerTimeoutMs,
  resolveTimerTimeoutMs,
} from "openclaw/plugin-sdk/number-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";

export const CDP_HTTP_REQUEST_TIMEOUT_MS = 1500;
export const CDP_WS_HANDSHAKE_TIMEOUT_MS = 5000;
export const CDP_JSON_NEW_TIMEOUT_MS = 1500;
export const PLAYWRIGHT_TARGET_INFO_TIMEOUT_MS = 2000;

export const CHROME_REACHABILITY_TIMEOUT_MS = 500;
export const CHROME_WS_READY_TIMEOUT_MS = 800;
export const MANAGED_CDP_READY_HTTP_TIMEOUT_MS = 1500;
export const CHROME_BOOTSTRAP_PREFS_TIMEOUT_MS = 10_000;
export const CHROME_BOOTSTRAP_PREFS_POLL_MS = 100;
export const CHROME_BOOTSTRAP_EXIT_TIMEOUT_MS = 5000;
export const CHROME_BOOTSTRAP_EXIT_POLL_MS = 50;
export const CHROME_LAUNCH_READY_POLL_MS = 200;
export const CHROME_STOP_TIMEOUT_MS = 2500;
export const CHROME_STOP_PROBE_TIMEOUT_MS = 200;
export const CHROME_STDERR_HINT_MAX_CHARS = 2000;

const PROFILE_HTTP_REACHABILITY_TIMEOUT_MS = 300;
const PROFILE_WS_REACHABILITY_MIN_TIMEOUT_MS = 200;
const PROFILE_WS_REACHABILITY_MAX_TIMEOUT_MS = 2000;
export const PROFILE_ATTACH_RETRY_TIMEOUT_MS = 1200;
export const CHROME_MCP_ATTACH_READY_WINDOW_MS = 8000;
export const CHROME_MCP_ATTACH_READY_POLL_MS = 200;

export function usesFastLoopbackCdpProbeClass(params: {
  profileIsLoopback: boolean;
  attachOnly?: boolean;
}): boolean {
  return params.profileIsLoopback && params.attachOnly !== true;
}

export function resolveCdpReachabilityTimeouts(params: {
  profileIsLoopback: boolean;
  attachOnly?: boolean;
  timeoutMs?: number;
  remoteHttpTimeoutMs: number;
  remoteHandshakeTimeoutMs: number;
}): { httpTimeoutMs: number; wsTimeoutMs: number } {
  const normalized = clampTimerTimeoutMs(params.timeoutMs);
  const remoteHttpTimeoutMs = resolveTimerTimeoutMs(
    params.remoteHttpTimeoutMs,
    resolveTimeoutMs("plugin.browser.cdp.http-request", CDP_HTTP_REQUEST_TIMEOUT_MS),
  );
  const remoteHandshakeTimeoutMs = resolveTimerTimeoutMs(
    params.remoteHandshakeTimeoutMs,
    resolveTimeoutMs("plugin.browser.cdp.ws-handshake", CDP_WS_HANDSHAKE_TIMEOUT_MS),
  );
  if (
    usesFastLoopbackCdpProbeClass({
      profileIsLoopback: params.profileIsLoopback,
      attachOnly: params.attachOnly,
    })
  ) {
    const httpTimeoutMs =
      normalized ??
      resolveTimeoutMs("plugin.browser.cdp.loopback-probe", PROFILE_HTTP_REACHABILITY_TIMEOUT_MS);
    const wsTimeoutMs = Math.max(
      resolveTimeoutMs(
        "plugin.browser.cdp.loopback-ws-probe-min",
        PROFILE_WS_REACHABILITY_MIN_TIMEOUT_MS,
      ),
      Math.min(
        resolveTimeoutMs(
          "plugin.browser.cdp.loopback-ws-probe-max",
          PROFILE_WS_REACHABILITY_MAX_TIMEOUT_MS,
        ),
        httpTimeoutMs * 2,
      ),
    );
    return { httpTimeoutMs, wsTimeoutMs };
  }

  if (normalized !== undefined) {
    const requestedWsTimeoutMs = addTimerTimeoutGraceMs(normalized, normalized) ?? normalized;
    return {
      httpTimeoutMs: Math.max(normalized, remoteHttpTimeoutMs),
      wsTimeoutMs: Math.max(requestedWsTimeoutMs, remoteHandshakeTimeoutMs),
    };
  }
  return {
    httpTimeoutMs: remoteHttpTimeoutMs,
    wsTimeoutMs: remoteHandshakeTimeoutMs,
  };
}
