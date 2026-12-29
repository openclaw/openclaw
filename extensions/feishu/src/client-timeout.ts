import {
  asPositiveFiniteNumber,
  parseStrictPositiveInteger,
} from "openclaw/plugin-sdk/number-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import type { FeishuConfig, FeishuTimeoutConfig } from "./types.js";

export const FEISHU_HTTP_TIMEOUT_MS = 30_000;
const FEISHU_HTTP_TIMEOUT_MAX_MS = 300_000;
const FEISHU_HTTP_TIMEOUT_ENV_VAR = "OPENCLAW_FEISHU_HTTP_TIMEOUT_MS";

type FeishuClientTimeoutConfig = {
  timeoutConfig?: FeishuTimeoutConfig;
  httpTimeoutMs?: number;
  config?: Pick<FeishuConfig, "httpTimeoutMs">;
};

export function resolveConfiguredHttpTimeoutMs(
  creds: FeishuClientTimeoutConfig,
  fallbackTimeoutMs?: number,
): number {
  const timeout =
    asPositiveFiniteNumber(creds.httpTimeoutMs) ??
    parseStrictPositiveInteger(process.env[FEISHU_HTTP_TIMEOUT_ENV_VAR]) ??
    asPositiveFiniteNumber(creds.config?.httpTimeoutMs);
  if (timeout === undefined) {
    return (
      fallbackTimeoutMs ??
      resolveTimeoutMs("plugin.feishu.http", FEISHU_HTTP_TIMEOUT_MS, creds.timeoutConfig)
    );
  }
  return Math.min(Math.max(Math.floor(timeout), 1), FEISHU_HTTP_TIMEOUT_MAX_MS);
}
