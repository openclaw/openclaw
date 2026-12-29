import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  captureChannelReadAuthority,
  captureEffectAuthority,
  resolveFetch,
} from "openclaw/plugin-sdk/fetch-runtime";
import { redactToolPayloadText } from "openclaw/plugin-sdk/logging-core";
import { MAX_TIMER_TIMEOUT_MS, resolveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { readResponseTextLimited } from "openclaw/plugin-sdk/provider-http";
import { readResponseWithLimit } from "openclaw/plugin-sdk/response-limit-runtime";
import {
  parseRetryAfterHeaderSeconds,
  resolveRetryConfig,
  retryAsync,
  type RetryConfig,
} from "openclaw/plugin-sdk/retry-runtime";
import { sleepWithAbort } from "openclaw/plugin-sdk/runtime-env";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { getDiscordEndpointRuntime, type DiscordEndpointRuntime } from "./endpoint-runtime.js";
import { isDiscordHtmlResponseBody, summarizeDiscordResponseBody } from "./error-body.js";
import { parseDiscordRetryAfterBodySeconds } from "./retry-after.js";

const DISCORD_API_BASE = "https://discord.com/api/v10";
const DISCORD_API_RETRY_DEFAULTS = {
  attempts: 3,
  minDelayMs: 500,
  maxDelayMs: 5 * 60_000,
  jitter: 0.1,
};
const DISCORD_API_429_FALLBACK_RETRY_AFTER_SECONDS = 60;
const DISCORD_API_ERROR_BODY_LIMIT_BYTES = 8 * 1024;
const DISCORD_API_RESPONSE_BODY_LIMIT_BYTES = 4 * 1024 * 1024;
export const DISCORD_DIRECTORY_LOOKUP_TIMEOUT_MS = 10_000;

export function resolveDiscordDirectoryLookupTimeoutMs(cfg?: OpenClawConfig): number {
  return resolveTimeoutMs(
    "plugin.discord.directory-lookup",
    DISCORD_DIRECTORY_LOOKUP_TIMEOUT_MS,
    cfg,
  );
}

type DiscordApiErrorPayload = {
  message?: string;
  retry_after?: number;
  code?: number;
  global?: boolean;
};

function parseDiscordApiErrorPayload(text: string): DiscordApiErrorPayload | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    return null;
  }
  try {
    return JSON.parse(trimmed) as DiscordApiErrorPayload;
  } catch {
    return null;
  }
}

function formatDiscordApiErrorTextUntrusted(
  text: string,
  response: Response,
  payload: DiscordApiErrorPayload | null,
  retryAfter: number | undefined,
): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) {
    return undefined;
  }
  if (!payload) {
    const looksJson = trimmed.startsWith("{") && trimmed.endsWith("}");
    if (looksJson) {
      return "unknown error";
    }
    const summary = summarizeDiscordResponseBody(trimmed);
    if (isDiscordHtmlResponseBody(trimmed, response.headers.get("content-type"))) {
      if (!summary) {
        return response.status === 429 ? "rate limited by Discord upstream" : undefined;
      }
      return response.status === 429 ? `rate limited by Discord upstream: ${summary}` : summary;
    }
    return summary;
  }
  const message =
    typeof payload.message === "string" && payload.message.trim()
      ? payload.message.trim()
      : "unknown error";
  if (retryAfter === undefined) {
    return message;
  }
  const rounded = retryAfter < 10 ? retryAfter.toFixed(1) : Math.round(retryAfter).toString();
  return `${message} (retry after ${rounded}s)`;
}

export class DiscordApiError extends Error {
  status: number;
  retryAfter?: number;

  constructor(message: string, status: number, retryAfter?: number) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

type DiscordFetchOptions = {
  endpointRuntime?: DiscordEndpointRuntime | null;
  retry?: RetryConfig;
  label?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
};

type DiscordApiRequestOptions = DiscordFetchOptions & {
  body?: unknown;
  fetcher?: typeof fetch;
  headers?: Record<string, string>;
  method?: string;
};

function normalizeDiscordRequestBody(body: unknown, headers: Headers): BodyInit | null | undefined {
  if (
    body === undefined ||
    typeof body === "string" ||
    body instanceof Blob ||
    body instanceof FormData ||
    body instanceof URLSearchParams ||
    body instanceof ArrayBuffer
  ) {
    return body;
  }
  headers.set("Content-Type", headers.get("Content-Type") ?? "application/json");
  return JSON.stringify(body);
}

function createDiscordRequestSignal(options: DiscordApiRequestOptions): {
  signal?: AbortSignal;
  cleanup: () => void;
} {
  if (typeof options.timeoutMs !== "number" || options.signal?.aborted) {
    return { signal: options.signal, cleanup: () => undefined };
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), resolveTimerTimeoutMs(options.timeoutMs, 1));
  timeout.unref();
  return {
    signal: options.signal
      ? AbortSignal.any([options.signal, controller.signal])
      : controller.signal,
    cleanup: () => clearTimeout(timeout),
  };
}

