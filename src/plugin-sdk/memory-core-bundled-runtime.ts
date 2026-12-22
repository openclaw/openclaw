import { createConfiguredProviderLocalServiceAcquirer } from "../agents/provider-local-service.js";
import { getRuntimeConfig } from "../config/config.js";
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
  resolveEmbeddingProviderIndexIdentity: (
    options: EmbeddingProviderOptions,
  ) => { provider: Pick<MemoryEmbeddingProvider, "id" | "model"> } | undefined;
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

const acquireLocalService = createConfiguredProviderLocalServiceAcquirer(getRuntimeConfig);

export function resolveEmbeddingProviderIndexIdentity(options: EmbeddingProviderOptions) {
  return loadRuntimeFacadeModule().resolveEmbeddingProviderIndexIdentity({
    ...options,
    acquireLocalService,
  });
}

export const createEmbeddingProvider: RuntimeFacadeModule["createEmbeddingProvider"] = (
  options,
) => {
  const createOptions = {
    ...options,
    acquireLocalService,
  };
  return loadRuntimeFacadeModule().createEmbeddingProvider(createOptions);
};
