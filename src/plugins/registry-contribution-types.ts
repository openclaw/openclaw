import type { SessionDiscussionInfo } from "../../packages/gateway-protocol/src/schema/session-discussion.js";
import type {
  MemoryCliSearchParams,
  MemorySearchManager,
} from "../../packages/memory-host-sdk/src/host/search-manager.types.js";
import type { ConversationRecallContext } from "../agents/conversation-recall.types.js";
import type { MemoryCitationsMode } from "../config/types.memory.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ContextEngine } from "../context-engine/types.js";
import type {
  LegacyMemoryReadResult,
  MemoryCliSearchResult,
  MemoryOriginClass,
  MemoryReadResult,
  MemorySearchResult,
} from "../memory-host-sdk/host/types.js";
import type {
  EmbeddingProviderAdapter,
  EmbeddingProviderCreateOptions,
  EmbeddingProviderCreateResult,
} from "./embedding-provider-types.js";
import type { MemoryEmbeddingProviderRuntime } from "./memory-embedding-providers.js";
import type {
  MemoryProviderOpenParams,
  MemoryProviderOpenResult,
} from "./memory-provider-types.js";

export type ContextEngineFactoryContext = {
  config?: OpenClawConfig;
  agentDir?: string;
  workspaceDir?: string;
};
export type ContextEngineFactory = (
  ctx: ContextEngineFactoryContext,
) => ContextEngine | Promise<ContextEngine>;
export type ContextEngineRegistrationLifecycle = "runtime" | "readOnlyDiscovery";
export type ContextEngineRegistration = {
  factory: ContextEngineFactory;
  owner: string;
  lifecycle: ContextEngineRegistrationLifecycle;
};

export type MemoryEmbeddingProviderCreateOptions = Omit<EmbeddingProviderCreateOptions, "local"> & {
  fallback?: string;
  local?: NonNullable<EmbeddingProviderCreateOptions["local"]> & {
    contextSize?: number | "auto";
  };
};

export type MemoryEmbeddingProviderCreateResult = Omit<EmbeddingProviderCreateResult, "runtime"> & {
  runtime?: MemoryEmbeddingProviderRuntime;
};

export type MemoryEmbeddingProviderAdapter = Omit<EmbeddingProviderAdapter, "create"> & {
  autoSelectPriority?: number;
  allowExplicitWhenConfiguredAuto?: boolean;
  /**
   * @deprecated Use `mediaModalities`. A true answer still means image and audio, for
   * published ClawHub embedding plugins that predate it. Remove once they declare
   * `mediaModalities`.
   */
  supportsMultimodalEmbeddings?: (params: { model: string }) => boolean;
  create: (
    options: MemoryEmbeddingProviderCreateOptions,
  ) => Promise<MemoryEmbeddingProviderCreateResult>;
  shouldContinueAutoSelection?: (err: unknown) => boolean;
};

export type MemoryPromptSectionParams = {
  availableTools: Set<string>;
  citationsMode?: MemoryCitationsMode;
  agentId?: string;
  agentSessionKey?: string;
  sandboxed?: boolean;
  projectKey?: string;
};

export type MemoryPromptSectionBuilder = (params: MemoryPromptSectionParams) => string[];

export type MemoryPromptSectionPreparer = (
  params: MemoryPromptSectionParams,
) => Promise<readonly string[]>;

export type PreparedMemoryPromptSection = Readonly<{
  context: Readonly<{
    availableTools: readonly string[];
    citationsMode?: MemoryCitationsMode;
    agentId?: string;
    agentSessionKey?: string;
    sandboxed: boolean;
    projectKey?: string;
  }>;
  lines: readonly string[];
}>;

export type MemoryCorpusSearchResult = {
  corpus: string;
  path: string;
  title?: string;
  kind?: string;
  score: number;
  snippet: string;
  id?: string;
  startLine?: number;
  endLine?: number;
  citation?: string;
  source?: string;
  provenanceLabel?: string;
  sourceType?: string;
  sourcePath?: string;
  updatedAt?: string;
};

type MemoryCorpusGetResult = {
  corpus: string;
  path: string;
  title?: string;
  kind?: string;
  content: string;
  fromLine: number;
  lineCount: number;
  id?: string;
  provenanceLabel?: string;
  sourceType?: string;
  sourcePath?: string;
  updatedAt?: string;
};

