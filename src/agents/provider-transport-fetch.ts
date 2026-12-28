import type { ModelFetchOptions } from "@openclaw/ai";
import {
  emitModelTransportDebug,
  emitModelTransportError,
  formatModelTransportDebugUrl,
} from "@openclaw/ai/diagnostics";
import {
  parseRetryAfterHeadersSeconds as parseRetryAfterSeconds,
  parseRetryAfterTextSeconds,
} from "@openclaw/ai/internal/retry-after";
import {
  asFiniteNumberInRange,
  clampPositiveTimerTimeoutMs,
  parseStrictFiniteNumber,
} from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { parseDurationMs } from "../cli/parse-duration.js";
import {
  isManagedProxyActive,
  withTrustedEnvProxyGuardedFetchMode,
} from "../infra/net/fetch-guard.js";
import { wrapGuardedBodyStream } from "../infra/net/guarded-body-stream.js";
import { shouldUseEnvHttpProxyForUrl } from "../infra/net/proxy-env.js";
import {
  formatModelTransportContext,
  getModelTransportContext,
} from "../llm/model-transport-context.js";
import {
  claimTargetedProbeFetch,
  waitForOrdinaryProviderSend,
} from "../llm/provider-rate-limit.js";
import type { Model } from "../llm/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getProviderAuthAuthority } from "../plugins/provider-auth-authority.js";
import {
  readDebugProxyChildUpstreamEnv,
  resolveEnabledDebugProxySettings,
} from "../proxy-capture/env.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import {
  isRetryableProviderHttpStatus,
  mentionsLongWindowRateLimit,
  resolveRetryAfterMs,
} from "./failover/retry-evidence.js";
import { learningProgress } from "./knowledge-scribe-scope.js";
import {
  formatProviderErrorPayload,
  ProviderHttpError,
  readResponseTextLimited,
  summarizeProviderTransportError,
  truncateErrorDetail,
} from "./provider-http-errors.js";
import {
  attachLocalServiceDiagnostics,
  getLocalServiceDiagnosticTail,
} from "./provider-local-service-diagnostics.js";
import { withLocalServiceResponseDiagnostics } from "./provider-local-service-response.js";
import type { ProviderLocalServiceLease } from "./provider-local-service-target.js";
import { ensureModelProviderLocalService } from "./provider-local-service.js";
import {
  resolveProviderTransportSsrFPolicy,
  withModelProviderNetworkRemediation,
} from "./provider-network-policy.js";
import {
  buildProviderRequestDispatcherPolicy,
  getModelProviderRequestRouteFacts,
  getModelProviderRequestTransport,
  mergeModelProviderRequestOverrides,
  resolveProviderRequestPolicyConfig,
} from "./provider-request-config.js";
import { redactProviderResponseErrorText } from "./provider-request-header-redaction.js";
import { fetchWithProviderHttpGuard } from "./provider-transport-dispatcher-pool.js";
import { requestBodyHasStreamTrue } from "./provider-transport-request-body.js";
import { swapSecretSentinelsForEgress } from "./provider-transport-secret-egress.js";
import {
  cancelReaderBestEffort,
  findSseEventEnd,
  hasReadableSseData,
  isProviderJsonContentType,
  prepareOpenAISdkSseResponse,
} from "./provider-transport-sse.js";

const DEFAULT_MAX_SDK_RETRY_WAIT_SECONDS = 60;
const OPENAI_SDK_STREAM_CONTENT_SNIFF_BYTES = 2 * 1024;
const log = createSubsystemLogger("provider-transport-fetch");

const PLAIN_DECIMAL_NUMBER_RE = /^\d+(?:\.\d+)?$/;

function shouldSanitizeOpenAISdkSseResponse(model: Model): boolean {
  return (
    model.provider !== "openai" ||
    URL.parse(model.baseUrl)?.hostname.toLowerCase() !== "api.openai.com"
  );
}

type OpenAISdkStreamBodyKind = "html" | "json" | "sse" | "unknown";

function classifyOpenAISdkStreamBodyPrefix(text: string): OpenAISdkStreamBodyKind {
  const trimmed = text.replace(/^\uFEFF/u, "").trimStart();
  if (!trimmed) {
    return "unknown";
  }
  if (trimmed.startsWith("<")) {
    return "html";
  }
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return "json";
  }
  if (/^(?::|(?:data|event|id|retry)(?::|\r?\n|\r))/u.test(trimmed)) {
    return "sse";
  }
  const end = findSseEventEnd(text);
  if (end !== -1 && hasReadableSseData(text.slice(0, end))) {
    return "sse";
  }
  return "unknown";
}

