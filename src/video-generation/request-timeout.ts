import {
  asSafeIntegerInRange,
  clampPositiveTimerTimeoutMs,
  MAX_TIMER_TIMEOUT_MS,
} from "@openclaw/normalization-core/number-coercion";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import type { VideoGenerationRequest } from "./provider-types.js";

export const VIDEO_RUNTIME_DEFAULT = Symbol.for("openclaw.videoGeneration.runtimeDefault");

export function resolveVideoOperationTimeoutMs(
  key: string,
  defaultTimeoutMs: number,
  req: VideoGenerationRequest & { [VIDEO_RUNTIME_DEFAULT]?: boolean },
): number | undefined {
  const selected =
    clampPositiveTimerTimeoutMs(req.timeoutMs) ??
    asSafeIntegerInRange(req.cfg?.timeouts?.[key], { min: 1, max: MAX_TIMER_TIMEOUT_MS });
  if (selected !== undefined) {
    return selected;
  }
  return resolveTimeoutMs(key, req[VIDEO_RUNTIME_DEFAULT] ? defaultTimeoutMs : 0) || undefined;
}
