import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { captureEffectAuthority } from "openclaw/plugin-sdk/fetch-runtime";
import { resolveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import {
  assertOkOrThrowProviderError,
  readProviderJsonResponse,
} from "openclaw/plugin-sdk/provider-http";
import { resolvePinnedHostnameWithPolicy, type SsrFPolicy } from "openclaw/plugin-sdk/ssrf-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { resolveTimeoutMs, resolveTimeoutSeconds } from "openclaw/plugin-sdk/time-runtime";
import type { z } from "zod";
import type { webhookMessageSchema, webhookUpdateSchema } from "./message-schema.js";
import { ZALO_DEFAULT_REQUEST_TIMEOUT_MS, ZALO_SEND_PHOTO_REQUEST_TIMEOUT_MS } from "./timeouts.js";

const ZALO_API_BASE = "https://bot-api.zaloplatforms.com";
const ZALO_API_URL_ENV = "ZALO_API_URL";
const ZALO_MEDIA_SSRF_POLICY: SsrFPolicy = {};

export type ZaloFetch = (input: string, init?: RequestInit) => Promise<Response>;

type ZaloApiResponse<T = unknown> = {
  ok: boolean;
  result?: T;
  error_code?: number;
  description?: string;
};

export type ZaloBotInfo = {
  id: string;
  account_name: string;
  account_type: string;
  can_join_groups: boolean;
};

export type ZaloMessage = z.infer<typeof webhookMessageSchema>;

export type ZaloUpdate = Omit<z.infer<typeof webhookUpdateSchema>, "message"> & {
  message?: ZaloMessage;
};

type ZaloWebhookInfo = {
  url?: string;
  updated_at?: number;
  has_custom_certificate?: boolean;
};

export class ZaloApiError extends Error {
  constructor(
    message: string,
    public readonly errorCode?: number,
    public readonly description?: string,
  ) {
    super(message);
    this.name = "ZaloApiError";
  }

  get isPollingTimeout(): boolean {
    return this.errorCode === 408;
  }
}

function resolveZaloApiUrl(): string {
  const value = process.env[ZALO_API_URL_ENV]?.trim() ?? ZALO_API_BASE;
  if (!value) {
    throw new Error(`${ZALO_API_URL_ENV} must not be empty.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${ZALO_API_URL_ENV} must be a valid URL.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${ZALO_API_URL_ENV} must use http:// or https://.`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error(`${ZALO_API_URL_ENV} must not include a query string or fragment.`);
  }
  return parsed.href.replace(/\/+$/u, "");
}

export async function callZaloApi<T = unknown>(
  method: string,
  token: string,
  body?: Record<string, unknown>,
  options?: {
    cfg?: OpenClawConfig;
    timeoutMs?: number;
    signal?: AbortSignal;
    fetch?: ZaloFetch;
    assertDirectAdapterHandoff?: () => void;
  },
): Promise<ZaloApiResponse<T>> {
  const url = `${resolveZaloApiUrl()}/bot${token}/${method}`;
  const controller = new AbortController();
  const requestTimeoutMs = resolveTimerTimeoutMs(
    options?.timeoutMs,
    resolveTimeoutMs("plugin.zalo.api-request", ZALO_DEFAULT_REQUEST_TIMEOUT_MS, options?.cfg),
  );
  const timeoutId = setTimeout(() => controller.abort(), requestTimeoutMs);
  const fetcher = options?.fetch ?? fetch;

  try {
    const request: RequestInit = {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: options?.signal
        ? AbortSignal.any([controller.signal, options.signal])
        : controller.signal,
    };
    const response = await captureEffectAuthority().initiate(() => {
      options?.assertDirectAdapterHandoff?.();
      return fetcher(url, request);
    });

    await assertOkOrThrowProviderError(response, `zalo.${method}`);
    const data = await readProviderJsonResponse<ZaloApiResponse<T>>(response, `zalo.${method}`);

    if (!data.ok) {
      throw new ZaloApiError(
        data.description ?? `Zalo API error: ${method}`,
        data.error_code,
        data.description,
      );
    }

    return data;
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function getMe(
  token: string,
  timeoutMs?: number,
  fetcher?: ZaloFetch,
): Promise<ZaloApiResponse<ZaloBotInfo>> {
  return callZaloApi<ZaloBotInfo>("getMe", token, undefined, { timeoutMs, fetch: fetcher });
}

export async function sendMessage(
  token: string,
  params: {
    chat_id: string;
    text: string;
  },
  fetcher?: ZaloFetch,
  assertDirectAdapterHandoff?: () => void,
  cfg?: OpenClawConfig,
): Promise<ZaloApiResponse<ZaloMessage>> {
  return callZaloApi<ZaloMessage>("sendMessage", token, params, {
    fetch: fetcher,
    cfg,
    assertDirectAdapterHandoff,
  });
}

export async function sendPhoto(
  token: string,
  params: {
    chat_id: string;
    photo: string;
    caption?: string;
  },
  fetcher?: ZaloFetch,
  assertDirectAdapterHandoff?: () => void,
  cfg?: OpenClawConfig,
): Promise<ZaloApiResponse<ZaloMessage>> {
  const photoUrl = params.photo.trim();
  let parsedPhotoUrl: URL;
  try {
    parsedPhotoUrl = new URL(photoUrl);
  } catch {
    throw new Error("Zalo photo URL must be an absolute HTTP or HTTPS URL");
  }

  if (parsedPhotoUrl.protocol !== "http:" && parsedPhotoUrl.protocol !== "https:") {
    throw new Error("Zalo photo URL must use HTTP or HTTPS");
  }

  await resolvePinnedHostnameWithPolicy(parsedPhotoUrl.hostname, {
    policy: ZALO_MEDIA_SSRF_POLICY,
  });

  return callZaloApi<ZaloMessage>(
    "sendPhoto",
    token,
    {
      ...params,
      photo: parsedPhotoUrl.href,
      caption: params.caption === undefined ? undefined : truncateUtf16Safe(params.caption, 2000),
    },
    {
      timeoutMs: resolveTimeoutMs(
        "plugin.zalo.send-photo",
        ZALO_SEND_PHOTO_REQUEST_TIMEOUT_MS,
        cfg,
      ),
      fetch: fetcher,
      assertDirectAdapterHandoff,
    },
  );
}

export async function sendChatAction(
  token: string,
  params: {
    chat_id: string;
    action: "typing" | "upload_photo";
  },
  fetcher?: ZaloFetch,
  timeoutMs?: number,
): Promise<ZaloApiResponse<boolean>> {
  return callZaloApi<boolean>("sendChatAction", token, params, {
    timeoutMs,
    fetch: fetcher,
  });
}

export async function getUpdates(
  token: string,
  params?: {
    signal?: AbortSignal;
    timeout?: number;
    cfg?: OpenClawConfig;
  },
  fetcher?: ZaloFetch,
): Promise<ZaloApiResponse<ZaloUpdate>> {
  const pollTimeoutSec =
    params?.timeout ?? resolveTimeoutSeconds("plugin.zalo.long-poll", 30, params?.cfg);
  const timeoutMs =
    pollTimeoutSec * 1000 + resolveTimeoutMs("plugin.zalo.long-poll-grace", 5_000, params?.cfg);
  const body = { timeout: String(pollTimeoutSec) };
  return callZaloApi<ZaloUpdate>("getUpdates", token, body, {
    timeoutMs,
    signal: params?.signal,
    fetch: fetcher,
  });
}

export async function setWebhook(
  token: string,
  params: {
    url: string;
    secret_token: string;
  },
  fetcher?: ZaloFetch,
  cfg?: OpenClawConfig,
): Promise<ZaloApiResponse<ZaloWebhookInfo>> {
  return callZaloApi<ZaloWebhookInfo>("setWebhook", token, params, { cfg, fetch: fetcher });
}

export async function deleteWebhook(
  token: string,
  fetcher?: ZaloFetch,
  timeoutMs?: number,
  cfg?: OpenClawConfig,
): Promise<ZaloApiResponse<ZaloWebhookInfo>> {
  return callZaloApi<ZaloWebhookInfo>("deleteWebhook", token, undefined, {
    cfg,
    timeoutMs,
    fetch: fetcher,
  });
}

export async function getWebhookInfo(
  token: string,
  fetcher?: ZaloFetch,
  cfg?: OpenClawConfig,
): Promise<ZaloApiResponse<ZaloWebhookInfo>> {
  return callZaloApi<ZaloWebhookInfo>("getWebhookInfo", token, undefined, { cfg, fetch: fetcher });
}
