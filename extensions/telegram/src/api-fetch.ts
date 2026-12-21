import type { TelegramNetworkConfig } from "openclaw/plugin-sdk/config-contracts";
import { buildTimeoutAbortSignal } from "openclaw/plugin-sdk/extension-shared";
import { makeProxyFetch } from "openclaw/plugin-sdk/fetch-runtime";
import { readResponseWithLimit } from "openclaw/plugin-sdk/response-limit-runtime";
import { sleepWithAbort } from "openclaw/plugin-sdk/runtime-env";
import { resolveTelegramApiBase, resolveTelegramFetch, resolveTelegramTransport } from "./fetch.js";
import { isRecoverableTelegramNetworkError, readTelegramRetryAfterMs } from "./network-errors.js";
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

type TelegramChatFetch = TelegramChatLookup & {
  fetchImpl?: typeof fetch;
  noticeTimeoutMs?: number;
};

type TelegramGetChatResponse = {
  ok?: boolean;
  error_code?: number;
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

// Reserve half the ten-second update budget for enqueue and delivery.
const NOTICE_LOOKUP_BUDGET_MS = 5_000;
const unavailable = { status: "unavailable" } as const;
const transient = { status: "transient" } as const;

export async function lookupTelegramChat(
  params: TelegramChatTransport & { noticePhase?: "capture" | "verify" },
) {
  const proxyUrl = params.proxyUrl?.trim();
  const proxyFetch = proxyUrl ? makeProxyFetch(proxyUrl) : undefined;
  const transport = resolveTelegramTransport(proxyFetch, { network: params.network });
  try {
    const request = { ...params, fetchImpl: transport.fetch };
    if (!params.noticePhase) {
      const result = await fetchTelegramChat(request);
      return result.status === "transient" || result.status === "flooded" ? unavailable : result;
    }
    const deadline = Date.now() + NOTICE_LOOKUP_BUDGET_MS;
    const budget = AbortSignal.timeout(NOTICE_LOOKUP_BUDGET_MS);
    const { getOrCreateAccountThrottler } = await import("./account-throttler.js");
    const { floodGate, retirementSignal } = getOrCreateAccountThrottler(params.token);
    const signals = [budget, retirementSignal];
    const signal = AbortSignal.any(params.signal ? [...signals, params.signal] : signals);
    // Verification already has startup retries. Only the initiating request
    // can safely retry capture before a username could move to another chat.
    let retry = params.noticePhase === "capture";
    while (!signal.aborted) {
      const remainingMs = deadline - Date.now();
      const waitMs = floodGate.remainingMs();
      if (waitMs >= remainingMs) {
        break;
      }
      if (waitMs > 0) {
        await sleepWithAbort(waitMs, signal);
        continue;
      }
      const result = await fetchTelegramChat({
        ...request,
        signal,
        noticeTimeoutMs: retry ? Math.ceil(remainingMs / 2) : remainingMs,
      });
      if (result.status === "flooded") {
        floodGate.close(result.retryAfterSeconds);
      } else if (result.status === "transient") {
        if (retry && !signal.aborted) {
          await sleepWithAbort(250, signal);
        }
      } else {
        return result;
      }
      if (!retry) {
        break;
      }
      retry = false;
    }
    return unavailable;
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
    timeoutMs:
      params.noticeTimeoutMs ?? resolveTelegramRequestTimeoutMs("getchat", params.timeoutSeconds),
    operation: "telegram-getchat-lookup",
    url,
  });
  let flooded = false;
  try {
    const res = await fetchImpl(url, timeout.signal ? { signal: timeout.signal } : undefined);
    flooded = params.noticeTimeoutMs !== undefined && res.status === 429;
    if (!res.ok && res.status !== 400 && !flooded) {
      requestAbortController.abort(new Error(`Telegram getChat failed with HTTP ${res.status}`));
      void res.body?.cancel().catch(() => undefined);
      return res.status >= 500 || res.status === 408 ? transient : unavailable;
    }
    const data = JSON.parse(
      (await readResponseWithLimit(res, TELEGRAM_BOT_API_MAX_RESPONSE_BYTES)).toString("utf8"),
    ) as TelegramGetChatResponse | null;
    if (
      flooded ||
      (params.noticeTimeoutMs !== undefined && data?.ok === false && data.error_code === 429)
    ) {
      const ms = readTelegramRetryAfterMs(data);
      return {
        status: "flooded" as const,
        retryAfterSeconds: ms === undefined ? undefined : ms / 1000,
      };
    }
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
  } catch (error) {
    if (flooded) {
      return { status: "flooded" as const, retryAfterSeconds: undefined };
    }
    if (timeout.signal?.aborted || isRecoverableTelegramNetworkError(error)) {
      return transient;
    }
  } finally {
    timeout.cleanup();
  }
  return unavailable;
}