async function classifyOpenAISdkStreamBody(response: Response): Promise<OpenAISdkStreamBodyKind> {
  const reader = response.clone().body?.getReader();
  if (!reader) {
    return "unknown";
  }

  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  try {
    while (total < OPENAI_SDK_STREAM_CONTENT_SNIFF_BYTES) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      const remaining = OPENAI_SDK_STREAM_CONTENT_SNIFF_BYTES - total;
      const chunk = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      total += chunk.byteLength;
      text += decoder.decode(chunk, { stream: true });
      const kind = classifyOpenAISdkStreamBodyPrefix(text);
      if (kind !== "unknown") {
        return kind;
      }
    }
    text += decoder.decode();
    return classifyOpenAISdkStreamBodyPrefix(text);
  } finally {
    void cancelReaderBestEffort(reader);
  }
}

function withOpenAISdkStreamContentType(response: Response, contentType: string): Response {
  const normalized = new Response(response.body, response);
  normalized.headers.set("content-type", contentType);
  return normalized;
}

async function normalizeOpenAISdkStreamContentType(params: {
  response: Response;
  model: Model;
  release: () => Promise<void>;
  localServiceLease?: ProviderLocalServiceLease;
}): Promise<Response> {
  const contentType = params.response.headers.get("content-type") ?? "";
  if (!params.response.ok || !params.response.body) {
    return params.response;
  }
  if (/\btext\/event-stream\b/i.test(contentType)) {
    return params.response;
  }
  const isJson = isProviderJsonContentType(contentType);
  if (isJson || !contentType.trim()) {
    const kind = await classifyOpenAISdkStreamBody(params.response).catch(() => "unknown" as const);
    if (kind === "sse") {
      return withOpenAISdkStreamContentType(params.response, "text/event-stream; charset=utf-8");
    }
    if (isJson) {
      return params.response;
    }
    if (kind === "json") {
      return withOpenAISdkStreamContentType(params.response, "application/json; charset=utf-8");
    }
  }
  const body = await readResponseTextLimited(params.response).catch(() => "");
  await params.release().catch(() => undefined);
  params.localServiceLease?.release();
  const hint =
    "OpenAI-compatible streamed responses must be text/event-stream or JSON; got " +
    `${contentType || "missing content-type"}. Check the provider baseUrl; ` +
    "OpenAI-compatible APIs commonly require a /v1 path prefix.";
  throw new ProviderHttpError(`${params.model.provider}/${params.model.id}: ${hint}`, {
    status: params.response.status,
    code: "invalid_provider_content_type",
    type: "invalid_response",
    body,
  });
}

function resolveMaxSdkRetryWaitSeconds(): number | undefined {
  const raw = process.env.OPENCLAW_SDK_RETRY_MAX_WAIT_SECONDS?.trim();
  if (!raw) {
    return DEFAULT_MAX_SDK_RETRY_WAIT_SECONDS;
  }

  if (/^(?:0|false|off|none|disabled)$/i.test(raw)) {
    return undefined;
  }

  if (!PLAIN_DECIMAL_NUMBER_RE.test(raw)) {
    return DEFAULT_MAX_SDK_RETRY_WAIT_SECONDS;
  }

  return (
    asFiniteNumberInRange(parseStrictFiniteNumber(raw), {
      min: 0,
      minExclusive: true,
      max: Number.MAX_SAFE_INTEGER,
    }) ?? DEFAULT_MAX_SDK_RETRY_WAIT_SECONDS
  );
}

function parseLearningWaitSeconds(text: string, nowMs?: number): number | undefined {
  const compound = /^(?:\d+(?:\.\d+)?(?:ms|[dhms])\s*){2,}\b/i.exec(text);
  return compound
    ? parseDurationMs(compound[0].replace(/\s/g, "")) / 1000
    : parseRetryAfterTextSeconds(text, nowMs);
}

