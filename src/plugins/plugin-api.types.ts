import type {
  AgentHarness,
  AgentHarnessImplementation,
  AgentHarnessLegacyImplementation,
  AgentHarnessV3,
  AgentHarnessRegistrationOptions,
} from "../agents/harness/types.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { OperatorScope } from "../gateway/operator-scopes.js";
import type { GatewayRequestHandlerOptions } from "../gateway/server-methods/types.js";
import type { InternalHookHandler } from "../hooks/internal-hook-types.js";
import type { StorageProvider } from "../storage/types.js";
import type {
  AgentToolResultMiddleware,
  AgentToolResultMiddlewareOptions,
} from "./agent-tool-result-middleware-types.js";
import type { PluginCapabilityCatalogHostContext } from "./capability-catalog-context.types.js";
import type {
  ImageGenerationProviderPlugin,
  MediaUnderstandingProviderPlugin,
  MusicGenerationProviderPlugin,
  RealtimeTranscriptionProviderPlugin,
  RealtimeVoiceProviderPlugin,
  SpeechProviderPlugin,
  TranscriptSourceProvider,
  VideoGenerationProviderPlugin,
  WorkerProvider,
} from "./capability-provider.types.js";
import type { CliBackendPlugin } from "./cli-backend.types.js";
import type { PluginConversationBindingResolvedEvent } from "./conversation-binding.types.js";
import type {
  PluginGatewayAccessPolicy,
  PluginGatewayAccessPolicyV2,
} from "./gateway-access-policy.types.js";
import type {
  PluginHookHandlerMap,
  PluginHookName,
  PluginHookRegistrationOptions,
} from "./hook-types.js";
import type {
  PluginAgentEventEmitParams,
  PluginAgentEventEmitResult,
  PluginAgentEventSubscriptionRegistration,
  PluginControlUiDescriptor,
  PluginJsonValue,
  PluginNextTurnInjection,
  PluginNextTurnInjectionEnqueueResult,
  PluginRunContextGetParams,
  PluginRunContextPatch,
  PluginRuntimeLifecycleRegistration,
  PluginSessionActionRegistration,
  PluginSessionAttachmentParams,
  PluginSessionAttachmentResult,
  PluginSessionSchedulerJobHandle,
  PluginSessionSchedulerJobRegistration,
  PluginSessionExtensionRegistration,
  PluginSessionTurnScheduleParams,
  PluginSessionTurnUnscheduleByTagParams,
  PluginSessionTurnUnscheduleByTagResult,
  PluginToolMetadataRegistration,
  PluginTrustedToolPolicyRegistration,
} from "./host-hooks.js";
import type { PluginLogger } from "./logger-types.js";
import type {
  MigrationProviderPlugin,
  PluginConfigMigration,
  PluginSetupAutoEnableProbe,
} from "./migration-provider.types.js";
import type { OpenClawPluginCommandDefinition } from "./plugin-command.types.js";
import type {
  OpenClawPluginChannelRegistration,
  OpenClawPluginCliRegistrationOptions,
  OpenClawPluginCliRegistrar,
  OpenClawGatewayDiscoveryService,
  OpenClawPluginHttpRouteParams,
  OpenClawPluginNodeCliFeatureOptions,
  OpenClawPluginNodeInvokePolicy,
  OpenClawPluginReloadRegistration,
  OpenClawPluginSecurityAuditCollector,
  OpenClawPluginService,
  OpenClawPluginServiceV2,
  OpenClawPluginServiceV3,
  PluginInteractiveHandlerRegistration,
  PluginRegistrationMode,
  WidgetPresenter,
} from "./plugin-registration.types.js";
import type { UnifiedModelCatalogProviderPlugin } from "./provider-catalog.types.js";
import type { ProviderPlugin } from "./provider-plugin.types.js";
import type {
  ContextEngineFactory,
  LearnContribution,
  MemoryCorpusSupplement,
  MemoryPluginCapability,
  MemoryPromptSectionBuilder,
  MemoryPromptSectionParams,
} from "./registry-contribution-types.js";
import type { PluginRuntime } from "./runtime/types.js";
import type { SessionCatalogProvider } from "./session-catalog.js";
import type {
  OpenClawPluginHookOptions,
  OpenClawPluginToolFactory,
  OpenClawPluginToolOptions,
} from "./tool-types.js";
import type { OpenClawPluginNodeHostCommand } from "./types.node-host.js";
import type { WebFetchProviderPlugin, WebSearchProviderPlugin } from "./web-provider-types.js";

