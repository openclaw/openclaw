import {
  clampTimerTimeoutMs,
  parseStrictPositiveInteger,
} from "openclaw/plugin-sdk/number-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import type { FeishuTimeoutConfig } from "./types.js";

const FEISHU_STARTUP_BOT_INFO_TIMEOUT_DEFAULT_MS = 30_000;
const FEISHU_STARTUP_BOT_INFO_TIMEOUT_ENV = "OPENCLAW_FEISHU_STARTUP_PROBE_TIMEOUT_MS";

export function resolveStartupProbeTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
  cfg?: FeishuTimeoutConfig,
): number {
  const fallback = resolveTimeoutMs(
    "plugin.feishu.startup-probe",
    FEISHU_STARTUP_BOT_INFO_TIMEOUT_DEFAULT_MS,
    cfg,
  );
  const raw = env[FEISHU_STARTUP_BOT_INFO_TIMEOUT_ENV];
  if (raw) {
    const parsed = parseStrictPositiveInteger(raw);
    const timeoutMs = parsed === undefined ? undefined : clampTimerTimeoutMs(parsed);
    if (timeoutMs !== undefined) {
      return timeoutMs;
    }
    console.warn(
      `[feishu] ${FEISHU_STARTUP_BOT_INFO_TIMEOUT_ENV}="${raw}" is invalid; using default ${fallback}ms`,
    );
  }
  return fallback;
}
