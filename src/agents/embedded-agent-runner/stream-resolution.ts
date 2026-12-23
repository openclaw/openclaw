import type { LlmRuntime } from "@openclaw/ai";
import { notifyLlmRequestActivity, onLlmRequestActivity } from "@openclaw/ai/internal/runtime";
import { createSystemPromptCacheBoundaryStripper } from "@openclaw/ai/internal/shared";
import { createBoundaryAwareStreamFnForModel, type TransportStream } from "@openclaw/ai/transports";
import { hasNonEmptyString as hasResolvedRuntimeApiKey } from "@openclaw/normalization-core/string-coerce";
import { getStreamLlmRuntime } from "../../llm/model-runtime-binding.js";
import { admitProviderRateLimitStream } from "../../llm/provider-rate-limit-stream.js";
import type { ModelRequestHeaders } from "../../llm/types.js";
import { getProviderRequestAuth } from "../../plugins/provider-auth-authority.js";
import type { ProviderCreateStreamFnContext } from "../../plugins/provider-transport.types.js";
import { configureAiTransportRuntimeHost } from "../ai-transport-runtime-host.js";
import { createAnthropicVertexStreamFnForModel } from "../anthropic-vertex-stream.js";
import type { StreamFn } from "../runtime/index.js";
import type { EmbeddedRunAttemptParams } from "./run/types.js";

const embeddedAgentBaseStreamFnCache = new WeakMap<object, StreamFn | undefined>();

type EmbeddedStreamOptions = Parameters<StreamFn>[2] & {
  authProfileId?: string;
  promptCacheKey?: string;
};

export function resolveEmbeddedAgentBaseStreamFn(params: {
  session: { agent: { streamFn?: StreamFn } };
}): StreamFn {
  if (!embeddedAgentBaseStreamFnCache.has(params.session)) {
    embeddedAgentBaseStreamFnCache.set(params.session, params.session.agent.streamFn);
  }
  const baseStreamFn = embeddedAgentBaseStreamFnCache.get(params.session);
  if (!baseStreamFn) {
    throw new Error("Agent session has no lifecycle-owned base stream.");
  }
  return baseStreamFn;
}

type EmbeddedStreamRuntimeOwner =
  | {
      llmRuntime: LlmRuntime;
      currentStreamFn: StreamFn | undefined;
    }
  | {
      llmRuntime?: never;
      currentStreamFn: StreamFn;
    };

function isDefaultOpenClawStreamFnForModel(
  model: EmbeddedRunAttemptParams["model"],
  streamFn: StreamFn | undefined,
  llmRuntime: LlmRuntime,
): boolean {
  if (!streamFn || streamFn === llmRuntime.streamSimple) {
    return true;
  }
  const api = model.api.trim();
  if (!api) {
    return false;
  }
  const provider = llmRuntime.registry.getApiProvider(api as never);
  return streamFn === provider?.streamSimple || streamFn === provider?.stream;
}

export async function resolveEmbeddedAgentApiKey(params: {
  provider: string;
  resolvedApiKey?: string;
  authStorage?: { getApiKey(provider: string): Promise<string | undefined> };
}): Promise<string | undefined> {
  const resolvedApiKey = params.resolvedApiKey?.trim();
  if (resolvedApiKey) {
    return resolvedApiKey;
  }
  return params.authStorage ? await params.authStorage.getApiKey(params.provider) : undefined;
}

type EmbeddedAgentStreamParams = EmbeddedStreamRuntimeOwner & {
  providerStreamFn?: TransportStream;
  providerOutputTokens?: TransportStream["resolveOutputTokens"];
  sessionId: string;
  promptCacheKey?: string;
  signal?: AbortSignal;
  model: EmbeddedRunAttemptParams["model"];
  resolvedApiKey?: string;
  requestHeaders?: ModelRequestHeaders;
  transportAuthAvailable?: boolean;
  authProfileId?: string;
  authStorage?: { getApiKey(provider: string): Promise<string | undefined> };
  assertCurrent?: () => void;
};