type AnyChannelPlugin = import("../channels/plugins/types.plugin.js").AnyChannelPlugin;

type ChannelPluginForGatewayVersion<Version extends 1 | 2> = Omit<
  import("../channels/plugins/types.plugin.js").ChannelPlugin,
  "gateway"
> & {
  gateway?: Extract<NonNullable<AnyChannelPlugin["gateway"]>, { apiVersion?: Version }>;
};

type ChannelRegistrationForGatewayVersion<Version extends 1 | 2> =
  | ChannelPluginForGatewayVersion<Version>
  | OpenClawPluginChannelRegistration<ChannelPluginForGatewayVersion<Version>>;

type OpenClawPluginSessionStateApi = {
  registerSessionExtension: (extension: PluginSessionExtensionRegistration) => void;
};

export type PluginActiveRunSteerParams = {
  sessionKey: string;
  text: string;
  displayText?: string;
  idempotencyKey?: string;
};

export type PluginActiveRunSteerResult =
  | { steered: true; runId?: string }
  | { steered: false; reason: string };

type OpenClawPluginSessionWorkflowApi = {
  enqueueNextTurnInjection: (
    injection: PluginNextTurnInjection,
  ) => Promise<PluginNextTurnInjectionEnqueueResult>;
  steerActiveRun: (params: PluginActiveRunSteerParams) => Promise<PluginActiveRunSteerResult>;
  registerSessionSchedulerJob: (
    job: PluginSessionSchedulerJobRegistration,
  ) => PluginSessionSchedulerJobHandle | undefined;
  sendSessionAttachment: (
    params: PluginSessionAttachmentParams,
  ) => Promise<PluginSessionAttachmentResult>;
  scheduleSessionTurn: (
    params: PluginSessionTurnScheduleParams,
  ) => Promise<PluginSessionSchedulerJobHandle | undefined>;
  unscheduleSessionTurnsByTag: (
    params: PluginSessionTurnUnscheduleByTagParams,
  ) => Promise<PluginSessionTurnUnscheduleByTagResult>;
};

type OpenClawPluginSessionControlsApi = {
  registerSessionAction: (action: PluginSessionActionRegistration) => void;
  registerControlUiDescriptor: (descriptor: PluginControlUiDescriptor) => void;
};

type OpenClawPluginAgentEventsApi = {
  registerAgentEventSubscription: (subscription: PluginAgentEventSubscriptionRegistration) => void;
  emitAgentEvent: (params: PluginAgentEventEmitParams) => PluginAgentEventEmitResult;
};

type OpenClawPluginLifecycleApi = Partial<
  import("./plugin-instance.types.js").PluginInstanceLifecycle
> & {
  registerRuntimeLifecycle: (lifecycle: PluginRuntimeLifecycleRegistration) => void;
};

/**
 * Main registration API injected into native plugin entry files.
 * @experimental All plugin APIs are experimental. Pin and test OpenClaw host versions.
 * @see https://docs.openclaw.ai/plugins/sdk-overview#api-stability
 */
