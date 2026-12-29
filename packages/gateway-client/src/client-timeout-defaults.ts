import { resolvePackageTimeoutMs } from "@openclaw/normalization-core/timeout-defaults";
import type { GatewayClientOptions } from "./client.js";
import {
  DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
  DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS,
  resolveConnectChallengeTimeoutMs,
  resolvePreauthHandshakeTimeoutMs,
} from "./timeouts.js";

export function resolveClientHandshakeTimeouts(
  options: Pick<
    GatewayClientOptions,
    "env" | "preauthHandshakeTimeoutMs" | "connectChallengeTimeoutMs"
  >,
) {
  const configured = options.preauthHandshakeTimeoutMs;
  const handshakeMs = resolvePreauthHandshakeTimeoutMs({
    env: options.env,
    configuredTimeoutMs:
      typeof configured === "number" && Number.isFinite(configured) && configured > 0
        ? configured
        : resolvePackageTimeoutMs("gateway-client.handshake", DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS),
  });
  const challengeMs = resolveConnectChallengeTimeoutMs(options.connectChallengeTimeoutMs, {
    env: options.env,
    configuredTimeoutMs: handshakeMs,
  });
  return { handshakeMs, challengeMs };
}

export function resolveClientRequestTimeoutMs(explicit?: number): number {
  return typeof explicit === "number" && Number.isFinite(explicit)
    ? explicit
    : resolvePackageTimeoutMs("gateway-client.request", DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS);
}

export function resolveClientSubscriptionTimeoutOptions() {
  const configured = resolvePackageTimeoutMs("gateway-client.request", 0);
  return configured
    ? { timeoutMs: configured }
    : { timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS, defaultTimeout: true as const };
}
