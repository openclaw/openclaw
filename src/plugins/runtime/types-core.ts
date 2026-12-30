import type { AcquireConfiguredProviderLocalService } from "../../agents/provider-local-service-target.js";
import type { CreateChannelIngressDrainOptions } from "../../channels/message/ingress-drain.js";
import type { CreateChannelIngressQueueOptions } from "../../channels/message/ingress-queue.types.js";
import type { ConfigMutationBase } from "../../config/mutation-types.js";
import type { SessionPluginJsonValue } from "../../config/sessions/types.js";
import type { LogLevel } from "../../logging/levels.js";
import type { MediaUnderstandingRuntime } from "../../media-understanding/runtime-types.js";
import type { OpenAsyncKeyedStoreOptions } from "../../plugin-state/plugin-state-store.types.js";
import type { LlmCompleteParams, LlmCompleteResult } from "./runtime-llm.types.js";

type TtsRuntimeApi = typeof import("../../tts/runtime-api.js");
type RuntimeWriteConfigOptions = {
  assertCurrent?: () => void;
  envSnapshotForRestore?: Record<string, string | undefined>;
  expectedConfigPath?: string;
  unsetPaths?: string[][];
};

type DeepReadonly<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends readonly (infer U)[]
    ? ReadonlyArray<DeepReadonly<U>>
    : T extends object
      ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
      : T;

type RuntimeConfigAfterWrite = import("../../config/config.js").ConfigWriteAfterWrite;
type RuntimeConfigReplaceResult = import("../../config/mutate.js").ConfigReplaceResult;
type RuntimeProviderListParams = {
  config?: import("../../config/types.openclaw.js").OpenClawConfig;
};
type RuntimeSessionEntry = import("../../config/sessions/types.js").SessionEntry;
type RuntimeSessionEntryWrite = Omit<RuntimeSessionEntry, "$creatorSession">;
type RuntimeSessionPluginExtensions =
  | Record<string, Record<string, SessionPluginJsonValue>>
  | undefined;
type RuntimeSessionStoreReadParams = {
  agentId?: string;
  env?: NodeJS.ProcessEnv;
  hydrateSkillPromptRefs?: boolean;
  sessionKey: string;
  readConsistency?: "latest";
  storePath?: string;
};
type RuntimeSessionStoreEntrySummary = {
  sessionKey: string;
  entry: RuntimeSessionEntry;
};
type RuntimeCreateSessionEntryResult = {
  key: string;
  agentId: string;
  sessionId: string;
  entry: RuntimeSessionEntry;
};
type RuntimeCreateSessionEntryContext = RuntimeCreateSessionEntryResult & {
  initialization?: import("../../sessions/session-initialization.js").SessionInitialization;
};
type RuntimeCreateSessionEntryFinalPatch = {
  pluginExtensions: RuntimeSessionPluginExtensions;
};
/** @public Part of the PluginRuntime declaration contract. */
export type PluginRuntimeThinkingPolicyRequest = {
  provider?: string | null;
  model?: string | null;
  catalog?: import("../../auto-reply/thinking.js").ThinkingCatalogEntry[];
  agentRuntime?: string | null;
};
/** @public Part of the PluginRuntime declaration contract. */
export type PluginRuntimeThinkingPolicyLevel = {
  id: import("../../auto-reply/thinking.js").ThinkLevel;
  label: string;
};
/** @public Part of the PluginRuntime declaration contract. */
export type PluginRuntimeThinkingPolicy = {
  levels: PluginRuntimeThinkingPolicyLevel[];
  defaultLevel?: import("../../auto-reply/thinking.js").ThinkLevel | null;
};

export type RuntimeLogger = {
  debug?: (message: string, meta?: Record<string, unknown>) => void;
  info: (message: string, meta?: Record<string, unknown>) => void;
  warn: (message: string, meta?: Record<string, unknown>) => void;
  error: (message: string, meta?: Record<string, unknown>) => void;
};

