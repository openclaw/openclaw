import { computeBackoff } from "openclaw/plugin-sdk/runtime-env";

const IRC_RECONNECT_BACKOFF = {
  initialMs: 1_000,
  maxMs: 30_000,
  factor: 2,
  jitter: 0.2,
} as const;
const IRC_RECONNECT_STABLE_MS = 60_000;

export function createIrcReconnectBackoff() {
  let attempt = 0;
  let connectedAt: number | undefined;
  return {
    markConnected: () => {
      connectedAt = performance.now();
    },
    nextDelayMs: () => {
      if (connectedAt !== undefined && performance.now() - connectedAt >= IRC_RECONNECT_STABLE_MS) {
        attempt = 0;
      }
      connectedAt = undefined;
      attempt += 1;
      return computeBackoff(IRC_RECONNECT_BACKOFF, attempt);
    },
  };
}
