import { asDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { parseDurationMs } from "../cli/parse-duration.js";
import type { CronPacing } from "./types.js";

type CronPacingBounds = {
  minMs?: number;
  maxMs?: number;
};

function parsePositivePacingDuration(value: string, field: "min" | "max"): number {
  try {
    const durationMs = parseDurationMs(value);
    if (durationMs > 0) {
      return durationMs;
    }
  } catch {}
  throw new Error(`cron pacing ${field} must be a positive duration`);
}

export function parseCronPacingBounds(pacing: CronPacing): CronPacingBounds {
  if (pacing.min === undefined && pacing.max === undefined) {
    throw new Error("cron pacing requires at least one of min or max");
  }
  const minMs =
    pacing.min === undefined ? undefined : parsePositivePacingDuration(pacing.min, "min");
  const maxMs =
    pacing.max === undefined ? undefined : parsePositivePacingDuration(pacing.max, "max");
  if (minMs !== undefined && maxMs !== undefined && minMs > maxMs) {
    throw new Error("cron pacing min must not exceed max");
  }
  return { minMs, maxMs };
}

export function resolvePacedNextRunAtMs(params: {
  nowMs: number;
  delayMs: number;
  pacing: CronPacing;
}): number | undefined {
  const { minMs, maxMs } = parseCronPacingBounds(params.pacing);
  const proposedAtMs = params.nowMs + params.delayMs;
  return asDateTimestampMs(
    Math.min(
      params.nowMs + (maxMs ?? Number.POSITIVE_INFINITY),
      Math.max(params.nowMs + (minMs ?? 0), proposedAtMs),
    ),
  );
}
