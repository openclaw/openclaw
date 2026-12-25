import { createConfiguredProviderLocalServiceAcquirer } from "../agents/provider-local-service.js";
import { getRuntimeConfig } from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { MemorySearchResult } from "../memory-host-sdk/host/types.js";
import { loadBundledPluginPublicSurfaceModuleSyncCore } from "./facade-loader.js";
import type {
  MemoryEmbeddingProvider,
  MemoryEmbeddingProviderCreateOptions,
  MemoryEmbeddingProviderRuntime,
} from "./memory-core-host-engine-embeddings.js";
import type {
  SessionEntryPage,
  SessionEntrySummary,
  SessionTranscriptCorpusEntry,
} from "./memory-core-host-engine-sessions.js";
import type { OpenClawPluginToolContext } from "./plugin-entry.js";

type EmbeddingProviderResult = {
  provider: MemoryEmbeddingProvider | null;
  requestedProvider: string;
  fallbackFrom?: string;
  fallbackReason?: string;
  providerUnavailableReason?: string;
  runtime?: MemoryEmbeddingProviderRuntime;
};

type RuntimeFacadeModule = {
  isMemorySessionSourceRemoved: (params: {
    config: OpenClawConfig;
    agentId: string;
    sourcePath: string;
  }) => Promise<boolean>;
  listMemorySessionCorpusEntries: (params: {
    config: OpenClawConfig;
    agentId: string;
    selectTargets?: (entries: SessionTranscriptCorpusEntry[]) => SessionTranscriptCorpusEntry[];
  }) => Promise<SessionTranscriptCorpusEntry[]>;
  readMemorySessionSource: (
    params: { entry: SessionTranscriptCorpusEntry; signal?: AbortSignal },
    onPage: (page: SessionEntryPage) => Promise<void>,
  ) => Promise<{ summary: SessionEntrySummary; indexable: boolean } | null>;
  createEmbeddingProvider: (
    options: Omit<MemoryEmbeddingProviderCreateOptions, "dimensions"> & {
      provider: string;
      fallback: string;
      outputDimensionality?: number;
    },
  ) => Promise<EmbeddingProviderResult>;
};
type ApiFacadeModule = {
  filterMemorySearchHitsBySessionVisibility: (params: {
    cfg: OpenClawConfig;
    agentId?: string;
    requesterSessionKey: string | undefined;
    sandboxed: boolean;
    hits: MemorySearchResult[];
    conversationRecall?: NonNullable<OpenClawPluginToolContext["conversationRecall"]>;
    trustedAgentScope?: boolean | "history" | "private";
  }) => Promise<MemorySearchResult[]>;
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
export const isMemorySessionSourceRemoved: RuntimeFacadeModule["isMemorySessionSourceRemoved"] = (
  params,
) => loadRuntimeFacadeModule().isMemorySessionSourceRemoved(params);
export const readMemorySessionSource: RuntimeFacadeModule["readMemorySessionSource"] = (
  entry,
  onPage,
) => loadRuntimeFacadeModule().readMemorySessionSource(entry, onPage);
export const filterMemorySearchHitsBySessionVisibility: ApiFacadeModule["filterMemorySearchHitsBySessionVisibility"] =
  (params) => loadApiFacadeModule().filterMemorySearchHitsBySessionVisibility(params);
