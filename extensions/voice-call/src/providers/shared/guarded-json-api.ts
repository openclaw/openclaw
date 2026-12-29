import {
  readResponseTextPrefix,
  readResponseWithLimit,
} from "openclaw/plugin-sdk/response-limit-runtime";
import { redactSensitiveText } from "openclaw/plugin-sdk/security-runtime";
import { fetchWithSsrFGuard } from "../../../api.js";
import { ProviderHttpError, VOICE_CALL_PROVIDER_API_TIMEOUT_MS } from "../base.js";
const PROVIDER_JSON_RESPONSE_MAX_BYTES = 1 * 1024 * 1024;
const PROVIDER_ERROR_RESPONSE_MAX_BYTES = 8 * 1024;

export async function guardedJsonApiRequest<T = unknown>(params: {
  url: string;
  method: "GET" | "POST" | "DELETE" | "PUT" | "PATCH";
  headers: Record<string, string>;
  body?: Record<string, unknown> | URLSearchParams;
  allowNotFound?: boolean;
  timeoutMs?: number;
  allowedHostnames: string[];
  auditContext: string;
  errorPrefix: string;
  malformedJsonMessage?: string;
  createError?: (status: number, text: string) => Error;
}): Promise<T> {
  const { response, release } = await fetchWithSsrFGuard({
    url: params.url,
    init: {
      method: params.method,
      headers: params.headers,
      body:
        params.body instanceof URLSearchParams
          ? params.body
          : params.body
            ? JSON.stringify(params.body)
            : undefined,
    },
    policy: { allowedHostnames: params.allowedHostnames },
    auditContext: params.auditContext,
    timeoutMs: params.timeoutMs ?? VOICE_CALL_PROVIDER_API_TIMEOUT_MS,
  });

  try {
    if (!response.ok) {
      if (params.allowNotFound && response.status === 404) {
        await response.body?.cancel().catch(() => undefined);
        return undefined as T;
      }
      let errorText: string;
      try {
        const prefix = await readResponseTextPrefix(response, PROVIDER_ERROR_RESPONSE_MAX_BYTES);
        const text = redactSensitiveText(prefix.text, { mode: "tools" });
        errorText = prefix.truncated ? `${text.trimEnd()}... [truncated]` : text;
      } catch {
        // Preserve the authoritative HTTP status if its diagnostic body fails to read.
        errorText = "(response body unavailable)";
      }
      throw params.createError
        ? params.createError(response.status, errorText)
        : new ProviderHttpError(
            response.status,
            `${params.errorPrefix}: ${response.status} ${errorText}`,
          );
    }

    const body = await readResponseWithLimit(response, PROVIDER_JSON_RESPONSE_MAX_BYTES, {
      onOverflow: ({ size, maxBytes }) =>
        new Error(`provider response body too large: ${size} bytes (limit: ${maxBytes} bytes)`),
    });
    if (body.byteLength === 0) {
      return undefined as T;
    }
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(body);
      // SAFETY: Each carrier caller supplies the response type for its provider's JSON endpoint.
      return JSON.parse(text) as T;
    } catch (cause) {
      throw new Error(
        params.malformedJsonMessage ?? `${params.errorPrefix}: malformed JSON response`,
        { cause },
      );
    }
  } finally {
    await release();
  }
}
