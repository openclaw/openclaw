import type { IncomingMessage, ServerResponse } from "node:http";
import {
  asPositiveFiniteNumber,
  resolveIntegerOption,
} from "@openclaw/normalization-core/number-coercion";
import { normalizeOptionalLowercaseString } from "../../packages/normalization-core/src/string-coerce.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { formatErrorMessage } from "../infra/errors.js";
import {
  isRequestBodyLimitError,
  readJsonBodyWithLimit,
  readRequestBodyWithLimit,
  requestBodyErrorToText,
} from "../infra/http-body.js";
import {
  isHttpConnectionClosing,
  sendHttpRequestRejection,
  waitForHttpRequestRejection,
} from "../infra/http-request-lifecycle.js";
import { pruneMapToMaxSize } from "../infra/map-size.js";
import { runWithGatewayDetachedWorkContinuation } from "../process/gateway-work-admission.js";
import type { FixedWindowRateLimiter } from "./webhook-memory-guards.js";

export { resolveAcceptedBrowserOrigin } from "../gateway/origin-check.js";
export {
  runHttpConnectionRequest,
  sendHttpRequestRejection,
} from "../infra/http-request-lifecycle.js";

export type WebhookBodyReadProfile = "pre-auth" | "post-auth";

export {
  installRequestBodyLimitGuard,
  isRequestBodyLimitError,
  readJsonBodyWithLimit,
  readRequestBodyWithLimit,
  requestBodyErrorToText,
} from "../infra/http-body.js";

const MAX_PRE_AUTH_BODY_TIMEOUT_MS = 5_000;
const DEFAULT_POST_AUTH_BODY_TIMEOUT_MS = 30_000;

export const WEBHOOK_BODY_READ_DEFAULTS = Object.freeze({
  preAuth: {
    maxBytes: 64 * 1024,
    timeoutMs: MAX_PRE_AUTH_BODY_TIMEOUT_MS,
  },
  postAuth: {
    maxBytes: 1024 * 1024,
    timeoutMs: DEFAULT_POST_AUTH_BODY_TIMEOUT_MS,
  },
  postAuthResponseFirst: {
    maxBytes: 1024 * 1024,
    timeoutMs: DEFAULT_POST_AUTH_BODY_TIMEOUT_MS,
    destroyOnLimit: false,
  },
});

export function resolveWebhookBodyReadTimeoutMs(
  profile: WebhookBodyReadProfile | "response-first",
): number {
  if (profile === "pre-auth") {
    return Math.min(
      MAX_PRE_AUTH_BODY_TIMEOUT_MS,
      resolveTimeoutMs("webhook.body.pre-auth", MAX_PRE_AUTH_BODY_TIMEOUT_MS),
    );
  }
  return profile === "response-first"
    ? resolveTimeoutMs("webhook.body.response-first", DEFAULT_POST_AUTH_BODY_TIMEOUT_MS)
    : resolveTimeoutMs("webhook.body.post-auth", DEFAULT_POST_AUTH_BODY_TIMEOUT_MS);
}

export const WEBHOOK_IN_FLIGHT_DEFAULTS = Object.freeze({
  maxInFlightPerKey: 8,
  maxTrackedKeys: 4_096,
});

export type WebhookInFlightLimiter = {
  tryAcquire: (key: string) => boolean;
  release: (key: string) => void;
  size: () => number;
  clear: () => void;
};

function resolveWebhookBodyReadLimits(params: {
  maxBytes?: number;
  timeoutMs?: number;
  profile?: WebhookBodyReadProfile;
}): { maxBytes: number; timeoutMs: number } {
  const defaults =
    params.profile === "pre-auth"
      ? WEBHOOK_BODY_READ_DEFAULTS.preAuth
      : WEBHOOK_BODY_READ_DEFAULTS.postAuth;
  const maxBytes = asPositiveFiniteNumber(params.maxBytes);
  const timeoutMs = asPositiveFiniteNumber(params.timeoutMs);
  return {
    maxBytes: maxBytes === undefined ? defaults.maxBytes : Math.floor(maxBytes),
    timeoutMs:
      timeoutMs === undefined
        ? resolveWebhookBodyReadTimeoutMs(params.profile ?? "post-auth")
        : Math.floor(timeoutMs),
  };
}