export function resolveEmbeddedAgentStream(params: EmbeddedAgentStreamParams): {
  streamFn: StreamFn;
  strategy: string;
} {
  const { streamFn, strategy, wrapApiKey } = selectEmbeddedAgentStream(params);
  return { streamFn: wrapApiKey(streamFn), strategy };
}

export function selectEmbeddedAgentStream(params: EmbeddedAgentStreamParams): {
  streamFn: StreamFn;
  strategy: string;
  resolveOutputTokens?: TransportStream["resolveOutputTokens"];
  wrapApiKey: (streamFn: StreamFn) => StreamFn;
} {
  configureAiTransportRuntimeHost();
  const llmRuntime = params.llmRuntime ?? getStreamLlmRuntime(params.currentStreamFn);
  if (!llmRuntime) {
    throw new Error("Embedded stream has no lifecycle runtime owner.");
  }
  const wrapOptions = {
    runSignal: params.signal,
    requestHeaders: params.requestHeaders,
    authProfileId: params.authProfileId,
    promptCacheKey: params.promptCacheKey,
    assertCurrent: params.assertCurrent,
  };
  const requestAuth = getProviderRequestAuth(params.model);
  const wrapRunApiKey = (streamFn: StreamFn) =>
    wrapEmbeddedAgentStreamApiKey(streamFn, {
      providerId: params.model.provider,
      resolvedApiKey: params.resolvedApiKey,
      authStorage: params.authStorage,
      requestAuth,
      assertCurrent: params.assertCurrent,
    });
  const wrapCredentialedStream = (
    streamFn: TransportStream,
    options: Parameters<typeof wrapEmbeddedAgentStreamFn>[1],
    strategy: string,
  ) => ({
    resolveOutputTokens: streamFn.resolveOutputTokens,
    streamFn: wrapEmbeddedAgentStreamFn(streamFn, options),
    strategy,
    wrapApiKey: wrapRunApiKey,
  });
  const keepStreamAuth = (streamFn: StreamFn) => streamFn;
  if (params.providerStreamFn) {
    return wrapCredentialedStream(params.providerStreamFn, wrapOptions, "provider");
  }

  const currentStreamFn = params.currentStreamFn ?? llmRuntime.streamSimple;
  if (params.model.provider === "anthropic-vertex") {
    const vertexStreamFn = createAnthropicVertexStreamFnForModel(params.model);
    return {
      streamFn:
        params.signal || params.requestHeaders || params.assertCurrent
          ? wrapEmbeddedAgentStreamFn(vertexStreamFn, {
              runSignal: params.signal,
              requestHeaders: params.requestHeaders,
              assertCurrent: params.assertCurrent,
            })
          : vertexStreamFn,
      strategy: "anthropic-vertex",
      resolveOutputTokens: params.providerOutputTokens,
      wrapApiKey: keepStreamAuth,
    };
  }

  if (
    params.model.provider === "openai" &&
    params.model.api === "openai-chatgpt-responses" &&
    (isDefaultOpenClawStreamFnForModel(params.model, params.currentStreamFn, llmRuntime) ||
      getStreamLlmRuntime(params.currentStreamFn) === llmRuntime)
  ) {
    return wrapCredentialedStream(
      currentStreamFn,
      {
        ...wrapOptions,
        sessionId: params.sessionId,
        transformContext: createSystemPromptCacheBoundaryStripper(),
      },
      "openclaw-native-codex-responses",
    );
  }

  const isDefault = isDefaultOpenClawStreamFnForModel(
    params.model,
    params.currentStreamFn,
    llmRuntime,
  );
  if (
    isDefault ||
    hasResolvedRuntimeApiKey(params.resolvedApiKey) ||
    params.transportAuthAvailable ||
    (params.model.api === "anthropic-messages" && params.model.provider !== "anthropic")
  ) {
    const boundaryAwareStreamFn = createBoundaryAwareStreamFnForModel(params.model);
    if (boundaryAwareStreamFn) {
      return wrapCredentialedStream(
        boundaryAwareStreamFn,
        { ...wrapOptions, sessionId: params.sessionId },
        `boundary-aware:${params.model.api}`,
      );
    }
  }

  const promptCacheKey = params.promptCacheKey?.trim();
  return {
    streamFn:
      !promptCacheKey && !params.signal && !params.requestHeaders && !params.assertCurrent
        ? currentStreamFn
        : wrapEmbeddedAgentStreamFn(currentStreamFn, {
            runSignal: params.signal,
            requestHeaders: params.requestHeaders,
            promptCacheKey,
            assertCurrent: params.assertCurrent,
          }),
    strategy: isDefault ? "stream-simple" : "session-custom",
    wrapApiKey: keepStreamAuth,
  };
}

