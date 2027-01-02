import { stripSystemPromptCacheBoundary } from "@openclaw/ai/internal/shared";
import {
  convertGoogleTools,
  mergeTransportHeaders,
  sanitizeTransportPayloadText,
} from "@openclaw/ai/transports";
import { stableStringify } from "@openclaw/normalization-core";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import {
  asDateTimestampMs,
  isFutureDateTimestampMs,
  parseDateStringTimestampMs,
  resolveExpiresAtMsFromDurationMs,
} from "@openclaw/normalization-core/number-coercion";
import { omitNullRequestHeaders } from "../../../packages/llm-core/src/utils/request-headers.js";
import { SessionTranscriptWriterClaimReboundError } from "../../config/sessions/transcript-write-context.js";
import { normalizeGoogleApiBaseUrl } from "../../infra/google-api-base-url.js";
import { cancelUnreadResponseBody } from "../../infra/http-body.js";
import { streamWithPayloadPatch } from "../../llm/providers/stream-wrappers/stream-payload-utils.js";
import type { AssistantMessageEvent, Model } from "../../llm/types.js";
import { createAssistantMessageEventStream } from "../../llm/utils/event-stream.js";
import { isSecretValueRegisteredForRedaction } from "../../logging/secret-redaction-registry.js";
import { runPluginStreamConsumer } from "../../plugins/plugin-instance-scope.js";
import {
  looksLikeSecretSentinel,
  mintSecretSentinel,
  resolveSecretSentinel,
} from "../../secrets/sentinel.js";
import { readProviderJsonObjectResponse } from "../provider-http-errors.js";
import { resolveProviderRequestHeaders } from "../provider-request-config.js";
import { buildGuardedModelFetch } from "../provider-transport-fetch.js";
import { swapSecretSentinelsForEgress } from "../provider-transport-secret-egress.js";
import type { AgentRuntimeCachePreference, AgentRuntimePlan } from "../runtime-plan/types.js";
import type { StreamFn } from "../runtime/index.js";
import { log } from "./logger.js";
import {
  isGooglePromptCacheEligible,
  resolveCacheRetention,
  resolveExplicitCachedContent,
  resolvePromptCacheInputs,
} from "./prompt-cache-retention.js";

const GOOGLE_PROMPT_CACHE_CUSTOM_TYPE = "openclaw.google-prompt-cache";
const GOOGLE_PROMPT_CACHE_RESPONSE_MAX_BYTES = 1024 * 1024;
const GOOGLE_PROMPT_CACHE_RETRY_BACKOFF_MS = 10 * 60_000;
const GOOGLE_PROMPT_CACHE_SHORT_REFRESH_WINDOW_MS = 30_000;
const GOOGLE_PROMPT_CACHE_LONG_REFRESH_WINDOW_MS = 5 * 60_000;

type CacheRetention = "short" | "long";
type CustomEntryLike = { type?: unknown; customType?: unknown; data?: unknown };

type GooglePromptCacheSessionManager = {
  appendCustomEntryAsync(customType: string, data?: unknown): Promise<void>;
  getEntries(): CustomEntryLike[];
};

type GooglePromptCacheEntry = {
  timestamp: number;
  provider: string;
  modelId: string;
  modelApi?: string | null;
  baseUrl: string;
  systemPromptDigest: string;
  cacheConfigDigest?: string;
  cacheRetention: CacheRetention;
} & (
  | {
      status: "ready";
      cachedContent: string;
      expireTime: string;
    }
  | {
      status: "failed";
      retryAfter: number;
      retryTarget?: { cachedContent: string; expireTime: string };
      statusCode?: number;
      errorMessage?: string;
    }
);

type PrepareGooglePromptCacheStreamFnParams = {
  apiKey?: string;
  extraParams?: Record<string, unknown>;
  resolveCachePreference?: AgentRuntimePlan["transport"]["resolveCachePreference"];
  model: Model;
  modelId: string;
  provider: string;
  sessionManager: GooglePromptCacheSessionManager;
  signal?: AbortSignal;
  streamFn: StreamFn | undefined;
};

