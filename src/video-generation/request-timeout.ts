import { clampPositiveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import type { VideoGenerationRequest } from "./provider-types.js";

export const VIDEO_RUNTIME_DEFAULT = Symbol.for("openclaw.videoGeneration.runtimeDefault");

export function resolveVideoOperationTimeoutMs(
  key: string,
  defaultTimeoutMs: number,
  req: VideoGenerationRequest & { [VIDEO_RUNTIME_DEFAULT]?: boolean },
): number | undefined {
  return (
    clampPositiveTimerTimeoutMs(req.timeoutMs) ??
    (resolveTimeoutMs(key, req[VIDEO_RUNTIME_DEFAULT] ? defaultTimeoutMs : 0, req.cfg) || undefined)
  );
}
