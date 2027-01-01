import { resolveExpiresAtMsFromEpochSeconds } from "openclaw/plugin-sdk/number-runtime";
import { omitNullRequestHeaders } from "openclaw/plugin-sdk/provider-request-headers";
import type { SsrFPolicy } from "openclaw/plugin-sdk/ssrf-runtime";
import {
  asOptionalRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import type { OpenAIRealtimeHost } from "./realtime-host.js";

const OPENAI_REALTIME_API_BASE_URL = "https://api.openai.com/v1";
const OPENAI_REALTIME_SSRF_POLICY = {
  allowRfc2544BenchmarkRange: true,
  allowIpv6UniqueLocalRange: true,
  hostnameAllowlist: [new URL(OPENAI_REALTIME_API_BASE_URL).hostname],
} satisfies SsrFPolicy;
const OPENAI_REALTIME_CLIENT_SECRET_REQUEST_TIMEOUT_MS = 30_000;
const OPENAI_REALTIME_ERROR_IDENTIFIERS = new Set([
  "api_key_spend_limit_exceeded",
  "authentication_error",
  "context_length_exceeded",
  "conversation_already_has_active_response",
  "credit_balance_exhausted",
  "insufficient_quota",
  "invalid_api_key",
  "invalid_prompt",
  "invalid_request_error",
  "invalid_token",
  "invalid_value",
  "model_not_found",
  "organization_spend_limit_exceeded",
  "organization_usage_limit_exceeded",
  "project_spend_limit_exceeded",
  "rate_limit_error",
  "rate_limit_exceeded",
  "server_error",
  "server_is_overloaded",
  "service_unavailable_error",
  "slow_down",
  "token_expired",
  "unsupported_parameter",
  "usage_check_failed",
]);

export function readRealtimeErrorDetail(error: unknown): string {
  if (typeof error === "string" && error) {
    return error;
  }
  const message = asOptionalRecord(error)?.message;
  if (typeof message === "string" && message) {
    return message;
  }
  return "Unknown error";
}

function projectRealtimeErrorIdentifier(value: unknown): string | undefined {
  const identifier = normalizeOptionalString(value);
  return identifier &&
    !OPENAI_REALTIME_ERROR_IDENTIFIERS.has(identifier) &&
    !/^http_\d{3}$/.test(identifier)
    ? "unrecognized"
    : identifier;
}

export function readRealtimeUpgradeRejection(error: unknown): string | undefined {
  const status =
    error instanceof Error && /^Unexpected server response: (\d{3})$/.exec(error.message)?.[1];
  return status ? `http_${status}` : undefined;
}

export function createRealtimeProviderError(
  error: unknown,
  message = readRealtimeErrorDetail(error),
): Error {
  const record = asOptionalRecord(error);
  const type = projectRealtimeErrorIdentifier(record?.type);
  const code = projectRealtimeErrorIdentifier(record?.code) ?? readRealtimeUpgradeRejection(error);
  return Object.assign(new Error(message), {
    providerFailure: { ...(type ? { type } : {}), ...(code ? { code } : {}) },
  });
}

export function projectRealtimeUpgradeError(error: Error): Error {
  return readRealtimeUpgradeRejection(error) ? createRealtimeProviderError(error) : error;
}

export function resolveOpenAIProviderConfigRecord(
  config: Record<string, unknown>,
): Record<string, unknown> {
  const providers = asOptionalRecord(config.providers);
  return asOptionalRecord(providers?.openai) ?? asOptionalRecord(config.openai) ?? config;
}

type OpenAIRealtimeClientSecretRequest = {
  authToken: string;
  auditContext: string;
  session: Record<string, unknown>;
  authRejectedMessage?: string;
};

export function resolveOpenAIRealtimeRequestHeaders(
  { resolveProviderRequestHeaders }: Pick<OpenAIRealtimeHost, "resolveProviderRequestHeaders">,
  baseUrl: string,
  defaultHeaders: Record<string, string> = {},
  transport: "http" | "websocket" = "http",
): Record<string, string> {
  return (
    omitNullRequestHeaders(
      resolveProviderRequestHeaders({
        provider: "openai",
        baseUrl,
        capability: "audio",
        transport,
        defaultHeaders,
      }),
    ) ?? defaultHeaders
  );
}

export async function createOpenAIRealtimeClientSecret(
  params: OpenAIRealtimeClientSecretRequest,
  runtime: OpenAIRealtimeHost,
  label = "OpenAI Realtime",
) {
  const { createProviderHttpError, readProviderJsonResponse, fetchWithSsrFGuard } = runtime;
  const url = `${OPENAI_REALTIME_API_BASE_URL}/realtime/client_secrets`;
  const { response, release } = await fetchWithSsrFGuard({
    url,
    init: {
      method: "POST",
      headers: resolveOpenAIRealtimeRequestHeaders(runtime, url, {
        Authorization: `Bearer ${params.authToken}`,
        "Content-Type": "application/json",
      }),
      body: JSON.stringify({ session: params.session }),
    },
    policy: OPENAI_REALTIME_SSRF_POLICY,
    timeoutMs: OPENAI_REALTIME_CLIENT_SECRET_REQUEST_TIMEOUT_MS,
    auditContext: params.auditContext,
  });
  let payload: unknown;
  try {
    if (!response.ok) {
      const error = await createProviderHttpError(response, `${label} client secret failed`);
      if (response.status === 401 && params.authRejectedMessage) {
        error.message = params.authRejectedMessage;
      }
      throw error;
    }
    payload = await readProviderJsonResponse<unknown>(response, "openai.realtime-session");
  } finally {
    await release();
  }
  const record = asOptionalRecord(payload);
  const nestedSecret = record?.client_secret;
  const clientSecret =
    normalizeOptionalString(record?.value) ??
    normalizeOptionalString(asOptionalRecord(nestedSecret)?.value);
  if (!clientSecret) {
    throw new Error(`${label} client secret response did not include a value`);
  }
  const expiresAtMs = resolveExpiresAtMsFromEpochSeconds(record?.expires_at);
  return {
    value: clientSecret,
    ...(expiresAtMs === undefined ? {} : { expiresAt: expiresAtMs }),
  };
}