export async function requestDiscord<T>(
  path: string,
  token: string,
  options?: DiscordApiRequestOptions,
): Promise<T> {
  const assertReadAuthority = captureChannelReadAuthority();
  const effect = captureEffectAuthority();
  const endpoint =
    options?.endpointRuntime === undefined ? getDiscordEndpointRuntime() : options.endpointRuntime;
  const fetchImpl = resolveFetch(
    endpoint
      ? (input, init) => endpoint.fetch(input, init, assertReadAuthority)
      : (options?.fetcher ?? fetch),
  );
  if (!fetchImpl) {
    throw new Error("fetch is not available");
  }

  const retryConfig = resolveRetryConfig(DISCORD_API_RETRY_DEFAULTS, options?.retry);
  return retryAsync(
    async () => {
      const headers = new Headers(options?.headers);
      headers.set("Authorization", `Bot ${token}`);
      const body = normalizeDiscordRequestBody(options?.body, headers);
      const requestSignal = createDiscordRequestSignal(options ?? {});
      try {
        assertReadAuthority?.();
        const request = () => {
          assertReadAuthority?.();
          return fetchImpl(`${endpoint?.descriptor.restApiBaseUrl ?? DISCORD_API_BASE}${path}`, {
            method: options?.method ?? (body === undefined ? "GET" : "POST"),
            headers,
            body,
            signal: requestSignal.signal,
          });
        };
        const res = endpoint ? await effect.run(request) : await effect.initiate(request);
        if (!res.ok) {
          const text = await readResponseTextLimited(res, DISCORD_API_ERROR_BODY_LIMIT_BYTES, {
            chunkTimeoutMs: options?.timeoutMs,
            signal: requestSignal.signal,
          }).catch(() => "");
          const errorPayload = parseDiscordApiErrorPayload(text);
          const bodyRetryAfter = parseDiscordRetryAfterBodySeconds(errorPayload?.retry_after);
          const untrustedDetail = formatDiscordApiErrorTextUntrusted(
            text,
            res,
            errorPayload,
            bodyRetryAfter,
          );
          const detail = untrustedDetail ? redactToolPayloadText(untrustedDetail) : untrustedDetail;
          const suffix = detail ? `: ${detail}` : "";
          const retryAfter =
            res.status === 429
              ? (bodyRetryAfter ??
                parseRetryAfterHeaderSeconds(res.headers.get("Retry-After")) ??
                DISCORD_API_429_FALLBACK_RETRY_AFTER_SECONDS)
              : undefined;
          throw new DiscordApiError(
            `Discord API ${path} failed (${res.status})${suffix}`,
            res.status,
            retryAfter,
          );
        }
        const responseBody = await readResponseWithLimit(
          res,
          DISCORD_API_RESPONSE_BODY_LIMIT_BYTES,
          {
            onOverflow: ({ size, maxBytes }) =>
              new Error(
                `Discord API ${path} response body too large: ${size} bytes (limit: ${maxBytes} bytes)`,
              ),
          },
        );
        try {
          const text = new TextDecoder("utf-8", { fatal: true }).decode(responseBody);
          if (!text.trim()) {
            return undefined as T;
          }
          return JSON.parse(text) as T;
        } catch {
          throw new DiscordApiError(`Discord API ${path} returned malformed JSON`, 0);
        }
      } finally {
        requestSignal.cleanup();
      }
    },
    {
      ...retryConfig,
      label: options?.label ?? path,
      shouldRetry: (err) => err instanceof DiscordApiError && err.status === 429,
      retryAfterMs: (err) =>
        err instanceof DiscordApiError && typeof err.retryAfter === "number"
          ? err.retryAfter * 1000
          : undefined,
      sleep: async (ms) => {
        for (let remaining = ms; remaining > 0; remaining -= MAX_TIMER_TIMEOUT_MS) {
          await sleepWithAbort(Math.min(remaining, MAX_TIMER_TIMEOUT_MS), options?.signal);
        }
      },
    },
  );
}

export async function fetchDiscord<T>(
  path: string,
  token: string,
  fetcher: typeof fetch = fetch,
  options?: DiscordFetchOptions,
): Promise<T> {
  return await requestDiscord<T>(path, token, { ...options, fetcher, method: "GET" });
}
