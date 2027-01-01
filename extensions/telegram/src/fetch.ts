import type { TelegramNetworkConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  captureHttpExchangeAsync,
  resolveEffectiveDebugProxyUrl,
} from "openclaw/plugin-sdk/proxy-capture";
import { createTelegramTransport, type TelegramTransport } from "./fetch-transport.js";
import type { TelegramTimeoutConfig } from "./request-timeouts.js";

export {
  isTelegramDownloadConnectionReset,
  resolveTelegramApiBase,
  shouldRetryTelegramTransportFallback,
} from "./fetch-transport.js";
export type { TelegramTransport } from "./fetch-transport.js";

export function resolveTelegramTransport(
  proxyFetch?: typeof fetch,
  options?: { network?: TelegramNetworkConfig; cfg?: TelegramTimeoutConfig },
): TelegramTransport {
  return createTelegramTransport(proxyFetch, {
    ...options,
    debugProxyCapture: { captureHttpExchangeAsync, resolveEffectiveDebugProxyUrl },
  });
}

export function resolveTelegramFetch(
  proxyFetch?: typeof fetch,
  options?: { network?: TelegramNetworkConfig; cfg?: TelegramTimeoutConfig },
): typeof fetch {
  return resolveTelegramTransport(proxyFetch, options).fetch;
}