async function respondWebhookBodyReadError(params: {
  req: IncomingMessage;
  res: ServerResponse;
  code: string;
  invalidMessage?: string;
  invalidStatusCode?: number;
}): Promise<{ ok: false }> {
  const { req, res, code, invalidMessage, invalidStatusCode } = params;
  if (code === "PAYLOAD_TOO_LARGE" || code === "REQUEST_BODY_TIMEOUT") {
    await sendHttpRequestRejection(
      req,
      res,
      code === "PAYLOAD_TOO_LARGE" ? 413 : 408,
      requestBodyErrorToText(code),
    );
    return { ok: false };
  }
  const rejection = waitForHttpRequestRejection(req);
  if (rejection) {
    await rejection;
    return { ok: false };
  }
  if (code === "CONNECTION_CLOSED") {
    res.statusCode = 400;
    res.end(requestBodyErrorToText("CONNECTION_CLOSED"));
    return { ok: false };
  }
  res.statusCode = invalidStatusCode ?? 400;
  res.end(invalidMessage ?? "Bad Request");
  return { ok: false };
}

export function createWebhookInFlightLimiter(options?: {
  maxInFlightPerKey?: number;
  maxTrackedKeys?: number;
}): WebhookInFlightLimiter {
  const maxInFlightPerKey = resolveIntegerOption(
    options?.maxInFlightPerKey,
    WEBHOOK_IN_FLIGHT_DEFAULTS.maxInFlightPerKey,
    { min: 1 },
  );
  const maxTrackedKeys = resolveIntegerOption(
    options?.maxTrackedKeys,
    WEBHOOK_IN_FLIGHT_DEFAULTS.maxTrackedKeys,
    { min: 1 },
  );
  const active = new Map<string, number>();

  return {
    tryAcquire: (key: string) => {
      if (!key) {
        return true;
      }
      const current = active.get(key) ?? 0;
      if (current >= maxInFlightPerKey) {
        return false;
      }
      active.set(key, current + 1);
      pruneMapToMaxSize(active, maxTrackedKeys);
      return true;
    },
    release: (key: string) => {
      if (!key) {
        return;
      }
      const current = active.get(key);
      if (current === undefined) {
        return;
      }
      if (current <= 1) {
        active.delete(key);
        return;
      }
      active.set(key, current - 1);
    },
    size: () => active.size,
    clear: () => active.clear(),
  };
}

export function isJsonContentType(value: string | string[] | undefined): boolean {
  const first = Array.isArray(value) ? value[0] : value;
  if (!first) {
    return false;
  }
  const mediaType = normalizeOptionalLowercaseString(first.split(";", 1)[0]);
  return mediaType === "application/json" || Boolean(mediaType?.endsWith("+json"));
}

export function applyBasicWebhookRequestGuards(params: {
  req: IncomingMessage;
  res: ServerResponse;
  allowMethods?: readonly string[];
  rateLimiter?: FixedWindowRateLimiter;
  rateLimitKey?: string;
  nowMs?: number;
  requireJsonContentType?: boolean;
}): boolean {
  if (isHttpConnectionClosing(params.req.socket)) {
    return false;
  }
  const allowMethods = params.allowMethods?.length ? params.allowMethods : null;
  if (allowMethods && !allowMethods.includes(params.req.method ?? "")) {
    params.res.statusCode = 405;
    params.res.setHeader("Allow", allowMethods.join(", "));
    params.res.end("Method Not Allowed");
    return false;
  }

  if (
    params.rateLimiter &&
    params.rateLimitKey &&
    params.rateLimiter.isRateLimited(params.rateLimitKey, params.nowMs ?? Date.now())
  ) {
    params.res.statusCode = 429;
    params.res.end("Too Many Requests");
    return false;
  }

  if (
    params.requireJsonContentType &&
    params.req.method === "POST" &&
    !isJsonContentType(params.req.headers["content-type"])
  ) {
    params.res.statusCode = 415;
    params.res.end("Unsupported Media Type");
    return false;
  }

  return true;
}