function composeRunSignal(callerSignal: AbortSignal, runSignal: AbortSignal): AbortSignal {
  const composedSignal = AbortSignal.any([callerSignal, runSignal]);
  onLlmRequestActivity(composedSignal, (...activity) => {
    if (!composedSignal.aborted) {
      notifyLlmRequestActivity(callerSignal, ...activity);
    }
  });
  return composedSignal;
}

function wrapEmbeddedAgentStreamFn(
  inner: StreamFn,
  params: {
    runSignal: AbortSignal | undefined;
    requestHeaders?: ModelRequestHeaders;
    authProfileId?: string;
    sessionId?: string;
    promptCacheKey?: string;
    transformContext?: (context: Parameters<StreamFn>[1]) => Parameters<StreamFn>[1];
    assertCurrent?: () => void;
  },
): StreamFn {
  const transformContext =
    params.transformContext ?? ((context: Parameters<StreamFn>[1]) => context);
  const mergeRunSignal = (options: Parameters<StreamFn>[2]) => {
    const embeddedOptions = options as EmbeddedStreamOptions | undefined;
    const callerSignal = embeddedOptions?.signal;
    const signal =
      callerSignal && params.runSignal && callerSignal !== params.runSignal
        ? composeRunSignal(callerSignal, params.runSignal)
        : (callerSignal ?? params.runSignal);
    let merged =
      params.sessionId && !embeddedOptions?.sessionId
        ? { ...embeddedOptions, sessionId: params.sessionId }
        : embeddedOptions;
    const promptCacheKey = params.promptCacheKey?.trim();
    if (promptCacheKey && !merged?.promptCacheKey) {
      merged = { ...merged, promptCacheKey };
    }
    if (params.authProfileId && !merged?.authProfileId) {
      merged = { ...merged, authProfileId: params.authProfileId };
    }
    if (params.requestHeaders) {
      merged = {
        ...merged,
        headers: { ...params.requestHeaders, ...merged?.headers },
      };
    }
    return signal ? { ...merged, signal } : merged;
  };
  return (m, context, options) => {
    params.assertCurrent?.();
    const mergedOptions = mergeRunSignal(options);
    return admitProviderRateLimitStream(
      m,
      mergedOptions,
      (admittedOptions) => inner(m, transformContext(context), admittedOptions),
      params.assertCurrent,
    );
  };
}

function wrapEmbeddedAgentStreamApiKey(
  inner: StreamFn,
  params: {
    providerId: string;
    resolvedApiKey?: string;
    authStorage?: { getApiKey(provider: string): Promise<string | undefined> };
    requestAuth?: ProviderCreateStreamFnContext["requestAuth"];
    assertCurrent?: () => void;
  },
): StreamFn {
  if (!params.authStorage && !params.resolvedApiKey && !params.requestAuth) {
    return inner;
  }
  const { authStorage, providerId, resolvedApiKey, requestAuth } = params;
  return async (m, context, options) => {
    params.assertCurrent?.();
    let apiKey: string | undefined;
    if (requestAuth) {
      const currentAuth = await requestAuth.resolve({ signal: options?.signal });
      params.assertCurrent?.();
      currentAuth.assertCurrent();
      apiKey = currentAuth.apiKey;
    } else {
      apiKey = await resolveEmbeddedAgentApiKey({
        provider: providerId,
        resolvedApiKey,
        authStorage,
      });
      params.assertCurrent?.();
    }
    return inner(m, context, { ...options, apiKey: apiKey ?? options?.apiKey });
  };
}
