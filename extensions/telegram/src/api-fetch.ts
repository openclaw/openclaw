import type { TelegramNetworkConfig } from "openclaw/plugin-sdk/config-contracts";
import { buildTimeoutAbortSignal } from "openclaw/plugin-sdk/extension-shared";
import { makeProxyFetch } from "openclaw/plugin-sdk/fetch-runtime";
import { readResponseWithLimit } from "openclaw/plugin-sdk/response-limit-runtime";
import { resolveTelegramApiBase, resolveTelegramFetch, resolveTelegramTransport } from "./fetch.js";
import { resolveTelegramRequestTimeoutMs } from "./request-timeouts.js";

const TELEGRAM_BOT_API_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

type TelegramChatLookup = {
  token: string;
  chatId: string;
  signal?: AbortSignal;
  apiRoot?: string;
  timeoutSeconds?: unknown;
};

type TelegramChatTransport = TelegramChatLookup & {
  proxyUrl?: string;
  network?: TelegramNetworkConfig;
};

type TelegramChatFetch = TelegramChatLookup & { fetchImpl?: typeof fetch };

type TelegramGetChatResponse = {
  ok?: boolean;
  result?: {
    id?: number | string;
    type?: string;
    is_direct_messages?: boolean;
    is_forum?: boolean;
  };
};

export function resolveTelegramChatLookupFetch(params?: {
  proxyUrl?: string;
  network?: TelegramNetworkConfig;
}): typeof fetch {
  const proxyUrl = params?.proxyUrl?.trim();
  const proxyFetch = proxyUrl ? makeProxyFetch(proxyUrl) : undefined;
  return resolveTelegramFetch(proxyFetch, { network: params?.network });
}

export async function lookupTelegramChatId(params: TelegramChatTransport): Promise<string | null> {
  return (await lookupTelegramChat(params))?.id ?? null;
}

export async function lookupTelegramChat(params: TelegramChatTransport) {
  const proxyUrl = params.proxyUrl?.trim();
  const proxyFetch = proxyUrl ? makeProxyFetch(proxyUrl) : undefined;
  const transport = resolveTelegramTransport(proxyFetch, { network: params.network });
  try {
    return await fetchTelegramChat({
      ...params,
      fetchImpl: transport.fetch,
    });
  } finally {
    await transport.close();
  }
}

export async function fetchTelegramChatId(params: TelegramChatFetch): Promise<string | null> {
  return (await fetchTelegramChat(params))?.id ?? null;
}

async function fetchTelegramChat(params: TelegramChatFetch) {
  const apiBase = resolveTelegramApiBase(params.apiRoot);
  const url = `${apiBase}/bot${params.token}/getChat?chat_id=${encodeURIComponent(params.chatId)}`;
  const fetchImpl = params.fetchImpl ?? fetch;
  const requestAbortController = new AbortController();
  const requestSignal = params.signal
    ? AbortSignal.any([params.signal, requestAbortController.signal])
    : requestAbortController.signal;
  const timeout = buildTimeoutAbortSignal({
    signal: requestSignal,
    timeoutMs: resolveTelegramRequestTimeoutMs("getchat", params.timeoutSeconds),
    operation: "telegram-getchat-lookup",
    url,
  });
  try {
    const res = await fetchImpl(url, timeout.signal ? { signal: timeout.signal } : undefined);
    if (!res.ok) {
      requestAbortController.abort(new Error(`Telegram getChat failed with HTTP ${res.status}`));
      void res.body?.cancel().catch(() => undefined);
      return null;
    }
    const data = JSON.parse(
      (await readResponseWithLimit(res, TELEGRAM_BOT_API_MAX_RESPONSE_BYTES)).toString("utf8"),
    ) as TelegramGetChatResponse | null;
    const id = data?.ok ? data?.result?.id : undefined;
    if (typeof id === "number" || typeof id === "string") {
      return {
        id: String(id),
        type: data?.result?.type,
        is_direct_messages: data?.result?.is_direct_messages,
        is_forum: data?.result?.is_forum,
      };
    }
    return null;
  } catch {
    return null;
  } finally {
    timeout.cleanup();
  }
}
