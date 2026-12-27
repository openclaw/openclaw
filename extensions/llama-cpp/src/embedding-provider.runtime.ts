import path from "node:path";
import {
  getEmbeddingProvider,
  type EmbeddingInput,
  type EmbeddingMediaModality,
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
  DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_SHA256,
  LLAMA_CPP_EMBEDDING_MEDIA_ID,
  LLAMA_CPP_EMBEDDING_PROJECTOR,
  LLAMA_CPP_PROVIDER_ID,
  resolveLlamaCppModelCacheDir,
} from "./defaults.js";
import { audioFormats, embeddingMediaMimeTypes } from "./embedding-media.js";
import { LLAMA_SERVER_RELEASE } from "./llama-server-assets.js";
import {
  runServerCommand,
  VERSION_TIMEOUT_MS,
  sha256File,
  validateServerVersionOutput,
} from "./llama-server-install.js";
import { resolveManagedLlamaCppProviderConfig } from "./managed-provider-config.js";
import { inspectLlamaServerRuntime } from "./managed-server-inspection.js";
import {
  ensureLlamaCppModel,
  isPinnedHuggingFaceFile,
  prepareManagedLlamaServer,
  resolveKnownLlamaCppModelArtifact,
  resolveManagedLlamaServerExecutable,
  reconcileManagedLlamaServer as reconcileLocalService,
  resolveLlamaCppPresetPath,
} from "./managed-server.js";
import { isManagedLlamaCppMediaProvider, resolveLlamaCppMediaModels } from "./media-config.js";
import { formatLlamaServerRuntimeError } from "./runtime-error.js";

const LOCAL_EMBEDDING_RUNTIME_FACTS = Symbol.for("openclaw.localEmbeddingRuntimeFacts");

function embeddingMedia(
  modalities: readonly EmbeddingMediaModality[],
  provider: ModelProviderConfig,
) {
  const origin = new URL(provider.baseUrl).origin;
  const assertDirectLoopback = (url: string) => {
    if (!isManagedLlamaCppMediaProvider(provider) || new URL(url).origin !== origin) {
      throw new Error(
        "Local media embeddings require a direct loopback llama.cpp server. Remove any explicit provider proxy and add the server address to NO_PROXY when using an environment proxy.",
      );
    }
  };
  assertDirectLoopback(provider.baseUrl);
  const mimeTypes = embeddingMediaMimeTypes(modalities);
  const serialize = (input: Exclude<EmbeddingInput, string>) => ({
    content: input.parts?.map((part) => {
      if (part.type === "text") {
        return part;
      }
      if (!mimeTypes.includes(part.mimeType)) {
        throw new Error("Unsupported or disabled llama.cpp embedding media type.");
      }
      const format = audioFormats.get(part.mimeType);
      return format
        ? { type: "input_audio", input_audio: { data: part.data, format } }
        : { type: "image_url", image_url: { url: `data:${part.mimeType};base64,${part.data}` } };
    }),
  });
  return { model: LLAMA_CPP_EMBEDDING_MEDIA_ID, mimeTypes, serialize, assertDirectLoopback };
}

function resolveProviderPort(provider: ModelProviderConfig): number {
  const port = Number(new URL(provider.baseUrl ?? "").port);
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error("Managed llama.cpp provider baseUrl must include a loopback port.");
  }
  return port;
}

async function prepareEmbeddingServer(
  options: EmbeddingProviderCreateOptions,
  embeddingSource: string,
  canonicalSource: string,
) {
  const { signal } = options;
  const provider = resolveManagedLlamaCppProviderConfig(options.config);
  const preset = resolveLlamaCppPresetPath(provider.localService);
  if (!preset && !options.local?.modelPath?.trim()) {
    throw new Error(
      "Direct-model llama.cpp services require memory.search.local.modelPath to identify the model actually loaded by the service. Set it to that model, or rerun managed llama.cpp setup before using the default embedding model.",
    );
  }
  const media = options.mediaModalities?.length
    ? embeddingMedia(options.mediaModalities, provider)
    : undefined;
  if (media && (!preset || canonicalSource !== DEFAULT_LLAMA_CPP_EMBEDDING_MODEL)) {
    throw new Error("Local media embeddings require the managed loopback EmbeddingGemma 2 preset.");
  }
  let executable: Awaited<ReturnType<typeof resolveManagedLlamaServerExecutable>> | undefined;
  if (media) {
    const service = provider.localService;
    if (!service || !path.isAbsolute(service.command)) {
      throw new Error("Expected an absolute llama-server path.");
    }
    executable = await resolveManagedLlamaServerExecutable({ localService: service, signal });
    const version = await runServerCommand(
      executable.command,
      ["--version"],
      signal,
      VERSION_TIMEOUT_MS,
      undefined,
      {
        cwd: service.cwd,
        env: { ...process.env, ...service.env },
        killSignal: "SIGKILL",
      },
    );
    try {
      validateServerVersionOutput(executable.command, version);
    } catch (cause) {
      throw Object.assign(
        new Error(
          `Local media embeddings require the managed llama-server ${LLAMA_SERVER_RELEASE} build. Run \`openclaw models auth login --provider llama-cpp --method local\` and retry.`,
          { cause },
        ),
        { code: "UNSUPPORTED_EMBEDDING_MEDIA" },
      );
    }
  }
  const mediaModels = resolveLlamaCppMediaModels(provider);
  const cacheDir = resolveLlamaCppModelCacheDir(provider);
  const embeddingModelPath = await ensureLlamaCppModel({
    source: embeddingSource,
    signal,
    cacheDir,
    download: true,
    refreshChanged: true,
  });
  const pin = resolveKnownLlamaCppModelArtifact(canonicalSource)?.expectedSha256;
  const sha256 =
    preset && (pin || !isPinnedHuggingFaceFile(embeddingSource))
      ? await sha256File(embeddingModelPath, signal)
      : undefined;
  if (media && sha256 !== DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_SHA256) {
    throw Object.assign(
      new Error("Local media embeddings require the verified EmbeddingGemma 2 Q8_0 weights."),
      { code: "UNSUPPORTED_EMBEDDING_MEDIA" },
    );
  }
  const embeddingProjectorPath = media
    ? await ensureLlamaCppModel({
        source: LLAMA_CPP_EMBEDDING_PROJECTOR,
        signal,
        cacheDir,
        download: true,
      })
    : undefined;
  const server = await prepareManagedLlamaServer({
    executable,
    signal,
    chatModel: { mode: "preserve" },
    configuredChatModelIds: provider.models.map((model) => model.id),
    ...(mediaModels ? { mediaModels: [] } : {}),
    embeddingModelPath,
    embeddingSha256: sha256,
    embeddingProjectorPath,
    port: resolveProviderPort(provider),
    reconcileBaseUrl: provider.baseUrl,
    localService: provider.localService,
  });
  return {
    media,
    sha256: sha256 === pin ? undefined : sha256,
    changed: server.embeddingWeightsChanged,
  };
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
    openAICompatibleMedia: weights.media,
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
      ...(weights.media
        ? { inlineMedia: { mimeTypes: weights.media.mimeTypes, preservesTextEmbeddings: true } }
        : {}),
      cacheKeyData: identity.cacheKeyData,
      ...((identity.aliases?.length ?? 0) > 0 ? { indexIdentityAliases: identity.aliases } : {}),
    },
  };
}
