import { createHash } from "node:crypto";
import path from "node:path";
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
import { withOriginBoundLocalServiceHeaders } from "openclaw/plugin-sdk/ssrf-runtime-internal";
import {
  DEFAULT_LLAMA_CPP_EMBEDDING_CONTEXT_SIZE,
  DEFAULT_LLAMA_CPP_EMBEDDING_MODEL,
  DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_ID,
  LLAMA_CPP_EMBEDDING_MEDIA_ID,
  DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_SHA256,
  LLAMA_CPP_EMBEDDING_PROJECTOR,
  LLAMA_CPP_PROVIDER_ID,
  resolveLlamaCppModelCacheDir,
} from "./defaults.js";
import { assertManagedMediaSettings, embeddingServiceEnv } from "./embedding-media-admission.js";
import { embeddingMedia, hasInlineMedia } from "./embedding-media.runtime.js";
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

async function prepareEmbeddingServer(
  options: EmbeddingProviderCreateOptions,
  embeddingSource: string,
  canonicalSource: string,
  lifetime?: AbortSignal,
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
    ? embeddingMedia(options.mediaModalities, provider, options)
    : undefined;
  const cacheDir = resolveLlamaCppModelCacheDir(provider);
  let executable: Awaited<ReturnType<typeof resolveManagedLlamaServerExecutable>> | undefined;
  let launch: Awaited<ReturnType<typeof assertManagedMediaSettings>> | undefined;
  if (media) {
    const service = provider.localService;
    if (!service || !path.isAbsolute(service.command)) {
      throw new Error("Expected an absolute llama-server path.");
    }
    if (!preset || canonicalSource !== DEFAULT_LLAMA_CPP_EMBEDDING_MODEL) {
      throw new Error(
        "Local media embeddings require the managed loopback EmbeddingGemma 2 preset.",
      );
    }
    launch = await assertManagedMediaSettings(service, preset, cacheDir);
    executable = await resolveManagedLlamaServerExecutable({ localService: service, signal });
    const version = await runServerCommand(
      executable.command,
      ["--version"],
      signal,
      VERSION_TIMEOUT_MS,
      undefined,
      {
        cwd: service.cwd,
        env: embeddingServiceEnv(service),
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
  const launchSettings = launch?.launchSettings;
  const mediaModels = resolveLlamaCppMediaModels(provider);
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
  const projectorPin = media
    ? resolveKnownLlamaCppModelArtifact(LLAMA_CPP_EMBEDDING_PROJECTOR)?.expectedSha256
    : undefined;
  if (media && !projectorPin) {
    throw new Error("Missing verified EmbeddingGemma 2 projector identity.");
  }
  const server = await prepareManagedLlamaServer({
    executable,
    signal,
    chatModel: { mode: "preserve" },
    configuredChatModelIds: provider.models.map((model) => model.id),
    ...(mediaModels ? { mediaModels: [] } : {}),
    embeddingModelPath,
    embeddingSha256: sha256,
    embeddingLaunchSha256: launchSettings,
    embeddingListener: launch?.listener,
    embeddingMediaLifetime: lifetime,
    embeddingProjectorPath,
    embeddingProjectorSha256: projectorPin,
    port: resolveProviderPort(provider),
    reconcileBaseUrl: provider.baseUrl,
    localService: provider.localService,
  });
  const bundle = media
    ? createHash("sha256")
        .update(
          JSON.stringify([
            LLAMA_SERVER_RELEASE,
            sha256,
            projectorPin,
            launchSettings,
            server.embeddingPresetSha256,
          ]),
        )
        .digest("hex")
    : undefined;
  const service = provider.localService;
  const settings = media ? new AbortController() : undefined;
  const changed =
    settings && server.embeddingWeightsChanged
      ? AbortSignal.any([settings.signal, server.embeddingWeightsChanged])
      : (settings?.signal ?? server.embeddingWeightsChanged);
  const assertCurrent = async () => {
    changed?.throwIfAborted();
    if (settings && service && preset) {
      try {
        if (
          embeddingProjectorPath &&
          projectorPin &&
          server.embeddingWeightsChanged &&
          (await sha256File(embeddingProjectorPath, server.embeddingWeightsChanged)) !==
            projectorPin
        ) {
          throw new Error(
            "Managed embedding projector changed. Repair the projector and refresh the embedding provider.",
          );
        }
        const current = await assertManagedMediaSettings(service, preset, cacheDir);
        if (
          current.launchSettings !== launchSettings ||
          (server.embeddingPresetSha256 && current.presetSha256 !== server.embeddingPresetSha256)
        ) {
          throw new Error(
            "Managed embedding settings changed. Refresh the embedding provider before retrying.",
          );
        }
      } catch (error) {
        settings.abort(error);
        throw error;
      }
      changed?.throwIfAborted();
    }
  };
  return {
    media,
    sha256: bundle ?? (sha256 === pin ? undefined : sha256),
    changed,
    assertCurrent,
    worker: server.embeddingWeightsChanged,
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
  const lifetime = options.mediaModalities?.length ? new AbortController() : undefined;
  try {
    const weights = await prepareEmbeddingServer(
      options,
      embeddingSource,
      identity.model,
      lifetime?.signal,
    );
    const result = await createPreparedProvider(options, identity, weights);
    if (lifetime && result.provider) {
      const provider = result.provider;
      const close = provider.close?.bind(provider);
      provider.close = async () => {
        lifetime.abort();
        await close?.();
      };
    } else {
      lifetime?.abort();
    }
    return result;
  } catch (error) {
    lifetime?.abort();
    throw error;
  }
}

async function createPreparedProvider(
  options: EmbeddingProviderCreateOptions,
  identity: EmbeddingProviderIndexIdentity,
  weights: Awaited<ReturnType<typeof prepareEmbeddingServer>>,
): Promise<EmbeddingProviderCreateResult> {
  const genericAdapter = getEmbeddingProvider("openai-compatible", options.config);
  if (!genericAdapter) {
    throw new Error("OpenAI-compatible embedding transport is unavailable.");
  }
  const configured = resolveManagedLlamaCppProviderConfig(options.config);
  const configuredOrigin = new URL(configured.baseUrl).origin;
  const acquireLocalService = options.acquireLocalService;
  const acquire: AcquireConfiguredProviderLocalService | undefined = acquireLocalService
    ? (target, signal) => {
        const { baseUrl } = target;
        const headers = new Headers(target.headers);
        const authorization = headers.get("authorization");
        const apiKey = headers.get("x-api-key");
        const configuredHeaders = new Headers();
        if (new URL(baseUrl).origin === configuredOrigin) {
          for (const [name, value] of Object.entries(configured.headers ?? {})) {
            const key = name.trim().toLowerCase();
            if (key && typeof value === "string" && headers.get(key) === value.trim()) {
              configuredHeaders.set(key, value);
            }
          }
        }
        return acquireLocalService(
          {
            ...(weights.media ? withOriginBoundLocalServiceHeaders(target) : target),
            reconcile:
              weights.changed || authorization || apiKey || [...configuredHeaders].length
                ? (ctx) =>
                    reconcileLocalService(
                      {
                        baseUrl,
                        signal: ctx.signal,
                        authorization,
                        apiKey,
                        configuredHeaders: Object.fromEntries(configuredHeaders),
                      },
                      weights.worker,
                    )
                : reconcileLocalService,
          },
          signal,
        );
      }
    : undefined;
  const result = await genericAdapter.create({
    ...options,
    provider: LLAMA_CPP_PROVIDER_ID,
    model: DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_ID,
    remote: await weights.media?.textAuthorization(options.signal),
    mediaModalities: undefined,
    dimensions: undefined,
    acquireLocalService: acquire,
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
  const refreshFacts = async (modelId: string, loadError?: string) => {
    runtimeFacts = await inspectLlamaServerRuntime({
      baseUrl,
      modelId,
      loadError,
    });
  };
  const withFacts = async <T>(
    media: typeof weights.media,
    operation: () => Promise<T>,
  ): Promise<T> => {
    const modelId = media ? LLAMA_CPP_EMBEDDING_MEDIA_ID : DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_ID;
    await weights.assertCurrent();
    try {
      const value = await operation();
      await refreshFacts(modelId);
      return value;
    } catch (error) {
      const failure = formatLlamaServerRuntimeError(error);
      await refreshFacts(modelId, failure.message);
      throw failure;
    } finally {
      await weights.assertCurrent();
    }
  };
  const wrapped: EmbeddingProvider = {
    id: "local",
    model: canonicalModel,
    weightsSha256: weights.sha256,
    weightsChanged: weights.changed,
    dimensions,
    maxInputTokens: provider.maxInputTokens ?? DEFAULT_LLAMA_CPP_EMBEDDING_CONTEXT_SIZE - 4,
    embed: (input, callOptions) => {
      const media = weights.media && hasInlineMedia(input) ? weights.media : undefined;
      return withFacts(media, async () => {
        if (!media) {
          return normalize(await provider.embed(input, callOptions));
        }
        const [vector] = await media.embedBatch([input], callOptions, acquire);
        if (!vector) {
          throw new Error("Missing llama.cpp media embedding.");
        }
        return normalize(vector);
      });
    },
    embedBatch: (inputs, callOptions) => {
      const media = weights.media && inputs.some(hasInlineMedia) ? weights.media : undefined;
      return withFacts(media, async () =>
        (media
          ? await media.embedBatch(inputs, callOptions, acquire)
          : await provider.embedBatch(inputs, callOptions)
        ).map(normalize),
      );
    },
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
