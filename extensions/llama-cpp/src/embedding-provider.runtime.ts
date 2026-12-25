import {
  getEmbeddingProvider,
  type AcquireConfiguredProviderLocalService,
  type EmbeddingProvider,
  type EmbeddingProviderCreateOptions,
  type EmbeddingProviderCreateResult,
  type EmbeddingProviderIndexIdentity,
} from "openclaw/plugin-sdk/embedding-providers";
import { sanitizeAndNormalizeEmbedding } from "openclaw/plugin-sdk/memory-core-host-engine-embeddings";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import {
  DEFAULT_LLAMA_CPP_EMBEDDING_CONTEXT_SIZE,
  DEFAULT_LLAMA_CPP_EMBEDDING_MODEL,
  DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_ID,
  LEGACY_LLAMA_CPP_EMBEDDING_MODEL,
  LLAMA_CPP_HF_PREFIX,
  LLAMA_CPP_PROVIDER_ID,
  resolveLlamaCppModelCacheDir,
} from "./defaults.js";
import { sha256File } from "./llama-server-install.js";
import { resolveManagedLlamaCppProviderConfig } from "./managed-provider-config.js";
import { inspectLlamaServerRuntime } from "./managed-server-inspection.js";
import {
  ensureLlamaCppModel,
  prepareManagedLlamaServer,
  resolveKnownLlamaCppModelArtifact,
  reconcileManagedLlamaServer as reconcileLocalService,
  resolveLlamaCppPresetPath,
} from "./managed-server.js";
import { resolveLlamaCppMediaModels } from "./media-config.js";
import { formatLlamaServerRuntimeError } from "./runtime-error.js";

const LOCAL_EMBEDDING_RUNTIME_FACTS = Symbol.for("openclaw.localEmbeddingRuntimeFacts");

function resolveProviderPort(provider: ModelProviderConfig): number {
  const port = Number(new URL(provider.baseUrl ?? "").port);
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error("Managed llama.cpp provider baseUrl must include a loopback port.");
  }
  return port;
}