export function beginWebhookRequestPipelineOrReject(
  params: Parameters<typeof applyBasicWebhookRequestGuards>[0] & {
    inFlightLimiter?: WebhookInFlightLimiter;
    inFlightKey?: string;
    inFlightLimitStatusCode?: number;
    inFlightLimitMessage?: string;
  },
): { ok: true; release: () => void } | { ok: false } {
  if (!applyBasicWebhookRequestGuards(params)) {
    return { ok: false };
  }

  const inFlightKey = params.inFlightKey ?? "";
  const inFlightLimiter = params.inFlightLimiter;
  if (inFlightLimiter && inFlightKey && !inFlightLimiter.tryAcquire(inFlightKey)) {
    params.res.statusCode = params.inFlightLimitStatusCode ?? 429;
    params.res.end(params.inFlightLimitMessage ?? "Too Many Requests");
    return { ok: false };
  }

  let released = false;
  return {
    ok: true,
    release: () => {
      if (released) {
        return;
      }
      released = true;
      if (inFlightLimiter && inFlightKey) {
        const closed = waitForHttpRequestRejection(params.req);
        if (closed) {
          void closed.then(() => inFlightLimiter.release(inFlightKey));
        } else {
          inFlightLimiter.release(inFlightKey);
        }
      }
    },
  };
}

export function runDetachedWebhookWork<T>(run: () => Promise<T>): Promise<T> {
  return runWithGatewayDetachedWorkContinuation(async () => {
    await Promise.resolve();
    return await run();
  }, "webhook:detached");
}

export async function readWebhookBodyOrReject(params: {
  req: IncomingMessage;
  res: ServerResponse;
  maxBytes?: number;
  timeoutMs?: number;
  profile?: WebhookBodyReadProfile;
  invalidBodyMessage?: string;
}): Promise<{ ok: true; value: string } | { ok: false }> {
  const limits = resolveWebhookBodyReadLimits(params);

  try {
    const raw = await readRequestBodyWithLimit(params.req, {
      ...limits,
      destroyOnLimit: false,
    });
    return { ok: true, value: raw };
  } catch (error) {
    const limited = isRequestBodyLimitError(error);
    return respondWebhookBodyReadError({
      req: params.req,
      res: params.res,
      code: limited ? error.code : "INVALID_BODY",
      invalidMessage:
        params.invalidBodyMessage ?? (limited ? undefined : formatErrorMessage(error)),
    });
  }
}

export async function readJsonWebhookBodyOrReject(params: {
  req: IncomingMessage;
  res: ServerResponse;
  maxBytes?: number;
  timeoutMs?: number;
  profile?: WebhookBodyReadProfile;
  emptyObjectOnEmpty?: boolean;
  invalidJsonMessage?: string;
  invalidJsonStatusCode?: number;
}): Promise<{ ok: true; value: unknown } | { ok: false }> {
  const limits = resolveWebhookBodyReadLimits(params);
  const body = await readJsonBodyWithLimit(params.req, {
    maxBytes: limits.maxBytes,
    timeoutMs: limits.timeoutMs,
    emptyObjectOnEmpty: params.emptyObjectOnEmpty,
    destroyOnLimit: false,
  });
  if (body.ok) {
    return { ok: true, value: body.value };
  }
  return respondWebhookBodyReadError({
    req: params.req,
    res: params.res,
    code: body.code,
    invalidMessage: params.invalidJsonMessage,
    invalidStatusCode: params.invalidJsonStatusCode,
  });
}
