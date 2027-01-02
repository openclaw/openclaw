import {
  readResponseTextPrefix,
  readResponseWithLimit,
} from "openclaw/plugin-sdk/response-limit-runtime";
import { redactSensitiveText } from "openclaw/plugin-sdk/security-runtime";
import { fetchWithSsrFGuard } from "../../../api.js";
const VOICE_CALL_PROVIDER_API_TIMEOUT_MS = 30_000;
const PROVIDER_JSON_RESPONSE_MAX_BYTES = 1 * 1024 * 1024;
const PROVIDER_ERROR_RESPONSE_MAX_BYTES = 8 * 1024;

const rejectedRequests = new WeakSet<Error>();

export function isRejectedCarrierRequest(error: unknown): boolean {
  return error instanceof Error && rejectedRequests.has(error);
}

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
  trackDispatch?: boolean;
  malformedJsonMessage?: string;
  createError?: (status: number, text: string) => Error;
}): Promise<T> {
  let dispatched = false;
  const { response, release } = await fetchWithSsrFGuard({
    ...(params.trackDispatch
      ? {
          onDispatch: () => {
            dispatched = true;
          },
        }
      : {}),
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
  }).catch((error: unknown) => {
    if (params.trackDispatch && !dispatched && error instanceof Error) {
      rejectedRequests.add(error);
    }
    throw error;
  });

  try {
    if (!response.ok) {
      if (params.allowNotFound && response.status === 404) {
        await response.body?.cancel().catch(() => undefined);
        return undefined as T;
      }
      const prefix = await readResponseTextPrefix(
        response,
        PROVIDER_ERROR_RESPONSE_MAX_BYTES,
      ).catch(() => ({ text: "response body unavailable", truncated: false }));
      const text = redactSensitiveText(prefix.text, { mode: "tools" });
      const errorText = prefix.truncated ? `${text.trimEnd()}... [truncated]` : text;
      const error = params.createError
        ? params.createError(response.status, errorText)
        : new Error(`${params.errorPrefix}: ${response.status} ${errorText}`);
      if (response.status >= 400 && response.status < 500 && response.status !== 408) {
        rejectedRequests.add(error);
      }
      throw error;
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