export type PluginRuntimeCore = {
  version: string;
  readonly capabilities?: readonly string[];
  decisions: import("../../decisions/runtime-types.js").DecisionRuntimeV2;
  config: {
    current: {
      (options: { clone: true }): import("../../config/types.openclaw.js").OpenClawConfig;
      (): DeepReadonly<import("../../config/types.openclaw.js").OpenClawConfig>;
    };
    mutateConfigFile: <T = void>(params: {
      base?: ConfigMutationBase;
      baseHash?: string;
      afterWrite: RuntimeConfigAfterWrite;
      writeOptions?: RuntimeWriteConfigOptions;
      mutate: (
        draft: import("../../config/types.openclaw.js").OpenClawConfig,
        context: {
          snapshot: import("../../config/types.openclaw.js").ConfigFileSnapshot;
          previousHash: string | null;
        },
      ) => Promise<T | void> | T | void;
    }) => Promise<RuntimeConfigReplaceResult & { result: T | undefined }>;
    replaceConfigFile: (params: {
      nextConfig: import("../../config/types.openclaw.js").OpenClawConfig;
      baseHash?: string;
      afterWrite: RuntimeConfigAfterWrite;
      writeOptions?: RuntimeWriteConfigOptions;
    }) => Promise<RuntimeConfigReplaceResult>;
  };
  agent: {
    /**
     * @deprecated No model is configured by default anymore; these are the retired implicit
     * values. Read the agent's model with `modelConfig.resolveDefaultModelForAgent`, which
     * returns undefined when none is configured. Kept for the SDK deprecation window.
     */
    defaults: {
      model: string;
      provider: string;
    };
    resolveAgentDir: typeof import("../../agents/agent-scope.js").resolveAgentDir;
    resolveAgentWorkspaceDir: typeof import("../../agents/agent-scope.js").resolveAgentWorkspaceDir;
    resolveAgentIdentity: typeof import("../../agents/identity.js").resolveAgentIdentity;
    resolveSessionCatalogCreateTarget: typeof import("./runtime-agent-session-catalog.js").resolveAgentCatalogCreateTarget;
    resolveThinkingDefault: (params: {
      cfg: import("../../config/types.openclaw.js").OpenClawConfig;
      provider: string;
      model: string;
      catalog?: import("../../agents/model-catalog.types.js").ModelCatalogEntry[];
    }) => import("../../auto-reply/thinking.js").ThinkLevel;
    normalizeThinkingLevel: (
      raw?: string | null,
    ) => import("../../auto-reply/thinking.js").ThinkLevel | undefined;
    resolveThinkingPolicy: (
      params: PluginRuntimeThinkingPolicyRequest,
    ) => PluginRuntimeThinkingPolicy;
    runCommandFromIngress: (
      opts: import("../../agents/command/types.js").AgentCommandIngressOpts &
        Pick<import("../../agents/command/types.js").AgentCommandOpts, "toolBindings"> & {
          /** Session whose group conversation tool policy also caps this run; it never adds tools. */
          toolPolicyCeilingSessionKey?: string;
        },
      runtime: import("../../runtime.js").RuntimeEnv,
    ) => ReturnType<typeof import("../../agents/agent-command.js").agentCommandFromIngress>;
    runEmbeddedAgent: (
      params: Omit<
        import("../../agents/embedded-agent-runner/run/params.js").RunEmbeddedAgentParams,
        "admittedRunContext" | "preparedRunAdmission" | "toolsAllow" | "toolPolicyCeilingOrigin"
      > & {
        toolsAllow?: string[];
        /** @deprecated Ignored; the host derives availability. Retained until the next Plugin SDK major. */
        githubPublicationAvailable?: boolean;
        /** Session whose group conversation tool policy also caps this run; it never adds tools. */
        toolPolicyCeilingSessionKey?: string;
      },
    ) => Promise<import("../../agents/embedded-agent-runner/types.js").EmbeddedAgentRunResult>;
    resolveAgentTimeoutMs: typeof import("../../agents/timeout.js").resolveAgentTimeoutMs;
    /** @deprecated Use resolveCliBackendDispatchEligibilityAsync. Final compatibility day: 2026-12-31; removal in the first January 2027 stable release. */
    resolveCliBackendDispatchEligibility: typeof import("../../agents/embedded-agent-runner/cli-backend-dispatch-eligibility.js").resolveEmbeddedCliBackendDispatchEligibility;
    resolveCliBackendDispatchEligibilityAsync: typeof import("../../agents/embedded-agent-runner/cli-backend-dispatch-eligibility.js").resolveEmbeddedCliBackendDispatchEligibilityAsync;
    ensureAgentWorkspace: typeof import("./runtime-agent-workspace.js").ensurePluginAgentWorkspace;
    explainToolAvailability: (
      params: Omit<
        import("../../agents/tool-availability-explanation.js").ExplainToolAvailabilityParams,
        "config"
      >,
    ) => Promise<import("../../agents/tool-availability-explanation.js").ToolAvailabilityReport>;
    session: {
      resolveStorePath: typeof import("../../config/sessions/paths.js").resolveSessionStorePathCore;
      createSessionEntry: (
        params: {
          cfg: import("../../config/types.openclaw.js").OpenClawConfig;
          key: string;
          agentId?: string;
          label?: string;
          displayName?: string;
          spawnedCwd?: string;
          sessionRoot?: string;
          permissionMode?: RuntimeSessionEntry["permissionMode"];
          execNode?: string;
          execCwd?: string;
          initialEntry:
            | {
                agentHarnessId: string;
                color?: string;
                modelSelectionLocked?: true;
                pluginExtensions?: RuntimeSessionPluginExtensions;
              }
            | {
                cliBackendId: string;
                color?: string;
                model: string;
                cliSessionBinding: import("../../config/sessions/types.js").CliSessionBinding;
                modelSelectionLocked: true;
                pluginExtensions?: RuntimeSessionPluginExtensions;
                pluginOwnerId?: string;
              }
            | {
                acpBackendId: string;
                color?: string;
                acpSessionBinding: {
                  acpAgentId: string;
                  agentSessionId: string;
                };
                modelSelectionLocked?: true;
                pluginExtensions?: RuntimeSessionPluginExtensions;
                pluginOwnerId?: string;
              };
        } & (
          | {
              recoverMatchingInitialEntry: true;
              afterCreate: (
                created: RuntimeCreateSessionEntryContext,
              ) => Promise<RuntimeCreateSessionEntryFinalPatch>;
            }
          | {
              recoverMatchingInitialEntry?: never;
              afterCreate?: (
                created: RuntimeCreateSessionEntryContext,
              ) => Promise<RuntimeCreateSessionEntryFinalPatch | void>;
            }
        ),
      ) => Promise<RuntimeCreateSessionEntryResult>;
      /** @deprecated Use getSessionEntryAsync. Final compatibility day: 2026-12-31; removal in the first January 2027 stable release. */
      getSessionEntry: (params: RuntimeSessionStoreReadParams) => RuntimeSessionEntry | undefined;
      getSessionEntryAsync: (
        params: RuntimeSessionStoreReadParams,
      ) => Promise<RuntimeSessionEntry | undefined>;
      getSessionEntryByIdAsync: (
        params: Omit<RuntimeSessionStoreReadParams, "sessionKey"> & {
          sessionId: string;
          orderBy?: "updatedAt";
        },
      ) => Promise<RuntimeSessionStoreEntrySummary | undefined>;
      /** @deprecated Use listSessionEntriesAsync for metadata reads. Final compatibility day: 2026-12-31; removal in the first January 2027 stable release. */
      listSessionEntries: (
        params?: Partial<Omit<RuntimeSessionStoreReadParams, "sessionKey">> & {
          readOnly?: boolean;
          projection?: "full" | "list";
          sessionKeys?: readonly string[];
          includeParticipants?: boolean;
          captureSource?: (assertCurrent: () => void) => void;
        },
      ) => RuntimeSessionStoreEntrySummary[];
      listSessionEntriesAsync: typeof import("../../plugin-sdk/session-store-runtime.js").listSessionEntriesAsync;
      listSessionEntriesByKeyAsync: typeof import("../../plugin-sdk/session-store-runtime.js").listSessionEntriesByKeyAsync;
      withSessionEntriesAsync: typeof import("../../plugin-sdk/session-store-runtime.js").withSessionEntriesAsync;
      createSessionEntryListReader: (params: {
        agentId: string;
        storePath: string;
        env?: NodeJS.ProcessEnv;
      }) => Promise<
        () => Promise<{
          entries: RuntimeSessionStoreEntrySummary[];
          assertCurrent: () => void;
        }>
      >;
      /** @deprecated Use prepareSessionEntryPatch; final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
      patchSessionEntry: (
        params: RuntimeSessionStoreReadParams & {
          assertCommitAllowed?: () => void;
          fallbackEntry?: RuntimeSessionEntryWrite;
          maintenanceConfig?: import("../../config/sessions/store-maintenance.js").ResolvedSessionMaintenanceConfigInput;
          preserveActivity?: boolean;
          replaceEntry?: boolean;
          update: (
            entry: RuntimeSessionEntry,
            context: { existingEntry?: RuntimeSessionEntry },
          ) =>
            | Promise<Partial<RuntimeSessionEntryWrite> | null>
            | Partial<RuntimeSessionEntryWrite>
            | null;
        },
      ) => Promise<RuntimeSessionEntry | null>;
      prepareSessionEntryPatch: typeof import("../../plugin-sdk/session-store-runtime.js").prepareSessionEntryPatch;
      upsertSessionEntry: (
        params: RuntimeSessionStoreReadParams & {
          entry: RuntimeSessionEntryWrite;
        },
      ) => Promise<void>;
      runWithWorkAdmission: <T>(
        params: {
          storePath: string;
          sessionKey: string;
          signal?: AbortSignal;
        },
        run: (signal: AbortSignal) => Promise<T>,
      ) => Promise<T>;
      /** @deprecated Use prepareSessionEntryPatch; final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
      updateSessionStoreEntry: (params: {
        storePath: string;
        sessionKey: string;
        update: (
          entry: RuntimeSessionEntry,
        ) =>
          | Promise<Partial<RuntimeSessionEntryWrite> | null>
          | Partial<RuntimeSessionEntryWrite>
          | null;
        skipMaintenance?: boolean;
        takeCacheOwnership?: boolean;
        requireWriteSuccess?: boolean;
      }) => Promise<RuntimeSessionEntry | null>;
    };
  };
  hooks: {
    dispatchHookAgentTurn: (params: {
      name: string;
      agentId: string;
      sessionKey: string;
      message: string;
      externalContentSource: "email";
      deliver: boolean;
      model?: string;
      thinking?: import("../../auto-reply/thinking.js").ThinkLevel;
      timeoutSeconds?: number;
      idempotencyKey?: string;
    }) => Promise<{ ok: true; runId: string } | { ok: false; reason: string }>;
  };
  system: {
    captureSessionEventTarget: typeof import("./runtime-session-events.js").captureSessionEventTarget;
    enqueueSessionEvent: ReturnType<
      typeof import("./runtime-session-events.js").createSessionEventEnqueuer
    >;
    enqueueSystemEvent: typeof import("./system-events.js").enqueueSystemEventFromSdk;
    captureSessionGeneration: typeof import("./runtime-session-notice.js").capturePluginSessionGeneration;
    postSessionNotice: typeof import("./runtime-session-notice.js").postPluginSessionNotice;
    runCommandWithTimeout: typeof import("../../process/exec.js").runCommandWithTimeout;
    formatNativeDependencyHint: typeof import("./native-deps.js").formatNativeDependencyHint;
  };
  media: {
    loadWebMedia: typeof import("../../media/web-media.js").loadWebMedia;
    detectMime: typeof import("@openclaw/media-core/mime").detectMime;
    mediaKindFromMime: typeof import("@openclaw/media-core/constants").mediaKindFromMime;
    isVoiceCompatibleAudio: typeof import("../../media/audio.js").isVoiceCompatibleAudio;
    getImageMetadata: typeof import("../../media/media-services.js").getImageMetadata;
    resizeToJpeg: typeof import("../../media/media-services.js").resizeToJpeg;
  };
  tts: {
    buildSystemPromptHintAsync?: TtsRuntimeApi["buildTtsSystemPromptHintAsync"];
    prepareTtsRequest: typeof import("../../tts/tts-request.js").prepareTtsRequest;
    textToSpeech: typeof import("../../tts/tts.js").textToSpeech;
    textToSpeechStream: TtsRuntimeApi["textToSpeechStream"];
    textToSpeechTelephony: TtsRuntimeApi["textToSpeechTelephony"];
    listVoices: TtsRuntimeApi["listSpeechVoices"];
  };
  mediaUnderstanding: {
    resolveAudioInputBudget: MediaUnderstandingRuntime["resolveAudioInputBudget"];
    runFile: MediaUnderstandingRuntime["runMediaUnderstandingFile"];
    describeImageFile: MediaUnderstandingRuntime["describeImageFile"];
    describeImageFileWithModel: MediaUnderstandingRuntime["describeImageFileWithModel"];
    extractStructuredWithModel: MediaUnderstandingRuntime["extractStructuredWithModel"];
    describeVideoFile: MediaUnderstandingRuntime["describeVideoFile"];
    transcribeAudioFile: MediaUnderstandingRuntime["transcribeAudioFile"];
  };
  imageGeneration: {
    generate: (
      params: import("../../image-generation/runtime-types.js").GenerateImageParams,
    ) => Promise<import("../../image-generation/runtime-types.js").GenerateImageRuntimeResult>;
    listProviders: (
      params?: RuntimeProviderListParams,
    ) => import("../../image-generation/provider-types.js").ImageGenerationProvider[];
  };
  videoGeneration: {
    generate: (
      params: import("../../video-generation/runtime-types.js").GenerateVideoParams,
    ) => Promise<import("../../video-generation/runtime-types.js").GenerateVideoRuntimeResult>;
    listProviders: (
      params?: RuntimeProviderListParams,
    ) => import("../../video-generation/provider-types.js").VideoGenerationProvider[];
  };
  musicGeneration: {
    generate: (
      params: import("../../music-generation/runtime-types.js").GenerateMusicParams,
    ) => Promise<import("../../music-generation/runtime-types.js").GenerateMusicRuntimeResult>;
    listProviders: (
      params?: RuntimeProviderListParams,
    ) => import("../../music-generation/provider-types.js").MusicGenerationProvider[];
  };
  webSearch: {
    /** @deprecated Await listProvidersAsync so discovery policy is prepared off-thread. Final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
    listProviders: (
      params?: RuntimeProviderListParams,
    ) => import("../web-provider-types.js").PluginWebSearchProviderEntry[];
    listProvidersAsync: (
      params?: RuntimeProviderListParams,
    ) => Promise<import("../web-provider-types.js").PluginWebSearchProviderEntry[]>;
    search: (
      params: import("../../web-search/runtime-types.js").RunWebSearchParams,
    ) => Promise<import("../../web-search/runtime-types.js").RunWebSearchResult>;
  };
  events: {
    onAgentEvent: typeof import("../../infra/agent-events.js").onAgentEvent;
    onApprovalDecision?: typeof import("../../infra/approval-decision-events.js").onApprovalDecision;
    onSessionTranscriptUpdate: typeof import("../../sessions/transcript-events.js").onSessionTranscriptUpdate;
  };
  logging: {
    shouldLogVerbose: typeof import("../../globals.js").shouldLogVerbose;
    getChildLogger: (
      bindings?: Record<string, unknown>,
      opts?: { level?: LogLevel },
    ) => RuntimeLogger;
  };
  state: {
    resolveStateDir: typeof import("../../config/paths.js").resolveStateDir;
    openBlobStore: <TMetadata>(
      options: import("../../plugin-state/plugin-blob-store.types.js").OpenBlobStoreOptions,
    ) => import("../../plugin-state/plugin-blob-store.types.js").PluginBlobStoreWithReceipts<TMetadata>;
    openKeyedStore: <T>(
      options: OpenAsyncKeyedStoreOptions,
    ) => import("../../plugin-state/plugin-state-store.types.js").PluginStateKeyedStore<T>;
    openKeyedStoreV2: <T>(
      options: OpenAsyncKeyedStoreOptions,
      authority?: import("../../plugin-state/plugin-state-store.types.js").PluginStateActionAuthority,
    ) => import("../../plugin-state/plugin-state-store.types.js").PluginStateKeyedStore<T, 2>;
    /**
     * @deprecated Use openKeyedStoreV2 and await its operations. This synchronous
     * compatibility adapter is supported through 2026-12-31, then removed in the first January 2027 stable release.
     */
    openSyncKeyedStore: <T>(
      options: import("../../plugin-state/plugin-state-store.types.js").OpenKeyedStoreOptions,
    ) => import("../../plugin-state/plugin-state-store.types.js").PluginStateSyncKeyedStore<T>;
    openChannelIngressQueue: <TPayload, TMetadata = unknown, TCompletedMetadata = unknown>(
      options?: Omit<CreateChannelIngressQueueOptions, "channelId">,
    ) => import("../../channels/message/ingress-queue.types.js").ChannelIngressQueue<
      TPayload,
      TMetadata,
      TCompletedMetadata
    >;
    openChannelIngressDrain: <TPayload, TMetadata = unknown, TCompletedMetadata = unknown>(
      options: Omit<
        CreateChannelIngressDrainOptions<TPayload, TMetadata, TCompletedMetadata>,
        "queue"
      > & {
        queue?: import("../../channels/message/ingress-queue.types.js").ChannelIngressQueue<
          TPayload,
          TMetadata,
          TCompletedMetadata
        >;
        accountId?: string;
        stateDir?: string;
      },
    ) => import("../../channels/message/ingress-drain.js").ChannelIngressDrain;
  };
  llm: {
    complete: (params: LlmCompleteParams) => Promise<LlmCompleteResult>;
    acquireLocalService: AcquireConfiguredProviderLocalService;
  };
  modelConfig: {
    resolveDefaultModelForAgent: typeof import("../../agents/model-selection-config.js").resolveDefaultModelForAgent;
    resolveAllowedModelRef: typeof import("../../agents/model-selection-resolve.js").resolveAllowedModelRefCore;
    resolveModelRuntimePolicy: typeof import("../../agents/model-runtime-policy.js").resolveModelRuntimePolicy;
  };
  modelAuth: {
    resolveProviderIdForAuth: typeof import("../../agents/provider-auth-aliases.js").resolveProviderIdForAuth;
    /** @deprecated Use ensureAuthProfileStoreAsync. Final compatibility day: 2026-12-31; removal in the first January 2027 stable release. */
    ensureAuthProfileStore: typeof import("../../agents/auth-profiles/store-runtime.js").ensureAuthProfileStore;
    ensureAuthProfileStoreAsync: typeof import("../../agents/auth-profiles/store-runtime.js").ensureAuthProfileStoreAsync;
    resolveAuthProfileOrder: typeof import("../../agents/auth-profiles/order.js").resolveAuthProfileOrder;
    listProfilesForProvider: typeof import("../../agents/auth-profiles/profile-list.js").listProfilesForProvider;
    /** @deprecated Use isProviderApiKeyConfiguredAsync. Final compatibility day: 2026-12-31; removal in the first January 2027 stable release. */
    isProviderApiKeyConfigured: typeof import("../provider-auth-availability.js").isProviderApiKeyConfigured;
    isProviderApiKeyConfiguredAsync: typeof import("../provider-auth-availability.js").isProviderApiKeyConfiguredAsync;
    getApiKeyForModel: (params: {
      model: import("openclaw/plugin-sdk/llm").Model<import("openclaw/plugin-sdk/llm").Api>;
      cfg?: import("../../config/types.openclaw.js").OpenClawConfig;
      workspaceDir?: string;
    }) => Promise<import("../../agents/model-auth-runtime-shared.js").ResolvedProviderAuth>;
    getRuntimeAuthForModel: (params: {
      model: import("openclaw/plugin-sdk/llm").Model<import("openclaw/plugin-sdk/llm").Api>;
      cfg?: import("../../config/types.openclaw.js").OpenClawConfig;
      workspaceDir?: string;
    }) => Promise<import("./model-auth-types.js").ResolvedProviderRuntimeAuth>;
    resolveApiKeyForProvider: (params: {
      provider: string;
      cfg?: import("../../config/types.openclaw.js").OpenClawConfig;
      workspaceDir?: string;
    }) => Promise<import("../../agents/model-auth-runtime-shared.js").ResolvedProviderAuth>;
  };
};
