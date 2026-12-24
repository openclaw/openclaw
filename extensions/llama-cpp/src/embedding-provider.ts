import path from "node:path";
import type {
  EmbeddingProviderAdapter,
  EmbeddingProviderCreateOptions,
} from "openclaw/plugin-sdk/embedding-providers";
import {
  DEFAULT_LLAMA_CPP_EMBEDDING_MODEL,
  LLAMA_CPP_PROVIDER_ID,
  resolveLegacyLlamaCppModelCacheDir,
  resolveLlamaCppEmbeddingModel,
  resolveLlamaCppModelCacheDir,
  resolveLlamaCppPresetPath,
} from "./defaults.js";
import { embeddingMediaMimeTypes } from "./embedding-media.js";

function readIdentityLocalOptions(
  options: Pick<EmbeddingProviderCreateOptions, "config" | "local">,
) {
  const local = options.local ?? {};
  const provider = options.config.models?.providers?.[LLAMA_CPP_PROVIDER_ID];
  return provider?.localService
    ? { ...local, modelCacheDir: resolveLlamaCppModelCacheDir(provider) }
    : local;
}

function createCacheKeyData(model: string, dimensions?: number): Record<string, unknown> {
  return {
    provider: "local",
    model,
    ...(dimensions !== undefined ? { outputDimensionality: dimensions } : {}),
  };
}

function resolveModelIdentity(local: EmbeddingProviderCreateOptions["local"], dimensions?: number) {
  const embeddingModel = resolveLlamaCppEmbeddingModel(local);
  const model = embeddingModel.canonicalSource;
  const aliases = new Set<string>();
  if (embeddingModel.cacheFile) {
    aliases.add(path.resolve(embeddingModel.cacheDir, embeddingModel.cacheFile));
    aliases.add(path.resolve(resolveLegacyLlamaCppModelCacheDir(), embeddingModel.cacheFile));
    aliases.add(embeddingModel.cacheFile);
    if (embeddingModel.source !== model) {
      aliases.add(embeddingModel.source);
    }
  }
  return {
    model,
    cacheKeyData: createCacheKeyData(model, dimensions),
    aliases: [...aliases].map((alias) => ({
      model: alias,
      cacheKeyData: createCacheKeyData(alias, dimensions),
    })),
  };
}

export const llamaCppEmbeddingProviderAdapter: EmbeddingProviderAdapter = {
  id: "local",
  defaultModel: DEFAULT_LLAMA_CPP_EMBEDDING_MODEL,
  transport: "local",
  mediaMimeTypes: embeddingMediaMimeTypes,
  mediaModalities: ({ model }, selection) => {
    const service = selection?.config.models?.providers?.[LLAMA_CPP_PROVIDER_ID]?.localService;
    if (selection && (selection.allowPartial || !resolveLlamaCppPresetPath(service))) {
      return [];
    }
    const local = selection ? readIdentityLocalOptions(selection) : { modelPath: model };
    return resolveLlamaCppEmbeddingModel(local).isDefault ? ["image", "audio"] : [];
  },
  formatSetupError: (error) =>
    `Managed local embeddings are unavailable. Run \`openclaw configure\`, choose llama.cpp, and retry. ${error instanceof Error ? error.message : String(error)}`,
  resolveIndexIdentity: (options) => {
    const local = readIdentityLocalOptions(options);
    return resolveModelIdentity(local, options.dimensions);
  },
  create: async (options) => {
    const local = readIdentityLocalOptions(options);
    const { createLlamaCppEmbeddingProvider } = await import("./embedding-provider.runtime.js");
    return createLlamaCppEmbeddingProvider(
      options,
      resolveLlamaCppEmbeddingModel(local).source,
      resolveModelIdentity(local, options.dimensions),
    );
  },
};
