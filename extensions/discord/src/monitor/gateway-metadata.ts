import type { APIGatewayBotInfo } from "discord-api-types/v10";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { parseStrictPositiveInteger } from "openclaw/plugin-sdk/number-runtime";
import { captureHttpExchangeAsync } from "openclaw/plugin-sdk/proxy-capture";
import { readResponseWithLimit } from "openclaw/plugin-sdk/response-limit-runtime";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { Type } from "typebox";
import { Check, Errors } from "typebox/value";
import { isDiscordRateLimitResponseBody, summarizeDiscordResponseBody } from "../error-body.js";
import { withAbortTimeout } from "./timeouts.js";

const DISCORD_GATEWAY_BOT_URL = "https://discord.com/api/v10/gateway/bot";
const DISCORD_API_HOST = "discord.com";
const DEFAULT_DISCORD_GATEWAY_URL = "wss://gateway.discord.gg/";
const DEFAULT_DISCORD_GATEWAY_INFO_TIMEOUT_MS = 30_000;
const MAX_DISCORD_GATEWAY_INFO_TIMEOUT_MS = 120_000;
const DISCORD_GATEWAY_INFO_TIMEOUT_ENV = "OPENCLAW_DISCORD_GATEWAY_INFO_TIMEOUT_MS";
const DISCORD_GATEWAY_METADATA_MAX_BYTES = 4 * 1024 * 1024;
const DISCORD_GATEWAY_METADATA_FALLBACK_LOG_INTERVAL_MS = 60_000;

type DiscordGatewayMetadataResponse = Pick<Response, "ok" | "status" | "text">;
export type DiscordGatewayFetchInit = Record<string, unknown> & {
  headers?: Record<string, string>;
};
export type DiscordGatewayFetch = (
  input: string,
  init?: DiscordGatewayFetchInit,
) => Promise<DiscordGatewayMetadataResponse>;
type DiscordGatewayMetadataFetchOptions = {
  capture?: false | { flowId: string; meta: Record<string, unknown> };
  proxyUrl?: string;
};

type DiscordGatewayMetadataError = Error & { transient?: boolean };

const discordGatewayBotInfoSchema = Type.Object({
  url: Type.String({ minLength: 1 }),
  shards: Type.Integer({ minimum: 1 }),
  session_start_limit: Type.Object({
    total: Type.Integer({ minimum: 0 }),
    remaining: Type.Integer({ minimum: 0 }),
    reset_after: Type.Number({ minimum: 0 }),
    max_concurrency: Type.Integer({ minimum: 1 }),
  }),
});

const gatewayMetadataFallbackLogLastAt = new WeakMap<RuntimeEnv, number>();

export function resolveDiscordGatewayInfoTimeoutMs(params?: {
  env?: NodeJS.ProcessEnv;
  cfg?: OpenClawConfig;
}): number {
  const envTimeout = parseStrictPositiveInteger(params?.env?.[DISCORD_GATEWAY_INFO_TIMEOUT_ENV]);
  return envTimeout !== undefined
    ? Math.min(envTimeout, MAX_DISCORD_GATEWAY_INFO_TIMEOUT_MS)
    : resolveTimeoutMs(
        "plugin.discord.gateway-metadata",
        DEFAULT_DISCORD_GATEWAY_INFO_TIMEOUT_MS,
        params?.cfg,
      );
}

function isTransientDiscordGatewayResponse(status: number, body: string): boolean {
  if (status >= 500 || (status === 429 && isDiscordRateLimitResponseBody(body))) {
    return true;
  }
  const normalized = body.toLowerCase();
  return (
    normalized.includes("upstream connect error") ||
    normalized.includes("disconnect/reset before headers") ||
    normalized.includes("reset reason:")
  );
}

function createGatewayMetadataError(params: {
  detail: string;
  transient: boolean;
  status?: number;
  cause?: unknown;
}): Error {
  const error = new Error(
    params.transient
      ? "Failed to get gateway information from Discord: fetch failed"
      : `Failed to get gateway information from Discord: ${params.detail}`,
    {
      cause: params.cause ?? (params.transient ? new Error(params.detail) : undefined),
    },
  ) as DiscordGatewayMetadataError;
  Object.defineProperty(error, "transient", {
    value: params.transient,
    enumerable: false,
  });
  if (params.status !== undefined) {
    Object.defineProperty(error, "status", {
      value: params.status,
      enumerable: false,
    });
  }
  return error;
}

function summarizeGatewaySchemaErrors(value: unknown): string {
  const errors = Errors(discordGatewayBotInfoSchema, value);
  if (errors.length === 0) {
    return "unknown schema mismatch";
  }
  return errors
    .slice(0, 3)
    .map((error) => `${error.instancePath || "/"} ${error.message}`)
    .join("; ");
}

