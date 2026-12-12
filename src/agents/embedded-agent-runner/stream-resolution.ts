import type { LlmRuntime } from "@openclaw/ai";
import { notifyLlmRequestActivity, onLlmRequestActivity } from "@openclaw/ai/internal/runtime";
import { createSystemPromptCacheBoundaryStripper } from "@openclaw/ai/internal/shared";
import { createBoundaryAwareStreamFnForModel } from "@openclaw/ai/transports";
import { hasNonEmptyString as hasResolvedRuntimeApiKey } from "@openclaw/normalization-core/string-coerce";
import { getStreamLlmRuntime } from "../../llm/model-runtime-binding.js";
import { admitProviderRateLimitStream } from "../../llm/provider-rate-limit-stream.js";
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
  providerStreamFn?: StreamFn;
  sessionId: string;
  promptCacheKey?: string;
  signal?: AbortSignal;
  model: EmbeddedRunAttemptParams["model"];
  resolvedApiKey?: string;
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

/**
 * Selects the embedded stream and returns its run-credential wrapper separately.
 * Callers that compose provider wrappers apply wrapApiKey outside them, because
 * those wrappers classify auth from options.apiKey.
 */
export function selectEmbeddedAgentStream(params: EmbeddedAgentStreamParams): {
  streamFn: StreamFn;
  strategy: string;
  /** Attaches the run credential when the selected transport sends it. */
  wrapApiKey: (streamFn: StreamFn) => StreamFn;
} {
  configureAiTransportRuntimeHost();
  const llmRuntime = params.llmRuntime ?? getStreamLlmRuntime(params.currentStreamFn);
  if (!llmRuntime) {
    throw new Error("Embedded stream has no lifecycle runtime owner.");
  }
  const wrapOptions = {
    runSignal: params.signal,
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
    streamFn: StreamFn,
    options: Parameters<typeof wrapEmbeddedAgentStreamFn>[1],
    strategy: string,
  ) => ({
    streamFn: wrapEmbeddedAgentStreamFn(streamFn, options),
    strategy,
    wrapApiKey: wrapRunApiKey,
  });
  // Vertex and session-owned streams resolve their own auth.
  const keepStreamAuth = (streamFn: StreamFn) => streamFn;
  if (params.providerStreamFn) {
    // Provider stream creation owns the plugin's cache-boundary capability.
    return wrapCredentialedStream(params.providerStreamFn, wrapOptions, "provider");
  }

  const currentStreamFn = params.currentStreamFn ?? llmRuntime.streamSimple;
  if (params.model.provider === "anthropic-vertex") {
    const vertexStreamFn = createAnthropicVertexStreamFnForModel(params.model);
    return {
      streamFn:
        params.signal || params.assertCurrent
          ? wrapEmbeddedAgentStreamFn(vertexStreamFn, {
              runSignal: params.signal,
              assertCurrent: params.assertCurrent,
            })
          : vertexStreamFn,
      strategy: "anthropic-vertex",
      wrapApiKey: keepStreamAuth,
    };
  }

  // Lifecycle-owned session streams retain their native transport through the
  // runtime binding even when auth/retry wrappers change function identity.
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
    // Proxied Anthropic streams need the managed transport's commentary tagging
    // even without a resolved key; direct Anthropic keeps its existing replay path.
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
      !promptCacheKey && !params.signal && !params.assertCurrent
        ? currentStreamFn
        : wrapEmbeddedAgentStreamFn(currentStreamFn, {
            runSignal: params.signal,
            promptCacheKey,
            assertCurrent: params.assertCurrent,
          }),
    strategy: isDefault ? "stream-simple" : "session-custom",
    wrapApiKey: keepStreamAuth,
  };
}

/** Preserve request activity across cancellation composition without retaining completed turns. */
function composeRunSignal(callerSignal: AbortSignal, runSignal: AbortSignal): AbortSignal {
  const composedSignal = AbortSignal.any([callerSignal, runSignal]);
  // The activity registry owns this bridge weakly; an abort listener on either
  // reusable source would retain its composite after a successful request.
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

/** Resolve the run credential for each request and pass it to every inner wrapper. */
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
