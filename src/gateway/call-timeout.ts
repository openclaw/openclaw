import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { resolvePreauthHandshakeTimeoutMs } from "../../packages/gateway-client/src/timeouts.js";
import { isVitestRuntimeEnv } from "../infra/env.js";
import { resolveSafeTimeoutDelayMs } from "../utils/timer-delay.js";
import type { CallGatewayBaseOptions } from "./call-options.js";

export function isFinalModelRunRequest(
  input: Pick<CallGatewayBaseOptions, "method" | "params" | "expectFinal">,
) {
  return (
    input.method === "agent" &&
    input.expectFinal === true &&
    asOptionalRecord(input.params)?.modelRun === true
  );
}

export function resolveGatewayCallTimeout(input: CallGatewayBaseOptions) {
  const waitForModelRunDeadline = input.timeoutMs === null && isFinalModelRunRequest(input);
  // Keep the original caller budget through startup retries and legacy acceptance.
  const timeoutValue = waitForModelRunDeadline ? 120_000 : input.timeoutMs;
  const hasEnvHandshakeTimeout =
    Boolean(process.env.OPENCLAW_HANDSHAKE_TIMEOUT_MS) ||
    Boolean(isVitestRuntimeEnv() && process.env.OPENCLAW_TEST_HANDSHAKE_TIMEOUT_MS);
  const resolvedHandshakeTimeoutMs = hasEnvHandshakeTimeout
    ? resolvePreauthHandshakeTimeoutMs()
    : undefined;
  const defaultTimeoutMs =
    typeof resolvedHandshakeTimeoutMs === "number" && resolvedHandshakeTimeoutMs > 10_000
      ? resolvedHandshakeTimeoutMs
      : 10_000;
  const explicitTimeoutMs =
    typeof timeoutValue === "number" && Number.isFinite(timeoutValue) ? timeoutValue : undefined;
  const startupTimeoutMs = explicitTimeoutMs ?? defaultTimeoutMs;
  const timeoutMs = timeoutValue === null ? null : (explicitTimeoutMs ?? defaultTimeoutMs);
  const safeTimerTimeoutMs = resolveSafeTimeoutDelayMs(timeoutMs ?? startupTimeoutMs);
  return { timeoutMs, startupTimeoutMs, safeTimerTimeoutMs, waitForModelRunDeadline };
}
