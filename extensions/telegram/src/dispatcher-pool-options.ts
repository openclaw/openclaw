import type { Agent } from "undici/index.js";
import { TELEGRAM_CLIENT_TIMEOUT_BACKSTOP_SECONDS } from "./request-timeouts.js";

const TELEGRAM_DISPATCHER_KEEP_ALIVE_TIMEOUT_MS = 30_000;
const TELEGRAM_DISPATCHER_KEEP_ALIVE_MAX_TIMEOUT_MS = 600_000;
const TELEGRAM_DISPATCHER_CONNECTIONS_PER_ORIGIN = 10;
export const TELEGRAM_DISPATCHER_PIPELINING = 1;

export function telegramAgentPoolOptions(pipelining: 0 | 1) {
  return {
    allowH2: false,
    keepAliveTimeout: TELEGRAM_DISPATCHER_KEEP_ALIVE_TIMEOUT_MS,
    keepAliveMaxTimeout: TELEGRAM_DISPATCHER_KEEP_ALIVE_MAX_TIMEOUT_MS,
    connections: TELEGRAM_DISPATCHER_CONNECTIONS_PER_ORIGIN,
    pipelining,
    headersTimeout: TELEGRAM_CLIENT_TIMEOUT_BACKSTOP_SECONDS * 1000,
  } satisfies ConstructorParameters<typeof Agent>[0];
}
