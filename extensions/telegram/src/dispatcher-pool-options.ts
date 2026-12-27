import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import type { Agent } from "undici/index.js";
import {
  resolveTelegramClientBackstopSeconds,
  type TelegramTimeoutConfig,
} from "./request-timeouts.js";

const TELEGRAM_DISPATCHER_KEEP_ALIVE_TIMEOUT_MS = 30_000;
const TELEGRAM_DISPATCHER_KEEP_ALIVE_MAX_TIMEOUT_MS = 600_000;
const TELEGRAM_DISPATCHER_CONNECTIONS_PER_ORIGIN = 10;
export const TELEGRAM_DISPATCHER_PIPELINING = 1;

export function telegramAgentPoolOptions(pipelining: 0 | 1, cfg?: TelegramTimeoutConfig) {
  const apiBudgetMs = resolveTimeoutMs("plugin.telegram.api-request", 0, cfg);
  const pollBudgetMs = resolveTimeoutMs("plugin.telegram.get-updates-request", 0, cfg);
  const outerMs = Math.max(apiBudgetMs, pollBudgetMs);
  const connectTimeout = resolveTimeoutMs(
    "plugin.telegram.transport-connect",
    outerMs > 10_000 ? outerMs : 0,
    cfg,
  );
  const bodyTimeout = resolveTimeoutMs(
    "plugin.telegram.transport-body-idle",
    outerMs > 300_000 ? outerMs : 0,
    cfg,
  );
  return {
    ...(connectTimeout ? { connectTimeout } : {}),
    ...(bodyTimeout ? { bodyTimeout } : {}),
    allowH2: false,
    keepAliveTimeout: resolveTimeoutMs(
      "plugin.telegram.socket-idle",
      TELEGRAM_DISPATCHER_KEEP_ALIVE_TIMEOUT_MS,
      cfg,
    ),
    keepAliveMaxTimeout: resolveTimeoutMs(
      "plugin.telegram.socket-idle-max",
      TELEGRAM_DISPATCHER_KEEP_ALIVE_MAX_TIMEOUT_MS,
      cfg,
    ),
    connections: TELEGRAM_DISPATCHER_CONNECTIONS_PER_ORIGIN,
    pipelining,
    headersTimeout: resolveTelegramClientBackstopSeconds(cfg) * 1000,
  } satisfies ConstructorParameters<typeof Agent>[0];
}
