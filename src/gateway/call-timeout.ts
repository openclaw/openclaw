import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { resolvePreauthHandshakeTimeoutMs } from "../../packages/gateway-client/src/timeouts.js";
import type { EventFrame } from "../../packages/gateway-protocol/src/frame-guards.js";
import { isVitestRuntimeEnv } from "../infra/env.js";
import { resolveSafeTimeoutDelayMs } from "../utils/timer-delay.js";
import type { CallGatewayBaseOptions } from "./call-options.js";
import { MODEL_RUN_OUTPUT } from "./model-run-output.js";

export function resolveGatewayCallTimeout(timeoutValue: unknown): {
  timeoutMs: number | null;
  startupTimeoutMs: number;
  safeTimerTimeoutMs: number;
} {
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
  return { timeoutMs, startupTimeoutMs, safeTimerTimeoutMs };
}

export function modelRunWaitOptions(
  opts: CallGatewayBaseOptions,
  timeoutMs: number,
  refresh: () => void,
) {
  if (
    !opts.caps?.includes(MODEL_RUN_OUTPUT) ||
    opts.method !== "agent" ||
    !opts.expectFinal ||
    asOptionalRecord(opts.params)?.modelRun !== true
  ) {
    return {
      client: { onEvent: opts.onEvent },
      request: { timeoutMs: opts.timeoutMs, onAccepted: opts.onAccepted },
    };
  }
  let requestId: string | undefined;
  let accepted = false;
  return {
    client: {
      // The caller owns the deadline, even if a healthy peer sends no socket ticks.
      tickWatchTimeoutMs: timeoutMs,
      onEvent: (event: EventFrame) => {
        if (
          accepted &&
          requestId &&
          event.event === MODEL_RUN_OUTPUT &&
          asOptionalRecord(event.payload)?.requestId === requestId
        ) {
          refresh();
        }
        opts.onEvent?.(event);
      },
    },
    request: {
      timeoutMs: null,
      onSent: (id: string) => {
        requestId = id;
      },
      onAccepted: (payload: unknown) => {
        accepted = asOptionalRecord(payload)?.modelRunOutput === true;
        if (accepted) {
          refresh();
        }
        opts.onAccepted?.(payload);
      },
    },
  };
}