export async function observeLearningResponse(response: Response) {
  const progress = learningProgress.getStore();
  if (!progress) {
    return;
  }
  if (response.status !== 429) {
    if (!response.ok) {
      if (progress.priorRetryAt || progress.throughputRetryAt) {
        progress.throughputRetryAt = null;
      }
      progress.priorRetryAt = null;
    }
    return;
  }
  if (progress.priorRetryAt === null || progress.throughputRetryAt === null) {
    progress.throughputRetryAt = null;
    return;
  }
  const previous = progress.throughputRetryAt ?? progress.priorRetryAt ?? 0;
  progress.throughputRetryAt = null;
  const now = Date.now();
  const headers = response.headers;
  const retry = headers.get("x-should-retry");
  if (retry !== null && retry.toLowerCase() !== "true") {
    return;
  }
  const delay = parseRetryAfterSeconds(
    { "retry-after": headers.get("retry-after"), "retry-after-ms": headers.get("retry-after-ms") },
    now,
  );
  if ((headers.has("retry-after") || headers.has("retry-after-ms")) && !Number.isFinite(delay)) {
    return;
  }
  try {
    const body = await readResponseTextLimited(response.clone(), 16 * 1024, {
      signal: AbortSignal.timeout(1000),
    });
    const envelope = asOptionalRecord(JSON.parse(body));
    const error = asOptionalRecord(envelope?.error);
    const message = typeof error?.message === "string" ? error.message : undefined;
    if (
      error?.code === "rate_limit_exceeded" &&
      (error.type === "tokens" || error.type === "requests") &&
      !(
        message &&
        (mentionsLongWindowRateLimit(message) ||
          /\b(?:[rt]pd|(?:requests?|tokens?)\s*\/\s*day)\b/i.test(message) ||
          /(?:\b(?:per|every|past|last|rolling|within)[-\s]+|\/\s*)24[-\s]*(?:h|hrs?|hours?)\b/i.test(
            message,
          ) ||
          /\b24[-\s]*(?:h|hrs?|hours?)[-\s]+(?:window|limit|cap|period|requests?|tokens?)\b/i.test(
            message,
          ) ||
          /too large|exceeds (?:the )?(?:maximum|limit)|quota|billing/i.test(message))
      )
    ) {
      const waitMs =
        resolveRetryAfterMs(
          message,
          now,
          { status: response.status, headers },
          parseLearningWaitSeconds,
        ) ?? 0;
      if (Number.isFinite(waitMs)) {
        progress.throughputRetryAt = Math.max(previous, now + waitMs);
      }
    }
  } catch {
    progress.throughputRetryAt = null;
  }
}

function shouldBypassLongSdkRetry(response: Response): boolean {
  const maxWaitSeconds = resolveMaxSdkRetryWaitSeconds();
  if (maxWaitSeconds === undefined) {
    return false;
  }

  const status = response.status;
  if (!isRetryableProviderHttpStatus(status)) {
    return false;
  }

  const retryAfterSeconds = parseRetryAfterSeconds(response.headers, Date.now(), status);
  if (retryAfterSeconds !== undefined) {
    return retryAfterSeconds > maxWaitSeconds;
  }

  return status === 429;
}

function buildManagedResponse(
  response: Response,
  release: () => Promise<void>,
  refreshTimeout?: () => void,
  localServiceLease?: ProviderLocalServiceLease,
  signal?: AbortSignal,
): Response {
  const finalizeLocalServiceLease = () => {
    localServiceLease?.release();
  };
  if (!response.body) {
    void release().finally(finalizeLocalServiceLease);
    return response;
  }
  const wrappedBody = wrapGuardedBodyStream({
    body: response.body,
    task: "http:provider:body",
    cleanup: () => release().finally(finalizeLocalServiceLease),
    refreshTimeout,
    mapError: localServiceLease
      ? (error) => attachLocalServiceDiagnostics(error, localServiceLease, signal)
      : undefined,
  });
  return new Response(wrappedBody, response);
}

function resolveModelRequestPolicy(model: Model) {
  const debugProxy = resolveEnabledDebugProxySettings();
  const usesHttps = URL.parse(model.baseUrl)?.protocol === "https:";
  const proxyEnv =
    usesHttps && debugProxy?.required && !isManagedProxyActive()
      ? readDebugProxyChildUpstreamEnv()
      : undefined;
  const explicitDebugProxyUrl = usesHttps && !proxyEnv ? debugProxy?.proxyUrl : undefined;
  const request = mergeModelProviderRequestOverrides(getModelProviderRequestTransport(model), {
    proxy: explicitDebugProxyUrl
      ? {
          mode: "explicit-proxy",
          url: explicitDebugProxyUrl,
        }
      : undefined,
  });
  const routeFacts = getModelProviderRequestRouteFacts(model);
  const requestConfig = resolveProviderRequestPolicyConfig({
    provider: model.provider,
    api: model.api,
    baseUrl: model.baseUrl,
    ...(routeFacts ? { routeFacts } : {}),
    capability: "llm",
    transport: "stream",
    request,
  });
  return { requestConfig, proxyEnv };
}

export function hasDefaultModelRoute(model: Model): boolean {
  const { requestConfig, proxyEnv } = resolveModelRequestPolicy(model);
  return !proxyEnv && !buildProviderRequestDispatcherPolicy(requestConfig);
}