function stringifyGooglePromptCacheKeyPart(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  return "";
}

function readLatestGooglePromptCacheEntry(
  sessionManager: GooglePromptCacheSessionManager,
  matchKey: string,
): GooglePromptCacheEntry | null {
  try {
    const entries = sessionManager.getEntries();
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i];
      if (entry?.type !== "custom" || entry?.customType !== GOOGLE_PROMPT_CACHE_CUSTOM_TYPE) {
        continue;
      }
      const data = entry.data;
      if (!data || typeof data !== "object") {
        continue;
      }
      const cacheData = data as Record<string, unknown>;
      const candidateKey = stableStringify({
        provider: stringifyGooglePromptCacheKeyPart(cacheData.provider),
        modelId: stringifyGooglePromptCacheKeyPart(cacheData.modelId),
        modelApi:
          typeof cacheData.modelApi === "string" || cacheData.modelApi == null
            ? cacheData.modelApi
            : null,
        baseUrl: stringifyGooglePromptCacheKeyPart(cacheData.baseUrl),
        systemPromptDigest: stringifyGooglePromptCacheKeyPart(cacheData.systemPromptDigest),
        cacheConfigDigest:
          typeof cacheData.cacheConfigDigest === "string" ? cacheData.cacheConfigDigest : undefined,
      });
      if (candidateKey === matchKey) {
        return data as GooglePromptCacheEntry;
      }
    }
  } catch {
    return null;
  }
  return null;
}

async function appendGooglePromptCacheEntry(
  sessionManager: GooglePromptCacheSessionManager,
  entry: GooglePromptCacheEntry,
): Promise<void> {
  try {
    await sessionManager.appendCustomEntryAsync(GOOGLE_PROMPT_CACHE_CUSTOM_TYPE, entry);
  } catch (err) {
    if (err instanceof SessionTranscriptWriterClaimReboundError) {
      throw err;
    }
  }
}

function readFutureExpireTime(
  value: unknown,
  now: number,
): { value: string; timestamp: number } | null {
  const timestamp = parseDateStringTimestampMs(value);
  return typeof value === "string" && isFutureDateTimestampMs(timestamp, { nowMs: now })
    ? { value, timestamp }
    : null;
}

function readGooglePromptCacheName(value: unknown): string | null {
  if (typeof value !== "string" || !value.startsWith("cachedContents/")) {
    return null;
  }
  const id = value.slice("cachedContents/".length);
  if (!id || id === "." || id === "..") {
    return null;
  }
  try {
    return encodeURIComponent(id) === id ? value : null;
  } catch {
    return null;
  }
}

function mapManagedGoogleToolChoice(
  choice: unknown,
): { mode: "AUTO" | "NONE" | "ANY"; allowedFunctionNames?: string[] } | undefined {
  if (!choice) {
    return undefined;
  }
  if (typeof choice === "object" && (choice as { type?: unknown }).type === "function") {
    const functionName = (choice as { function?: { name?: unknown } }).function?.name;
    return typeof functionName === "string"
      ? { mode: "ANY", allowedFunctionNames: [functionName] }
      : { mode: "ANY" };
  }
  switch (choice) {
    case "none":
      return { mode: "NONE" };
    case "any":
    case "required":
      return { mode: "ANY" };
    default:
      return { mode: "AUTO" };
  }
}

export function resolveManagedGoogleCacheRetention(
  extraParams: Record<string, unknown> | undefined,
  modelApi: string,
  modelId: string,
  preference: AgentRuntimeCachePreference | undefined,
  configuredRetention?: ReturnType<typeof resolveCacheRetention>,
) {
  if (
    !isGooglePromptCacheEligible({ modelApi, modelId }) ||
    resolveExplicitCachedContent(extraParams)
  ) {
    return undefined;
  }
  if (configuredRetention) {
    return configuredRetention;
  }
  return extraParams?.cacheControlTtl === undefined &&
    resolvePromptCacheInputs(extraParams).allowsProfileDefault
    ? preference?.retention
    : undefined;
}

