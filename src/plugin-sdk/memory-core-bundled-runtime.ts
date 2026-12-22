import { createConfiguredProviderLocalServiceAcquirer } from "../agents/provider-local-service.js";
import { readRuntimeConfig } from "../config/runtime-snapshot.js";
import {
  getMemoryEmbeddingProvider,
  prepareMemoryEmbeddingProvider,
} from "../plugins/memory-embedding-provider-runtime.js";
import { loadBundledPluginPublicSurfaceModuleSyncCore } from "./facade-loader.js";
import type {
  MemoryEmbeddingProvider,
  MemoryEmbeddingProviderCreateOptions,
  MemoryEmbeddingProviderRuntime,
} from "./memory-core-host-engine-embeddings.js";

type EmbeddingProviderResult = {
  provider: MemoryEmbeddingProvider | null;
  requestedProvider: string;
  fallbackFrom?: string;
  fallbackReason?: string;
  providerUnavailableReason?: string;
  runtime?: MemoryEmbeddingProviderRuntime;
};

type EmbeddingProviderOptions = Omit<MemoryEmbeddingProviderCreateOptions, "dimensions"> & {
  provider: string;
  fallback: string;
  outputDimensionality?: number;
};
type RuntimeFacadeModule = {
  createEmbeddingProvider: (options: EmbeddingProviderOptions) => Promise<EmbeddingProviderResult>;
};
type ApiFacadeModule = {
  MISSING_LOCAL_MEMORY_EMBEDDING_PROVIDER_MESSAGE: string;
};

type FacadeModules = {
  "api.js": ApiFacadeModule;
  "runtime-api.js": RuntimeFacadeModule;
};

function loadFacadeModule<Artifact extends keyof FacadeModules>(
  artifactBasename: Artifact,
): FacadeModules[Artifact] {
  const module = loadBundledPluginPublicSurfaceModuleSyncCore<FacadeModules[Artifact]>({
    dirName: "memory-core",
    artifactBasename,
  });
  return module;
}

const loadApiFacadeModule = () => loadFacadeModule("api.js");
const loadRuntimeFacadeModule = () => loadFacadeModule("runtime-api.js");

export function getMissingLocalMemoryEmbeddingProviderMessage(): string {
  return loadApiFacadeModule().MISSING_LOCAL_MEMORY_EMBEDDING_PROVIDER_MESSAGE;
}

const acquireLocalService = createConfiguredProviderLocalServiceAcquirer(readRuntimeConfig);

export function resolveEmbeddingProviderIndexIdentity(
  options: Omit<EmbeddingProviderOptions, "outputDimensionality"> & { fallback: "none" },
) {
  const adapter = getMemoryEmbeddingProvider(options.provider, options.config);
  if (!adapter) {
    return undefined;
  }
  const prepared = prepareMemoryEmbeddingProvider(adapter, { ...options, acquireLocalService });
  return {
    provider: prepared.resolveIndexIdentity().provider,
    create: async () => ({ ...(await prepared.create()), requestedProvider: options.provider }),
  };
}

type Selection = NonNullable<ReturnType<typeof resolveEmbeddingProviderIndexIdentity>>;

export function createEmbeddingProvider(
  options: EmbeddingProviderOptions & { selection?: Selection },
): Promise<EmbeddingProviderResult> {
  if (options.selection) {
    return options.selection.create();
  }
  const createOptions = {
    ...options,
    acquireLocalService,
  };
  return loadRuntimeFacadeModule().createEmbeddingProvider(createOptions);
}