function huggingFaceFile(source: string): string {
  return source.replace(LLAMA_CPP_HF_PREFIX, "").replace(/#main$/u, "");
}

async function prepareEmbeddingServer(
  options: EmbeddingProviderCreateOptions,
  embeddingSource: string,
  canonicalSource: string,
) {
  const provider = resolveManagedLlamaCppProviderConfig(options.config);
  const preset = resolveLlamaCppPresetPath(provider.localService);
  if (!preset && !options.local?.modelPath?.trim()) {
    throw new Error(
      "Direct-model llama.cpp services require memory.search.local.modelPath to identify the model actually loaded by the service. Set it to that model, or rerun managed llama.cpp setup before using the default embedding model.",
    );
  }
  const mediaModels = resolveLlamaCppMediaModels(provider);
  const cacheDir = resolveLlamaCppModelCacheDir(provider);
  const embeddingModelPath = await ensureLlamaCppModel({
    source: embeddingSource,
    cacheDir,
    download: true,
  });
  const huggingFace = LLAMA_CPP_HF_PREFIX.test(embeddingSource);
  const immutable = huggingFace && /#[a-f\d]{40}$/iu.test(embeddingSource);
  const builtInSource = [
    DEFAULT_LLAMA_CPP_EMBEDDING_MODEL,
    LEGACY_LLAMA_CPP_EMBEDDING_MODEL.source,
  ].find((source) => huggingFace && huggingFaceFile(source) === huggingFaceFile(embeddingSource));
  const pin = resolveKnownLlamaCppModelArtifact(builtInSource ?? canonicalSource)?.expectedSha256;
  const sha256 = preset && (pin || !immutable) ? await sha256File(embeddingModelPath) : undefined;
  const server = await prepareManagedLlamaServer({
    chatModel: { mode: "preserve" },
    configuredChatModelIds: provider.models.map((model) => model.id),
    ...(mediaModels ? { mediaModels: [] } : {}),
    embeddingModelPath,
    embeddingSha256: sha256,
    port: resolveProviderPort(provider),
    reconcileBaseUrl: provider.baseUrl,
    localService: provider.localService,
  });
  return { sha256: sha256 === pin ? undefined : sha256, changed: server.embeddingWeightsChanged };
}

export async function createLlamaCppEmbeddingProvider(
  options: EmbeddingProviderCreateOptions,
  embeddingSource: string,
  identity: EmbeddingProviderIndexIdentity,
): Promise<EmbeddingProviderCreateResult> {
  if (
    options.dimensions !== undefined &&
    (!Number.isInteger(options.dimensions) || options.dimensions <= 0)
  ) {
    throw new Error("Local embeddings dimensions must be a positive integer.");
  }
  const weights = await prepareEmbeddingServer(options, embeddingSource, identity.model);
  const genericAdapter = getEmbeddingProvider("openai-compatible", options.config);
  if (!genericAdapter) {
    throw new Error("OpenAI-compatible embedding transport is unavailable.");
  }
  const acquireLocalService = options.acquireLocalService;
  const result = await genericAdapter.create({
    ...options,
    provider: LLAMA_CPP_PROVIDER_ID,
    model: DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_ID,
    remote: undefined,
    dimensions: undefined,
    ...(acquireLocalService
      ? {
          acquireLocalService: (
            ...[target, signal]: Parameters<AcquireConfiguredProviderLocalService>
          ) =>
            acquireLocalService(
              {
                ...target,
                reconcile: weights.changed
                  ? (ctx) => reconcileLocalService(ctx, weights.changed)
                  : reconcileLocalService,
              },
              signal,
            ),
        }
      : {}),
  });
  if (!result.provider) {
    return result;
  }
  const provider = result.provider;
  const canonicalModel = identity.model;
  const baseUrl = resolveManagedLlamaCppProviderConfig(options.config).baseUrl ?? "";
  const dimensions = options.dimensions;
  const normalize = (vector: number[]): number[] => {
    if (dimensions !== undefined && vector.length < dimensions) {
      throw Object.assign(
        new Error(
          `Local embeddings expected ${dimensions} dimensions, got ${vector.length}; reduce or remove memory.search.outputDimensionality or request dimensions.`,
        ),
        {
          code: "INVALID_EMBEDDING_RESPONSE",
          expectedDimensions: dimensions,
          actualDimensions: vector.length,
        },
      );
    }
    return sanitizeAndNormalizeEmbedding(
      dimensions === undefined ? vector : vector.slice(0, dimensions),
    );
  };
  let runtimeFacts: Awaited<ReturnType<typeof inspectLlamaServerRuntime>> | undefined;
  const refreshFacts = async (loadError?: string) => {
    runtimeFacts = await inspectLlamaServerRuntime({
      baseUrl,
      modelId: DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_ID,
      loadError,
    });
  };
  const withFacts = async <T>(operation: () => Promise<T>): Promise<T> => {
    weights.changed?.throwIfAborted();
    try {
      const value = await operation();
      await refreshFacts();
      return value;
    } catch (error) {
      const failure = formatLlamaServerRuntimeError(error);
      await refreshFacts(failure.message);
      throw failure;
    } finally {
      weights.changed?.throwIfAborted();
    }
  };
  const wrapped: EmbeddingProvider = {
    id: "local",
    model: canonicalModel,
    weightsSha256: weights.sha256,
    weightsChanged: weights.changed,
    dimensions,
    maxInputTokens: provider.maxInputTokens ?? DEFAULT_LLAMA_CPP_EMBEDDING_CONTEXT_SIZE - 4,
    embed: (input, callOptions) =>
      withFacts(async () => normalize(await provider.embed(input, callOptions))),
    embedBatch: (inputs, callOptions) =>
      withFacts(async () => (await provider.embedBatch(inputs, callOptions)).map(normalize)),
    close: provider.close,
  };
  Object.defineProperty(wrapped, LOCAL_EMBEDDING_RUNTIME_FACTS, {
    enumerable: false,
    value: () => runtimeFacts,
  });
  return {
    provider: wrapped,
    runtime: {
      id: "local",
      inlineQueryTimeoutMs: 5 * 60_000,
      inlineBatchTimeoutMs: 10 * 60_000,
      inlineIndexConcurrency: 1,
      cacheKeyData: identity.cacheKeyData,
      ...((identity.aliases?.length ?? 0) > 0 ? { indexIdentityAliases: identity.aliases } : {}),
    },
  };
}
