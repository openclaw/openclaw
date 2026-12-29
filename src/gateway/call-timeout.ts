import {
  asSafeIntegerInRange,
  MAX_TIMER_TIMEOUT_MS,
} from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { resolvePreauthHandshakeTimeoutMs } from "../../packages/gateway-client/src/timeouts.js";
import type { EventFrame } from "../../packages/gateway-protocol/src/frame-guards.js";
import { isVitestRuntimeEnv } from "../infra/env.js";
import { resolveSafeTimeoutDelayMs } from "../utils/timer-delay.js";
import type { CallGatewayBaseOptions } from "./call-options.js";
import { MODEL_RUN_OUTPUT } from "./events.js";

export function resolveGatewayCallTimeout(
  timeoutValue: unknown,
  configuredTimeoutMs?: number,
  fallbackMs?: number,
): {
  timeoutMs: number | null;
  startupTimeoutMs: number;
  safeTimerTimeoutMs: number;
  handoffOnHello: boolean;
} {
  const hasEnvHandshakeTimeout =
    Boolean(process.env.OPENCLAW_HANDSHAKE_TIMEOUT_MS) ||
    Boolean(isVitestRuntimeEnv() && process.env.OPENCLAW_TEST_HANDSHAKE_TIMEOUT_MS);
  const resolvedHandshakeTimeoutMs = hasEnvHandshakeTimeout
    ? resolvePreauthHandshakeTimeoutMs()
    : undefined;
  const configured = asSafeIntegerInRange(configuredTimeoutMs, {
    min: 1,
    max: MAX_TIMER_TIMEOUT_MS,
  });
  const requestDefaultMs = configured ?? fallbackMs;
  const explicitTimeoutMs =
    typeof timeoutValue === "number" && Number.isFinite(timeoutValue) ? timeoutValue : undefined;
  const startupTimeoutMs =
    explicitTimeoutMs ?? Math.max(requestDefaultMs ?? 10_000, resolvedHandshakeTimeoutMs ?? 0);
  const timeoutMs =
    timeoutValue === null ? null : (explicitTimeoutMs ?? requestDefaultMs ?? startupTimeoutMs);
  const safeTimerTimeoutMs = resolveSafeTimeoutDelayMs(timeoutMs ?? startupTimeoutMs);
  const handoffOnHello =
    timeoutValue === null || (explicitTimeoutMs === undefined && requestDefaultMs !== undefined);
  return { timeoutMs, startupTimeoutMs, safeTimerTimeoutMs, handoffOnHello };
}

export function modelRunWaitOptions(
  opts: CallGatewayBaseOptions,
  timeoutMs: number,
  refresh: () => void,
) {
  const requestOptions = { timeoutMs: opts.timeoutMs, onAccepted: opts.onAccepted };
  if (
    !opts.caps?.includes(MODEL_RUN_OUTPUT) ||
    opts.method !== "agent" ||
    !opts.expectFinal ||
    asOptionalRecord(opts.params)?.modelRun !== true
  ) {
    return {
      client: { onEvent: opts.onEvent },
      request: () => requestOptions,
    };
  }
  let acceptedRequestId: string | undefined;
  return {
    client: {
      tickWatchTimeoutMs: timeoutMs,
      onEvent: (event: EventFrame) => {
        if (
          acceptedRequestId &&
          event.event === MODEL_RUN_OUTPUT &&
          asOptionalRecord(event.payload)?.requestId === acceptedRequestId
        ) {
          refresh();
        }
        opts.onEvent?.(event);
      },
    },
    request(events: readonly string[] | undefined) {
      if (!events?.includes(MODEL_RUN_OUTPUT)) {
        return requestOptions;
      }
      let requestId: string | undefined;
      return {
        timeoutMs: null,
        onSent: (id: string) => {
          requestId = id;
        },
        onAccepted: (payload: unknown) => {
          acceptedRequestId = requestId;
          refresh();
          opts.onAccepted?.(payload);
        },
      };
    },
  };
}