export type MemoryCorpusSupplement = {
  search(params: {
    query: string;
    maxResults?: number;
    agentId?: string;
    agentSessionKey?: string;
    sandboxed?: boolean;
  }): Promise<MemoryCorpusSearchResult[]>;
  get(params: {
    lookup: string;
    fromLine?: number;
    lineCount?: number;
    agentId?: string;
    agentSessionKey?: string;
    sandboxed?: boolean;
  }): Promise<MemoryCorpusGetResult | null>;
};

export type MemoryCorpusSupplementRegistration = {
  pluginId: string;
  supplement: MemoryCorpusSupplement;
};

export type MemoryTranscriptReader = {
  agentIds: "all" | readonly string[];
};

export type MemoryTranscriptReaderRegistration = {
  pluginId: string;
  reader: MemoryTranscriptReader;
};

export type MemoryPromptSupplementRegistration = {
  pluginId: string;
  builder: MemoryPromptSectionBuilder;
};

export type MemoryPromptPreparationRegistration = {
  pluginId: string;
  prepare: MemoryPromptSectionPreparer;
};

export type MemoryFlushPlan = {
  softThresholdTokens: number;
  forceFlushTranscriptBytes: number;
  reserveTokensFloor: number;
  prompt: string;
  systemPrompt: string;
  relativePath: string;
};

type MemoryFlushPlanTiming = Pick<
  MemoryFlushPlan,
  "softThresholdTokens" | "forceFlushTranscriptBytes" | "reserveTokensFloor"
>;

export type MemoryFlushFilePlanDraft = Omit<MemoryFlushPlan, keyof MemoryFlushPlanTiming> &
  Partial<MemoryFlushPlanTiming> & { persistenceToolNames?: never; lookupToolNames?: never };

export type MemoryFlushToolsPlan = Partial<MemoryFlushPlanTiming> & {
  prompt: string;
  systemPrompt: string;
  relativePath?: never;
  persistenceToolNames: readonly string[];
  lookupToolNames?: readonly string[];
};

type MemoryFlushPlanResolverParams = {
  cfg?: OpenClawConfig;
  nowMs?: number;
  contextWindowTokens?: number;
};

export type MemoryFlushPlanResolver = (
  params: MemoryFlushPlanResolverParams,
) => MemoryFlushPlan | null;

export type MemoryProviderFlushPlanResolver = (
  params: MemoryFlushPlanResolverParams,
) => MemoryFlushFilePlanDraft | MemoryFlushToolsPlan | null;

export type RegisteredMemorySearchManager = Omit<MemorySearchManager, "readFile"> & {
  readFile(
    params: Parameters<MemorySearchManager["readFile"]>[0],
  ): Promise<LegacyMemoryReadResult | MemoryReadResult>;
};

type MemoryRuntimeBackendConfig = { backend: "builtin" };

export type MemoryPluginRuntime = {
  searchForCli?(params: MemoryCliSearchParams): Promise<MemoryCliSearchResult>;
  getMemorySearchManager(params: {
    cfg: OpenClawConfig;
    agentId: string;
    purpose?: "default" | "status" | "cli";
    inspectSources?: boolean;
  }): Promise<{
    manager: RegisteredMemorySearchManager | null;
    debug?: {
      backend?: "builtin";
      purpose?: "default" | "status" | "cli";
      managerMs?: number;
    };
    error?: string;
  }>;
  resolveMemoryBackendConfig(params: {
    cfg: OpenClawConfig;
    agentId: string;
  }): MemoryRuntimeBackendConfig;
  authorizeSearchHits?(params: {
    cfg: OpenClawConfig;
    agentId: string;
    requesterSessionKey: string | undefined;
    sandboxed: boolean;
    hits: MemorySearchResult[];
    trustedAgentScope?: boolean;
    conversationRecall?: ConversationRecallContext;
  }): Promise<MemorySearchResult[]>;
  /** @deprecated Unused: OpenClaw no longer classifies workspace memory files. */
  supportsWorkspaceMemoryReadSources?: true;
  /** @deprecated Unused: OpenClaw no longer classifies workspace memory files. */
  classifyWorkspaceMemoryPaths?(params: {
    cfg: OpenClawConfig;
    agentId: string;
    workspaceDir: string;
    relativePaths: string[];
    readSources?: readonly { relativePath: string; canonicalRelativePath?: string }[];
  }): Promise<Array<{ relativePath: string; originClass: MemoryOriginClass }>>;
  prepareReload?(change: {
    retireRuntime: boolean;
    retiringEmbeddingProviders: readonly MemoryEmbeddingProviderAdapter[];
  }): {
    drain(): Promise<void | { errors: readonly unknown[] }>;
    resume(): void;
  };
  closeMemorySearchManager?(params: { cfg: OpenClawConfig; agentId: string }): Promise<void>;
  closeAllMemorySearchManagers?(): Promise<void>;
};