function recoverMissingGoogleCache(
  source: Awaited<ReturnType<StreamFn>>,
  retry: () => ReturnType<StreamFn>,
) {
  if (typeof source?.[Symbol.asyncIterator] !== "function") {
    return source;
  }
  const output = createAssistantMessageEventStream();
  const result = runPluginStreamConsumer(source, async () => {
    let emitted = false;
    let opening: Extract<AssistantMessageEvent, { type: "start" }> | undefined;
    for await (const event of source) {
      if (!emitted && event.type === "start" && !event.partial.content.length) {
        opening = event;
        continue;
      }
      if (
        !emitted &&
        event.type === "error" &&
        event.reason === "error" &&
        !event.error.content.length
      ) {
        const message = event.error.errorMessage ?? "";
        if (
          /cached[ _-]?contents?\b/i.test(message) &&
          /not found|does not exist|expired|not_found/i.test(message)
        ) {
          const replacement = await retry();
          return runPluginStreamConsumer(replacement, async () => {
            for await (const next of replacement) {
              output.push(next);
            }
            return replacement.result();
          });
        }
      }
      if (opening) {
        output.push(opening);
        opening = undefined;
      }
      emitted = true;
      output.push(event);
    }
    return source.result();
  });
  void result.then(
    (message) => output.end(message),
    () => output.end(),
  );
  output.result = () => result;
  return output;
}

