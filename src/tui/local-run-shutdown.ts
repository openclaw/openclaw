import {
  MAX_TIMER_TIMEOUT_MS,
  parseStrictNonNegativeInteger,
} from "@openclaw/normalization-core/number-coercion";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";

const LOCAL_RUN_SHUTDOWN_GRACE_MS = 120_000;

export function resolveLocalRunShutdownGraceMs(): number {
  const raw = process.env.OPENCLAW_TUI_LOCAL_RUN_SHUTDOWN_GRACE_MS?.trim();
  const parsed = parseStrictNonNegativeInteger(raw);
  if (parsed !== undefined) {
    return Math.min(parsed, MAX_TIMER_TIMEOUT_MS);
  }
  return resolveTimeoutMs("tui.local-run-shutdown-grace", LOCAL_RUN_SHUTDOWN_GRACE_MS);
}
