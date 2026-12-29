import {
  addTimerTimeoutGraceMs,
  clampPositiveTimerTimeoutMs,
} from "openclaw/plugin-sdk/number-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import type { QaSuiteRuntimeEnv } from "./suite-runtime-types.js";

export function resolveQaGatewayTimeoutWithGraceMs(
  timeoutMs: unknown,
  cfg?: QaSuiteRuntimeEnv["cfg"],
): number | undefined {
  const timeout = clampPositiveTimerTimeoutMs(timeoutMs);
  if (timeout === undefined) {
    return undefined;
  }
  return addTimerTimeoutGraceMs(
    timeout,
    resolveTimeoutMs("plugin.qa-lab.gateway-response-grace", 5_000, cfg),
  );
}
