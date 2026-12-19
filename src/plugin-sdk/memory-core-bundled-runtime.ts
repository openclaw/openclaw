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

type MemoryCoreRuntime = typeof import("../../extensions/memory-core/runtime-api.js");
type RuntimeFacadeModule = Pick<
  MemoryCoreRuntime,
  "listMemorySessionCorpusEntries" | "readMemorySessionSource"
> & {
  createEmbeddingProvider: (
    options: Omit<MemoryEmbeddingProviderCreateOptions, "dimensions"> & {
      provider: string;
      fallback: string;
      outputDimensionality?: number;
    },
  ) => Promise<EmbeddingProviderResult>;
};
type MemoryCoreApi = typeof import("../../extensions/memory-core/api.js");
type ApiFacadeModule = Pick<MemoryCoreApi, "filterMemorySearchHitsBySessionVisibility"> & {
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

export const createEmbeddingProvider: RuntimeFacadeModule["createEmbeddingProvider"] = (
  options,
) => {
  const createOptions = {
    ...options,
    acquireLocalService,
  };
  return loadRuntimeFacadeModule().createEmbeddingProvider(createOptions);
};

export const listMemorySessionCorpusEntries: RuntimeFacadeModule["listMemorySessionCorpusEntries"] =
  (params) => loadRuntimeFacadeModule().listMemorySessionCorpusEntries(params);
export const readMemorySessionSource: RuntimeFacadeModule["readMemorySessionSource"] = (
  entry,
  onPage,
) => loadRuntimeFacadeModule().readMemorySessionSource(entry, onPage);
export const filterMemorySearchHitsBySessionVisibility: ApiFacadeModule["filterMemorySearchHitsBySessionVisibility"] =
  (params) => loadApiFacadeModule().filterMemorySearchHitsBySessionVisibility(params);
