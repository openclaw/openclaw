import type { TelegramNetworkConfig } from "openclaw/plugin-sdk/config-contracts";
import { buildTimeoutAbortSignal } from "openclaw/plugin-sdk/extension-shared";
import { makeProxyFetch } from "openclaw/plugin-sdk/fetch-runtime";
import { readResponseWithLimit } from "openclaw/plugin-sdk/response-limit-runtime";
import { resolveTelegramApiBase, resolveTelegramFetch, resolveTelegramTransport } from "./fetch.js";
import { resolveTelegramRequestTimeoutMs } from "./request-timeouts.js";
import { isTelegramChatNotFoundError } from "./send-error-predicates.js";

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
  const chat = await lookupTelegramChat(params);
  return chat.status === "found" ? chat.id : null;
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
  const chat = await fetchTelegramChat(params);
  return chat.status === "found" ? chat.id : null;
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
    if (!res.ok && res.status !== 400) {
      requestAbortController.abort(new Error(`Telegram getChat failed with HTTP ${res.status}`));
      void res.body?.cancel().catch(() => undefined);
      return { status: "unavailable" as const };
    }
    const data = JSON.parse(
      (await readResponseWithLimit(res, TELEGRAM_BOT_API_MAX_RESPONSE_BYTES)).toString("utf8"),
    ) as TelegramGetChatResponse | null;
    // Only an explicit Telegram refusal settles a saved notice. A proxy
    // error, malformed response or timeout must leave the retry available.
    if (data?.ok === false && isTelegramChatNotFoundError(data)) {
      return { status: "missing" as const };
    }
    const id = res.ok && data?.ok === true ? data.result?.id : undefined;
    if (typeof id === "number" || typeof id === "string") {
      return {
        status: "found" as const,
        id: String(id),
        type: data?.result?.type,
        is_direct_messages: data?.result?.is_direct_messages,
        is_forum: data?.result?.is_forum,
      };
    }
  } catch {
    // A failed transport or incomplete body gives no recipient evidence.
  } finally {
    timeout.cleanup();
  }
  return { status: "unavailable" as const };
}