export async function fetchDiscordGatewayInfoWithTimeout(params: {
  token: string;
  gatewayBotUrl?: string;
  fetchImpl: DiscordGatewayFetch;
  timeoutMs?: number;
  cfg?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
}): Promise<APIGatewayBotInfo> {
  const timeoutMs = Math.max(1, params.timeoutMs ?? resolveDiscordGatewayInfoTimeoutMs(params));
  return await withAbortTimeout({
    timeoutMs,
    createTimeoutError: () =>
      createGatewayMetadataError({
        detail: `Discord API /gateway/bot timed out after ${timeoutMs}ms`,
        transient: true,
        cause: new Error("gateway metadata timeout"),
      }),
    run: async (signal) => {
      let response: DiscordGatewayMetadataResponse;
      let body: string;
      try {
        response = await params.fetchImpl(params.gatewayBotUrl ?? DISCORD_GATEWAY_BOT_URL, {
          signal,
          headers: {
            Authorization: `Bot ${params.token}`,
          },
        });
        body = await response.text();
      } catch (error) {
        throw createGatewayMetadataError({
          detail: formatErrorMessage(error),
          transient: true,
          cause: error,
        });
      }
      const summary = summarizeDiscordResponseBody(body, { emptyText: "<empty>" }) ?? "<empty>";
      const transient = isTransientDiscordGatewayResponse(response.status, body);
      if (!response.ok) {
        throw createGatewayMetadataError({
          detail: `Discord API /gateway/bot failed (${response.status}): ${summary}`,
          transient,
          status: transient ? undefined : response.status,
        });
      }
      try {
        const parsed = JSON.parse(body) as unknown;
        if (!Check(discordGatewayBotInfoSchema, parsed)) {
          throw new Error(summarizeGatewaySchemaErrors(parsed));
        }
        return parsed;
      } catch (error) {
        throw createGatewayMetadataError({
          detail: `Discord API /gateway/bot returned invalid metadata: ${formatErrorMessage(error)} (${summary})`,
          transient,
          cause: error,
        });
      }
    },
  });
}

export function resolveGatewayInfoWithFallback(params: { runtime?: RuntimeEnv; error: unknown }): {
  info: APIGatewayBotInfo;
  usedFallback: boolean;
} {
  if (!(params.error as DiscordGatewayMetadataError | undefined)?.transient) {
    throw params.error;
  }
  const message = formatErrorMessage(params.error);
  const now = Date.now();
  if (params.runtime) {
    const previous = gatewayMetadataFallbackLogLastAt.get(params.runtime);
    if (
      previous === undefined ||
      now - previous >= DISCORD_GATEWAY_METADATA_FALLBACK_LOG_INTERVAL_MS
    ) {
      params.runtime.log?.(
        `discord: gateway metadata lookup failed transiently; using default gateway url (${message})`,
      );
      gatewayMetadataFallbackLogLastAt.set(params.runtime, now);
    }
  }
  return {
    info: {
      url: DEFAULT_DISCORD_GATEWAY_URL,
      shards: 1,
      session_start_limit: {
        total: 1,
        remaining: 1,
        reset_after: 0,
        max_concurrency: 1,
      },
    },
    usedFallback: true,
  };
}

export async function fetchDiscordGatewayMetadataGuarded(
  input: string,
  init?: DiscordGatewayFetchInit,
  options?: DiscordGatewayMetadataFetchOptions,
): Promise<Response> {
  const requestInit = init as RequestInit | undefined;
  const signal = requestInit?.signal ?? undefined;
  const guarded = await fetchWithSsrFGuard({
    url: input,
    init: requestInit,
    ...(signal ? { signal } : {}),
    policy: { allowedHostnames: [DISCORD_API_HOST] },
    capture: false,
    auditContext: "discord.gateway.metadata",
    ...(options?.proxyUrl
      ? {
          mode: "trusted_explicit_proxy" as const,
          dispatcherPolicy: {
            mode: "explicit-proxy" as const,
            proxyUrl: options.proxyUrl,
            allowPrivateProxy: true,
          },
        }
      : {}),
  });
  let response: Response;
  try {
    const source = guarded.response;
    const body = new Uint8Array(
      await readResponseWithLimit(source, DISCORD_GATEWAY_METADATA_MAX_BYTES, {
        onOverflow: ({ size, maxBytes }) =>
          new Error(
            `Discord gateway metadata response body too large: ${size} bytes (limit: ${maxBytes} bytes)`,
          ),
      }),
    );
    response = new Response(body, {
      status: source.status,
      statusText: source.statusText,
      headers: source.headers,
    });
  } finally {
    await guarded.release();
  }
  if (options?.capture) {
    void captureHttpExchangeAsync({
      url: input,
      method: (init?.method as string | undefined) ?? "GET",
      requestHeaders: init?.headers as Headers | Record<string, string> | undefined,
      requestBody: (init as RequestInit & { body?: BodyInit | null })?.body ?? null,
      response,
      flowId: options.capture.flowId,
      meta: options.capture.meta,
    }).catch(() => {});
  }
  return response;
}