export type OpenClawPluginApi = {
  inlineView: (
    viewId: string,
    payload: import("./host-hook-json.js").PluginJsonValue,
    options: { version: number; summary: string },
  ) => import("./inline-view.js").PluginInlineViewResult;
  id: string;
  name: string;
  version?: string;
  description?: string;
  source: string;
  readonly runtimeSource?: string;
  rootDir?: string;
  registrationMode: PluginRegistrationMode;
  config: OpenClawConfig;
  pluginConfig?: Record<string, unknown>;
  runtime: PluginRuntime;
  logger: PluginLogger;
  metrics?: import("./plugin-metrics.js").PluginMetricsApi;
  session: {
    state: OpenClawPluginSessionStateApi;
    workflow: OpenClawPluginSessionWorkflowApi;
    controls: OpenClawPluginSessionControlsApi;
  };
  agent: {
    registerSubagentProfile?: (
      profile: import("./subagent-profile.types.js").PluginSubagentProfile,
    ) => void;
    events: OpenClawPluginAgentEventsApi;
  };
  runContext: {
    setRunContext: (patch: PluginRunContextPatch) => boolean;
    getRunContext: (params: PluginRunContextGetParams) => PluginJsonValue | undefined;
    clearRunContext: (params: { runId: string; namespace?: string }) => void;
  };
  lifecycle: OpenClawPluginLifecycleApi;
  registerTool: (
    tool: AnyAgentTool | OpenClawPluginToolFactory | OpenClawPluginToolFactory<2>,
    opts?: OpenClawPluginToolOptions,
  ) => void;
  registerHook: (
    events: string | string[],
    handler: InternalHookHandler,
    opts?: OpenClawPluginHookOptions,
  ) => void;
  registerHttpRoute: (params: OpenClawPluginHttpRouteParams) => void;
  registerWidgetPresenter: (presenter: WidgetPresenter) => void;
  registerMcpServerConnectionResolver: (
    resolver: import("./types.mcp-connection.js").OpenClawPluginMcpServerConnectionResolver,
  ) => void;
  registerChannel: {
    (registration: ChannelRegistrationForGatewayVersion<1>): void;
    (registration: ChannelRegistrationForGatewayVersion<2>): void;
    (registration: OpenClawPluginChannelRegistration<AnyChannelPlugin> | AnyChannelPlugin): void;
  };
  registerGatewayMethod: (
    method: string,
    handler: (opts: GatewayRequestHandlerOptions) => unknown,
    opts?: {
      scope?: OperatorScope;
      profileAccess?: "independent" | "required";
      sessionAccess?: import("../gateway/methods/descriptor.js").GatewayMethodSessionAccess;
      shareKey?: import("../gateway/methods/descriptor.js").GatewayReadSharing["shareKey"];
      shareInvalidationEvents?: readonly string[];
      shareMaxAgeMs?: number;
    },
  ) => void;
  registerRepositoryIntegration: (
    integration: import("./repository-integration.types.js").RepositoryIntegration,
  ) => void;
  registerGatewayAccessPolicy: (
    policy: PluginGatewayAccessPolicy | PluginGatewayAccessPolicyV2,
  ) => void;
  registerWorkAccessPolicy: <Facts extends PluginJsonValue>(
    policy: import("./work-access-policy.types.js").PluginWorkAccessPolicy<Facts>,
  ) => void;
  registerSessionCatalog: (provider: SessionCatalogProvider) => void;
  registerCli: (
    registrar: OpenClawPluginCliRegistrar,
    opts?: OpenClawPluginCliRegistrationOptions,
  ) => void;
  registerNodeCliFeature: (
    registrar: OpenClawPluginCliRegistrar,
    opts?: OpenClawPluginNodeCliFeatureOptions,
  ) => void;
  registerReload: (registration: OpenClawPluginReloadRegistration) => void;
  registerNodeHostCommand: (command: OpenClawPluginNodeHostCommand) => void;
  registerNodeInvokePolicy: (policy: OpenClawPluginNodeInvokePolicy) => void;
  registerSecurityAuditCollector: (collector: OpenClawPluginSecurityAuditCollector) => void;
  registerService: {
    (service: OpenClawPluginService): void;
    (service: OpenClawPluginServiceV2): void;
    (service: OpenClawPluginServiceV3): void;
    (service: OpenClawPluginService | OpenClawPluginServiceV2 | OpenClawPluginServiceV3): void;
  };
  registerGatewayDiscoveryService: (service: OpenClawGatewayDiscoveryService) => void;
  registerCliBackend: (backend: CliBackendPlugin) => void;
  registerConfigMigration: (migrate: PluginConfigMigration) => void;
  registerMigrationProvider: (provider: MigrationProviderPlugin) => void;
  registerAutoEnableProbe: (probe: PluginSetupAutoEnableProbe) => void;
  registerProvider: (provider: ProviderPlugin) => void;
  registerWorkerProvider: (provider: WorkerProvider) => void;
  registerStorageProvider: (provider: StorageProvider) => void;
  registerModelCatalogProvider: (provider: UnifiedModelCatalogProviderPlugin) => void;
  registerEmbeddingProvider: (
    adapter: import("./embedding-providers.js").EmbeddingProviderAdapter,
  ) => void;
  registerSpeechProvider: (
    provider:
      | SpeechProviderPlugin
      | ((context: PluginCapabilityCatalogHostContext) => SpeechProviderPlugin),
  ) => void;
  registerRealtimeTranscriptionProvider: (
    provider:
      | RealtimeTranscriptionProviderPlugin
      | ((context: PluginCapabilityCatalogHostContext) => RealtimeTranscriptionProviderPlugin),
  ) => void;
  registerRealtimeVoiceProvider: (
    provider:
      | RealtimeVoiceProviderPlugin
      | ((context: PluginCapabilityCatalogHostContext) => RealtimeVoiceProviderPlugin),
  ) => void;
  registerMediaUnderstandingProvider: (provider: MediaUnderstandingProviderPlugin) => void;
  registerTranscriptSourceProvider: (provider: TranscriptSourceProvider) => void;
  registerImageGenerationProvider: (provider: ImageGenerationProviderPlugin) => void;
  registerVideoGenerationProvider: (provider: VideoGenerationProviderPlugin) => void;
  registerMusicGenerationProvider: (provider: MusicGenerationProviderPlugin) => void;
  registerWebFetchProvider: (provider: WebFetchProviderPlugin) => void;
  registerWebSearchProvider: (provider: WebSearchProviderPlugin) => void;
  registerInteractiveHandler: (registration: PluginInteractiveHandlerRegistration) => void;
  onConversationBindingResolved: (
    handler: (event: PluginConversationBindingResolvedEvent) => void | Promise<void>,
  ) => void;
  registerCommand: (command: OpenClawPluginCommandDefinition) => void;
  registerContextEngine: (id: string, factory: ContextEngineFactory) => void;
  registerDecisionProvider: (
    provider:
      | import("../decisions/provider-types.js").DecisionProviderV1
      | import("../decisions/provider-types.js").DecisionProviderV2,
  ) => void;
  registerAgentHarness: {
    (
      harness: AgentHarnessLegacyImplementation<AgentHarness>,
      options?: AgentHarnessRegistrationOptions,
    ): void;
    (harness: AgentHarnessV3, options?: AgentHarnessRegistrationOptions): void;
    (harness: AgentHarnessImplementation, options?: AgentHarnessRegistrationOptions): void;
  };
  registerAgentToolResultMiddleware: (
    handler: AgentToolResultMiddleware,
    options?: AgentToolResultMiddlewareOptions,
  ) => void;
  /**
   * Register plugin-owned session state that can be projected into Gateway session rows.
   * @deprecated Use `api.session.state.registerSessionExtension(...)`.
   */
  registerSessionExtension: OpenClawPluginSessionStateApi["registerSessionExtension"];
  /**
   * Queue one plugin-owned context injection for the next agent turn in a session.
   * @deprecated Use `api.session.workflow.enqueueNextTurnInjection(...)`.
   */
  enqueueNextTurnInjection: OpenClawPluginSessionWorkflowApi["enqueueNextTurnInjection"];
  registerTrustedToolPolicy: (policy: PluginTrustedToolPolicyRegistration) => void;
  registerToolMetadata: (metadata: PluginToolMetadataRegistration) => void;
  /**
   * Register a generic Control UI contribution descriptor.
   * @deprecated Use `api.session.controls.registerControlUiDescriptor(...)`.
   */
  registerControlUiDescriptor: OpenClawPluginSessionControlsApi["registerControlUiDescriptor"];
  /**
   * Register cleanup hooks for plugin-owned host state and background work.
   * @deprecated Use `api.lifecycle.registerRuntimeLifecycle(...)`.
   */
  registerRuntimeLifecycle: OpenClawPluginLifecycleApi["registerRuntimeLifecycle"];
  /**
   * Subscribe to sanitized agent events through the host-owned plugin lifecycle.
   * @deprecated Use `api.agent.events.registerAgentEventSubscription(...)`.
   */
  registerAgentEventSubscription: OpenClawPluginAgentEventsApi["registerAgentEventSubscription"];
  /**
   * Register cleanup metadata for a plugin-owned session scheduler job.
   * This does not schedule work or create task records; it only lets the host
   * clean external scheduler state during reset/delete/disable.
   *
   * @deprecated Use `api.session.workflow.registerSessionSchedulerJob(...)`.
   */
  registerSessionSchedulerJob: OpenClawPluginSessionWorkflowApi["registerSessionSchedulerJob"];
  registerMemoryCapability: (capability: MemoryPluginCapability) => void;
  registerLearnContribution: (contribution: LearnContribution) => void;
  registerMemoryPromptSupplement: (builder: MemoryPromptSectionBuilder) => void;
  registerMemoryPromptPreparation: (
    prepare: (params: MemoryPromptSectionParams) => Promise<readonly string[]>,
  ) => void;
  registerMemoryCorpusSupplement: (supplement: MemoryCorpusSupplement) => void;
  resolvePath: (input: string) => string;
  on: <K extends PluginHookName>(
    hookName: K,
    handler: PluginHookHandlerMap[K],
    opts?: PluginHookRegistrationOptions<K>,
  ) => void;
};