export async function prepareGooglePromptCacheStreamFn(
  params: PrepareGooglePromptCacheStreamFnParams,
): Promise<StreamFn | undefined> {
  if (!params.streamFn) {
    return undefined;
  }
  const configuredRetention = resolveCacheRetention(
    params.extraParams,
    params.provider,
    params.model.api,
    params.modelId,
  );
  const profilePreference = (model: Model) =>
    params.resolveCachePreference?.({
      model,
      provider: params.provider,
      modelId: params.modelId,
    });
  const retention = resolveManagedGoogleCacheRetention(
    params.extraParams,
    params.model.api,
    params.modelId,
    configuredRetention ? undefined : profilePreference(params.model),
    configuredRetention,
  );
  if (retention !== "short" && retention !== "long") {
    return undefined;
  }
  const apiKey = params.apiKey?.trim();
  if (!apiKey) {
    return undefined;
  }

  const inner = params.streamFn;
  return async (model, context, options) => {
    if (!configuredRetention && !profilePreference(model)) {
      return inner(model, context, options);
    }
    const resolvedRetention =
      configuredRetention ?? options?.cacheRetention ?? options?.cacheRetentionDefault ?? retention;
    if (resolvedRetention === "none") {
      return inner(model, context, options);
    }
    const systemPrompt = sanitizeTransportPayloadText(
      stripSystemPromptCacheBoundary(context.systemPrompt ?? ""),
    );
    if (!systemPrompt.trim()) {
      return inner(model, context, options);
    }
    const tools = convertGoogleTools(context.tools ?? []);
    const toolChoice = tools
      ? mapManagedGoogleToolChoice((options as { toolChoice?: unknown } | undefined)?.toolChoice)
      : undefined;
    const toolConfig = toolChoice ? { functionCallingConfig: toolChoice } : undefined;
    const authProvider = params.model.provider;
    const sentinel = looksLikeSecretSentinel(apiKey);
    const resolvedApiKey = sentinel ? resolveSecretSentinel(apiKey) : apiKey;
    if (resolvedApiKey === undefined) {
      throw new Error(
        `Secret sentinel ${apiKey} is not registered in this process; refusing Google prompt-cache auth`,
      );
    }
    const token = resolvedApiKey.startsWith("{")
      ? safeParseJsonRecord(resolvedApiKey)?.token
      : undefined;
    const parsedAuthHeaders: Record<string, string> = {
      ...(typeof token === "string" && token
        ? { Authorization: `Bearer ${token}` }
        : { "x-goog-api-key": resolvedApiKey }),
      "Content-Type": "application/json",
    };
    const authHeaders: Record<string, string> =
      !sentinel && !isSecretValueRegisteredForRedaction(apiKey)
        ? parsedAuthHeaders
        : Object.fromEntries(
            Object.entries(parsedAuthHeaders).map(([name, value]) => {
              const isCredentialHeader =
                name.toLowerCase() === "authorization" || name.toLowerCase() === "x-goog-api-key";
              return [
                name,
                isCredentialHeader
                  ? mintSecretSentinel(value, { label: `model-auth:${authProvider}` })
                  : value,
              ];
            }),
          );
    const callerHeaders = mergeTransportHeaders(params.model.headers, options?.headers);
    const headers =
      omitNullRequestHeaders(
        resolveProviderRequestHeaders({
          provider: params.model.provider,
          api: params.model.api,
          baseUrl: normalizeGoogleApiBaseUrl(params.model.baseUrl),
          capability: "llm",
          transport: "http",
          defaultHeaders: authHeaders,
          callerHeaders,
          precedence: "caller-wins",
        }) ??
          mergeTransportHeaders(authHeaders, callerHeaders) ??
          authHeaders,
      ) ?? {};
    const configuredModel = params.model;
    const provider = params.provider;
    const sessionManager = params.sessionManager;
    const signal = params.signal;
    const baseUrl = normalizeGoogleApiBaseUrl(configuredModel.baseUrl);
    const now = asDateTimestampMs(Date.now());
    if (now === undefined) {
      return inner(model, context, options);
    }
    const scopeHeaders =
      swapSecretSentinelsForEgress({ url: baseUrl, headers }).headers ?? new Headers(headers);
    const cacheIdentity = {
      provider,
      modelId: configuredModel.id,
      modelApi: configuredModel.api,
      baseUrl,
      systemPromptDigest: sha256Hex(systemPrompt),
      cacheConfigDigest: sha256Hex(
        stableStringify({
          tools,
          toolConfig,
          headers: Object.fromEntries(scopeHeaders),
        }),
      ),
    };
    const matchKey = stableStringify(cacheIdentity);
    const latestEntry = readLatestGooglePromptCacheEntry(sessionManager, matchKey);
    const entryMetadata = {
      timestamp: now,
      ...cacheIdentity,
      cacheRetention: resolvedRetention,
    };

    const cachedContent = await (async (): Promise<string | null> => {
      if (
        latestEntry?.status === "failed" &&
        isFutureDateTimestampMs(latestEntry.retryAfter, { nowMs: now })
      ) {
        return null;
      }

      const fetchImpl = buildGuardedModelFetch(configuredModel);
      const refreshWindowMs =
        resolvedRetention === "long"
          ? GOOGLE_PROMPT_CACHE_LONG_REFRESH_WINDOW_MS
          : GOOGLE_PROMPT_CACHE_SHORT_REFRESH_WINDOW_MS;
      const retryTarget = latestEntry?.status === "failed" ? latestEntry.retryTarget : undefined;
      const target = latestEntry?.status === "ready" ? latestEntry : retryTarget;
      const existingCachedContent = readGooglePromptCacheName(target?.cachedContent);
      const expiry = existingCachedContent ? readFutureExpireTime(target?.expireTime, now) : null;
      const requiresTierRefresh =
        Boolean(retryTarget) ||
        (latestEntry?.status === "ready" && latestEntry.cacheRetention !== resolvedRetention);
      if (expiry && !requiresTierRefresh && expiry.timestamp - now > refreshWindowMs) {
        return existingCachedContent;
      }
      let reusableCachedContent = expiry ? existingCachedContent : null;
      const ttl = resolvedRetention === "long" ? "3600s" : "300s";
      let result: { cachedContent: string; expireTime: string } | null = null;
      let response: Response | undefined;
      try {
        if (reusableCachedContent) {
          response = await fetchImpl(`${baseUrl}/${reusableCachedContent}?updateMask=ttl`, {
            method: "PATCH",
            headers,
            body: JSON.stringify({ ttl }),
            signal,
          });
          if (response.status === 404) {
            await cancelUnreadResponseBody(response);
            response = undefined;
            reusableCachedContent = null;
            signal?.throwIfAborted();
          }
        }
        if (!response) {
          const modelId = configuredModel.id;
          response = await fetchImpl(`${baseUrl}/cachedContents`, {
            method: "POST",
            headers,
            signal,
            body: JSON.stringify({
              model: modelId.startsWith("models/") ? modelId : `models/${modelId}`,
              ttl,
              systemInstruction: { parts: [{ text: systemPrompt }] },
              ...(tools ? { tools } : {}),
              ...(toolConfig ? { toolConfig } : {}),
            }),
          });
        }
        if (!response.ok) {
          throw new Error(`Google prompt cache request failed (${response.status})`);
        }
        const payload = await readProviderJsonObjectResponse(response, "Google prompt cache", {
          maxBytes: GOOGLE_PROMPT_CACHE_RESPONSE_MAX_BYTES,
          onOverflow: ({ size, maxBytes }) =>
            new Error(
              `Google prompt cache response too large: ${size} bytes (limit: ${maxBytes} bytes)`,
            ),
          requestHeaders: headers,
        });
        const responseExpiry = readFutureExpireTime(payload.expireTime, now);
        const responseCachedContent =
          reusableCachedContent ?? readGooglePromptCacheName(payload.name);
        if (!responseCachedContent || !responseExpiry) {
          throw new Error("Google prompt cache response is invalid");
        }
        result = { cachedContent: responseCachedContent, expireTime: responseExpiry.value };
      } catch {
        signal?.throwIfAborted();
      } finally {
        await cancelUnreadResponseBody(response);
      }
      if (result) {
        await appendGooglePromptCacheEntry(sessionManager, {
          status: "ready",
          ...entryMetadata,
          ...result,
        });
      } else if (!reusableCachedContent || requiresTierRefresh) {
        await appendGooglePromptCacheEntry(sessionManager, {
          status: "failed",
          ...entryMetadata,
          ...(reusableCachedContent && expiry
            ? { retryTarget: { cachedContent: reusableCachedContent, expireTime: expiry.value } }
            : {}),
          retryAfter:
            resolveExpiresAtMsFromDurationMs(GOOGLE_PROMPT_CACHE_RETRY_BACKOFF_MS, {
              nowMs: now,
            }) ?? 0,
        });
      }
      return result?.cachedContent ?? (requiresTierRefresh ? null : reusableCachedContent);
    })();
    if (!cachedContent) {
      log.debug(
        `google prompt cache unavailable for ${params.provider}/${params.modelId}; continuing without cachedContent`,
      );
      return inner(model, context, options);
    }

    const stream = await streamWithPayloadPatch(
      inner,
      model,
      {
        ...context,
        systemPrompt: undefined,
      },
      { ...options, headers },
      (payload) => {
        delete payload.tools;
        delete payload.toolConfig;
        payload.cachedContent = cachedContent;
      },
    );
    return recoverMissingGoogleCache(stream, async () => {
      signal?.throwIfAborted();
      options?.signal?.throwIfAborted();
      const current = readLatestGooglePromptCacheEntry(sessionManager, matchKey);
      if (current?.status === "ready" && current.cachedContent === cachedContent) {
        await appendGooglePromptCacheEntry(sessionManager, {
          ...entryMetadata,
          status: "failed",
          retryAfter:
            resolveExpiresAtMsFromDurationMs(GOOGLE_PROMPT_CACHE_RETRY_BACKOFF_MS, {
              nowMs: now,
            }) ?? 0,
        });
      }
      return inner(model, context, options);
    });
  };
}