export type MemoryProviderRuntime = Pick<
  MemoryPluginRuntime,
  "prepareReload" | "closeMemorySearchManager" | "closeAllMemorySearchManagers"
> & {
  open(params: MemoryProviderOpenParams): Promise<MemoryProviderOpenResult>;
};

type MemoryPluginPublicArtifactContentType = "markdown" | "json" | "text";

export type MemoryPluginPublicArtifact = {
  kind: string;
  workspaceDir: string;
  relativePath: string;
  absolutePath: string;
  agentIds: string[];
  contentType: MemoryPluginPublicArtifactContentType;
};

export type MemoryPluginPublicArtifactsProvider = {
  listArtifacts(params: { cfg: OpenClawConfig }): Promise<MemoryPluginPublicArtifact[]>;
};

export type MemoryPluginCapability = {
  promptBuilder?: MemoryPromptSectionBuilder;
  workspacePromptBuilder?: MemoryPromptSectionBuilder;
  flushPlanResolver?: MemoryFlushPlanResolver;
  providerFlushPlanResolver?: MemoryProviderFlushPlanResolver;
  runtime?: MemoryPluginRuntime;
  providerRuntime?: MemoryProviderRuntime;
  publicArtifacts?: MemoryPluginPublicArtifactsProvider;
  recallToolNames?: readonly string[];
  deterministicRecallToolName?: string;
  supportsPrivateTranscriptRecall?: boolean;
};

export type LearnMedium = "skills" | "memory";

type LearnGuidance = {
  lines: readonly string[];
  appendix?: readonly string[];
};

type LearnSubcommandContext = {
  args: string;
  config: OpenClawConfig;
  agentId: string;
  sessionKey?: string;
  assertOwnerCurrent?: () => void;
};

type LearnSubcommandResult = { text: string } | { prompt: string };

export type LearnSubcommand = {
  name: string;
  matchArgs?: (args: string) => boolean;
  direct?: boolean;
  handle: (
    context: LearnSubcommandContext,
  ) => LearnSubcommandResult | Promise<LearnSubcommandResult>;
};

export type LearnContribution = {
  medium: LearnMedium;
  toolNames: readonly string[];
  requiredToolNames?: readonly string[];
  buildGuidance: (params: {
    availableTools: Set<string>;
    media: ReadonlySet<LearnMedium>;
  }) => LearnGuidance;
  subcommands?: readonly LearnSubcommand[];
  unavailableText?: string;
};

export type LearnContributionRegistration = {
  pluginId: string;
  contribution: LearnContribution;
};

export type MemoryBackendRegistration = {
  pluginId: string;
  pluginName?: string;
  providerRuntime: MemoryProviderRuntime;
  adapter?: "native" | "legacy";
  instanceOwner?: object;
};

export type MemoryPluginCapabilityRegistration = {
  pluginId: string;
  capability: MemoryPluginCapability;
  memorySlotSelected?: boolean;
};

export type {
  SessionDiscussionInfo,
  SessionDiscussionState,
} from "../../packages/gateway-protocol/src/schema/session-discussion.js";

export type SessionDiscussionProvider = {
  id: string;
  info(params: { sessionKey: string; agentId: string }): Promise<SessionDiscussionInfo>;
  open(params: { sessionKey: string; agentId: string }): Promise<SessionDiscussionInfo>;
};

export type ResolvedPluginRuntimeArtifact = { source: string; rootDir: string };