export function resolveModelRequestTimeoutMs(
  model: Model,
  timeoutMs: number | undefined,
): number | undefined {
  return clampPositiveTimerTimeoutMs(
    timeoutMs === undefined
      ? (model as { requestTimeoutMs?: unknown }).requestTimeoutMs
      : timeoutMs,
  );
}

export function buildGuardedModelFetch(
  model: Model,
  timeoutMs?: number,
  options?: ModelFetchOptions,
): typeof fetch {
  const assertAuthCurrent = getProviderAuthAuthority(model);
  const { requestConfig, proxyEnv } = resolveModelRequestPolicy(model);
  const dispatcherPolicy = buildProviderRequestDispatcherPolicy(requestConfig);
  const requestTimeoutMs = resolveModelRequestTimeoutMs(model, timeoutMs);
  return async (input, init) => {
    assertAuthCurrent?.();
    const diagnosticContext = formatModelTransportContext();
    let localServiceLease: ProviderLocalServiceLease | undefined;
    const request = input instanceof Request ? new Request(input, init) : undefined;
    const rawUrl =
      request?.url ??
      (input instanceof URL
        ? input.toString()
        : typeof input === "string"
          ? input
          : (() => {
              throw new Error("Unsupported fetch input for transport-aware model request");
            })());
    const rawHeaders = request?.headers ?? init?.headers;
    const swappedEgress = swapSecretSentinelsForEgress({
      url: rawUrl,
      headers: rawHeaders,
    });
    const url = swappedEgress.url;
    const policy = resolveProviderTransportSsrFPolicy({
      baseUrl: model.baseUrl,
      url,
      allowPrivateNetwork: requestConfig.allowPrivateNetwork,
      trustConfiguredBaseUrlOrigin: requestConfig.trustConfiguredBaseUrlOrigin,
    });
    const requestInit =
      request &&
      ({
        method: request.method,
        headers: swappedEgress.headers ?? request.headers,
        body: request.body ?? undefined,
        redirect: request.redirect,
        signal: request.signal,
        ...(request.body ? ({ duplex: "half" } as const) : {}),
      } satisfies RequestInit & { duplex?: "half" });
    const baseInit =
      requestInit ??
      (swappedEgress.headers && init ? { ...init, headers: swappedEgress.headers } : init);
    const baseSignal = baseInit?.signal ?? undefined;
    const { headersTimeoutMs, timeoutMs: callerTimeoutMs } = getModelTransportContext() ?? {};
    const headersController = new AbortController();
    let headersTimer: ReturnType<typeof setTimeout> | undefined;
    const timeoutSignal =
      requestTimeoutMs === undefined
        ? undefined
        : runInDetachedAsyncContext(() => AbortSignal.timeout(requestTimeoutMs));
    const localServiceSignal =
      baseSignal && timeoutSignal
        ? AbortSignal.any([baseSignal, timeoutSignal])
        : (baseSignal ?? timeoutSignal);
    const guardedFetchOptions = {
      url,
      init: baseInit,
      capture: {
        meta: {
          provider: model.provider,
          api: model.api,
          model: model.id,
        },
      },
      dispatcherPolicy,
      ...(proxyEnv ? { proxyEnv } : {}),
      timeoutMs: requestTimeoutMs,
      signal:
        headersTimeoutMs === undefined
          ? baseSignal
          : AbortSignal.any([headersController.signal, ...(baseSignal ? [baseSignal] : [])]),
      allowCrossOriginUnsafeRedirectReplay: false,
      beforeRequest: () => {
        assertAuthCurrent?.();
        claimTargetedProbeFetch(model, baseInit?.headers);
        if (headersTimeoutMs !== undefined && headersTimer === undefined) {
          const source =
            callerTimeoutMs === undefined ? "retry.provider.timeoutMs" : "timeoutMs request option";
          const error = Object.assign(
            new Error(`Model response headers timed out after ${headersTimeoutMs}ms (${source}).`),
            { code: Symbol.for("openclaw.provider_headers_timeout") },
          );
          headersTimer = runInDetachedAsyncContext(() =>
            setTimeout(() => headersController.abort(error), headersTimeoutMs),
          );
          headersTimer.unref?.();
        }
      },
      ...(policy ? { policy } : {}),
    };
    let result: Awaited<ReturnType<typeof fetchWithProviderHttpGuard>>;
    const fetchStartedAt = Date.now();
    const useEnvProxy = !dispatcherPolicy && shouldUseEnvHttpProxyForUrl(url, proxyEnv);
    emitModelTransportDebug(
      log,
      `[model-fetch] start provider=${model.provider} api=${model.api} model=${model.id} ` +
        `method=${baseInit?.method ?? "GET"} url=${formatModelTransportDebugUrl(rawUrl)} timeoutMs=${requestTimeoutMs} ` +
        `proxy=${dispatcherPolicy ? "configured" : useEnvProxy ? "env" : "none"} ` +
        `policy=${policy ? "custom" : "default"}${diagnosticContext}`,
    );
    try {
      localServiceLease = await ensureModelProviderLocalService(
        model,
        rawHeaders,
        localServiceSignal,
      );
      const wait = waitForOrdinaryProviderSend(
        model,
        rawHeaders,
        localServiceSignal,
        requestTimeoutMs,
      );
      if (wait) {
        await wait;
      }
      result = await fetchWithProviderHttpGuard(
        useEnvProxy
          ? withTrustedEnvProxyGuardedFetchMode(guardedFetchOptions)
          : guardedFetchOptions,
      );
    } catch (error) {
      const remediatedError = withModelProviderNetworkRemediation(
        await attachLocalServiceDiagnostics(
          error,
          localServiceLease,
          headersController.signal.aborted ? headersController.signal : localServiceSignal,
        ),
        { baseUrl: model.baseUrl, providerId: model.provider, url },
      );
      emitModelTransportError(
        log,
        "model-fetch",
        `provider=${model.provider} api=${model.api} model=${model.id} ` +
          `elapsedMs=${Date.now() - fetchStartedAt} ${summarizeProviderTransportError(remediatedError)}${diagnosticContext}`,
        baseSignal,
      );
      localServiceLease?.release();
      throw remediatedError;
    } finally {
      clearTimeout(headersTimer);
    }
    let response = result.response;
    if (localServiceLease && !response.ok) {
      response = await withLocalServiceResponseDiagnostics(
        response,
        getLocalServiceDiagnosticTail(localServiceLease),
        localServiceSignal,
        swappedEgress.headers ?? rawHeaders,
      );
    }
    const elapsedMs = Date.now() - fetchStartedAt;
    const responseMessage =
      `[model-fetch] response provider=${model.provider} api=${model.api} model=${model.id} ` +
      `status=${response.status} elapsedMs=${elapsedMs} ` +
      `dispatcher=${result.dispatcherReused ? "reused" : "new"} ` +
      `contentType=${response.headers.get("content-type") ?? ""} ` +
      `httpRequestId=${response.headers.get("x-request-id") ?? "unknown"}${diagnosticContext}`;
    if (!response.ok) {
      const errorDetail =
        response.status === 400
          ? await readResponseTextLimited(response.clone(), 16 * 1024, {
              signal: localServiceSignal
                ? AbortSignal.any([localServiceSignal, AbortSignal.timeout(1_000)])
                : AbortSignal.timeout(1_000),
            })
              .then((body) =>
                formatProviderErrorPayload(
                  JSON.parse(body, (_key, value: unknown) =>
                    typeof value === "string"
                      ? redactProviderResponseErrorText(
                          value,
                          swappedEgress.headers ?? rawHeaders ?? {},
                        )
                      : value,
                  ),
                ),
              )
              .catch(() => undefined)
          : undefined;
      log.info(
        responseMessage +
          (errorDetail
            ? ` providerError=${JSON.stringify(truncateErrorDetail(errorDetail, 500))}`
            : ""),
      );
    } else {
      emitModelTransportDebug(log, responseMessage);
    }
    if (learningProgress.getStore()) {
      await observeLearningResponse(response);
    }
    if (shouldBypassLongSdkRetry(response)) {
      const headers = new Headers(response.headers);
      headers.set("x-should-retry", "false");
      response = new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }
    const synthesizeJsonAsSse =
      options?.sanitizeSse !== false &&
      !/\btext\/event-stream\b/i.test(response.headers.get("content-type") ?? "") &&
      requestBodyHasStreamTrue(request, baseInit);
    if (synthesizeJsonAsSse) {
      response = await normalizeOpenAISdkStreamContentType({
        response,
        model,
        release: result.release,
        localServiceLease,
      });
    }
    response = buildManagedResponse(
      response,
      result.release,
      result.refreshTimeout,
      localServiceLease,
      result.signal,
    );
    return prepareOpenAISdkSseResponse(response, {
      sanitize: options?.sanitizeSse !== false && shouldSanitizeOpenAISdkSseResponse(model),
      synthesizeJsonAsSse,
      formatJsonSseData: options?.formatJsonSseData,
      onSseComment: options?.onSseComment,
    });
  };
}
