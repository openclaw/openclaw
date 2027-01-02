import type { ModelPricingProvider } from "@openclaw/model-catalog-core/model-catalog-pricing";
import type { ModelCatalog } from "@openclaw/model-catalog-core/model-catalog-types";
import type { ManifestModelIdNormalizationProvider } from "@openclaw/model-catalog-core/provider-model-id-normalization";
import type { PluginUiCapability } from "../../packages/gateway-protocol/src/plugin-ui-capabilities.js";
import type { MediaUnderstandingProviderMetadata } from "../../packages/media-understanding-common/src/types.js";
import type { PluginCategorySlug } from "../../packages/plugin-package-contract/src/index.js";
import type { ChannelMessageActionName } from "../channels/plugins/message-action-names.js";
import type { ChannelConfigRuntimeSchema } from "../channels/plugins/types.config.js";
import type { ChannelAccountKeyPolicyInput } from "../routing/account-lookup.js";
import type { ConfigUiHint, ConfigUiGroup } from "../shared/config-ui-hints-types.js";
import type { JsonSchemaObject } from "../shared/json-schema.types.js";
import type { DoctorSessionRouteStateOwner } from "./doctor-session-route-state-owner-types.js";
import type { PluginManifestCommandAlias } from "./manifest-command-aliases.js";
import type {
  PLUGIN_MANIFEST_CONTRACT_KEYS,
  TRANSCRIPT_SOURCE_LOCATOR_FIELDS,
} from "./manifest-contract-keys.js";
import type { PluginKind } from "./plugin-kind.types.js";

export type PluginConfigUiHint = Pick<
  ConfigUiHint,
  | "label"
  | "help"
  | "tags"
  | "advanced"
  | "sensitive"
  | "placeholder"
  | "presentation"
  | "multiline"
>;

export type PluginManifestTheme = {
  id: string;
  name: string;
  description: string;
  source: string;
  icons?: Record<string, string>;
  hats?: Record<string, string>;
  critters?: Record<string, { source: string; title?: string; crossMs?: number }>;
  backgrounds?: Partial<Record<"light" | "dark", string>>;
};

export type PluginFormat = "openclaw" | "bundle";

export type PluginBundleFormat = "agent" | "codex" | "claude" | "cursor";

export type PluginDiagnosticCode =
  | "backup-resource-declaration-invalid"
  | "channel-setup-failure"
  | "configured-plugin-path-inspection-failed"
  | "configured-plugin-path-unavailable"
  | "dashboard-declaration-invalid"
  | "explicit-config-plugin-selection"
  | "plugin-discovery-inspection-failed"
  | "plugin-install-path-missing"
  | "plugin-manifest-inspection-failed"
  | "plugin-state-migration"
  | "plugin-source-snapshot-invalid"
  | "plugin-verification"
  | "sdk-incompatible"
  | "workspace-scope-omitted";

export type PluginDiagnostic = {
  level: "info" | "warn" | "error";
  message: string;
  pluginId?: string;
  source?: string;
  code?: PluginDiagnosticCode;
  configDisposition?: "preserve";
  errorCode?: string;
  fixHint?: string;
  sdkCompatibility?: {
    seam: string;
    coreVersion: string;
    builtWithOpenClawVersion?: string;
    nestedSdk: boolean;
  };
};

export type PluginManifestChannelConfig = {
  schema: JsonSchemaObject;
  uiHints?: Record<string, PluginConfigUiHint>;
  runtime?: ChannelConfigRuntimeSchema;
  label?: string;
  description?: string;
  preferOver?: string[];
  commands?: PluginManifestChannelCommandDefaults;
  /**
   * Message actions the runtime plugin's `resolveExecutionMode` sends to the Gateway.
   * Lets callers route them without loading channel code when the plugin is not loaded.
   */
  gatewayMessageActions?: ChannelMessageActionName[];
};

export type PluginManifestChannelCommandDefaults = {
  nativeCommandsAutoEnabled?: boolean;
  nativeSkillsAutoEnabled?: boolean;
};

export type PluginManifestModelSupport = {
  discoveryOnlyModelIds?: string[];
  modelPrefixes?: string[];
  modelPatterns?: string[];
};

export type PluginManifestModelPricing = {
  providers?: Record<string, ModelPricingProvider>;
};

export type PluginManifestModelIdPrefixRule = NonNullable<
  PluginManifestModelIdNormalizationProvider["prefixWhenBareAfterAliasStartsWith"]
>[number];

export type PluginManifestModelIdNormalizationProvider = ManifestModelIdNormalizationProvider;

export type PluginManifestModelIdNormalization = {
  providers?: Record<string, PluginManifestModelIdNormalizationProvider>;
};

export type PluginManifestProviderEndpoint = {
  endpointClass: string;
  hosts?: string[];
  hostSuffixes?: string[];
  baseUrls?: string[];
  googleVertexRegion?: string;
  googleVertexRegionHostSuffix?: string;
};

export type PluginManifestProviderRequestProvider = {
  family?: string;
  appliesToUsage?: boolean;
  compatibilityFamily?: "moonshot";
  modelParamsSchema?: JsonSchemaObject;
  openAICompletions?: {
    supportsStreamingUsage?: boolean;
  };
};

export type PluginManifestProviderRequest = {
  providers?: Record<string, PluginManifestProviderRequestProvider>;
};

export type PluginManifestSecretProviderIntegration = {
  providerAlias?: string;
  displayName?: string;
  description?: string;
  source: "exec";
  command: "${node}";
  args?: string[];
  timeoutMs?: number;
  noOutputTimeoutMs?: number;
  maxOutputBytes?: number;
  jsonOnly?: boolean;
  env?: Record<string, string>;
  passEnv?: string[];
};

export type PluginManifestActivationCapability = "provider" | "channel" | "tool" | "hook";

export type PluginManifestActivation = {
  onStartup?: boolean;
  onProviders?: string[];
  onAgentHarnesses?: string[];
  agentHarnessesUseProviderId?: true;
  onCommands?: string[];
  onChannels?: string[];
  onRoutes?: string[];
  onConfigPaths?: string[];
  onCapabilities?: PluginManifestActivationCapability[];
};

export type PluginManifestCliCommand = {
  name: string;
  description: string;
  hasSubcommands: boolean;
};

export type PluginManifestDefaultPlatform = NodeJS.Platform;

export type PluginManifestSetupProvider = {
  id: string;
  authMethods?: string[];
  envVars?: string[];
  authEvidence?: PluginManifestSetupProviderAuthEvidence[];
};

export type PluginManifestSetupProviderAuthEvidence = {
  type: "local-file-with-env";
  fileEnvVar?: string;
  fallbackPaths?: string[];
  requiresAnyEnv?: string[];
  requiresAllEnv?: string[];
  credentialMarker: string;
  source?: string;
};

export type PluginManifestNativeSessionCatalogSetup = {
  label: string;
  description?: string;
  nodeCommands?: string[];
  legacyDefaultEnabled?: boolean;
};

export type PluginManifestSetup = {
  providers?: PluginManifestSetupProvider[];
  cliBackends?: string[];
  configMigrations?: string[];
  nativeSessionCatalog?: PluginManifestNativeSessionCatalogSetup;
  requiresRuntime?: boolean;
};

export type PluginManifestDoctorContract = {
  recoveryCli?: string[][];
  configRepair?: boolean;
  resolveSessionStoreAgentIds?: boolean;
  /**
   * @deprecated Declare static ownership in top-level sessionRouteStateOwners instead.
   * Removal plan: remove the module fallback in OpenClaw 2027.1 after external plugins migrate.
   */
  sessionRouteStateOwners?: boolean;
  stateMigrations?:
    | boolean
    | Array<{
        id: string;
        doctorOnly?: true;
        phase?: "after-session-repair";
      }>;
};

export type PluginManifestQaRunner = {
  commandName: string;
  description?: string;
};

export type PluginManifestDashboardDataBinding = {
  id: string;
  method: string;
  description: string;
};

export type PluginManifestDashboardActionVerb = {
  id: string;
  method: string;
  description: string;
  paramShape?: JsonSchemaObject;
};

export type PluginManifestDashboard = {
  dataBindings?: PluginManifestDashboardDataBinding[];
  actionVerbs?: PluginManifestDashboardActionVerb[];
};

export type PluginManifestControlUi = {
  entry: string;
  styles?: string[];
  panelIcon?: string;
  navigationIcon?: string;
  activation?: "settings-only";
  settingsViews?: PluginManifestControlUiSettingsView[];
};

export type PluginManifestControlUiSettingsView =
  import("../../packages/gateway-protocol/src/plugin-control-ui-settings.js").ControlUiSettingsPlacement & {
    settings: Readonly<Record<string, { readonly label: string }>>;
  };

export type PluginManifestMcpServer = Record<string, unknown> & {
  enabledByConfig?: string[];
};

export type PluginManifestConfigLiteral = string | number | boolean | null;

export type PluginManifestDangerousConfigFlag = {
  path: string;
  equals: PluginManifestConfigLiteral;
};

export type PluginManifestSecretInputPath = {
  path: string;
  expected?: "string";
  ownerKind?: "capability" | "route";
};

export type PluginManifestSecretInputContracts = {
  bundledDefaultEnabled?: boolean;
  paths: PluginManifestSecretInputPath[];
};

export type PluginManifestConfigArgvPath =
  | string
  | { path: string; normalization: "trim-drop-empty" };

export type PluginManifestConfigContracts = {
  argvPaths?: PluginManifestConfigArgvPath[];
  compatibilityMigrationPaths?: string[];
  compatibilityRuntimePaths?: string[];
  dangerousFlags?: PluginManifestDangerousConfigFlag[];
  secretInputs?: PluginManifestSecretInputContracts;
};

export type PluginManifestCatalog = {
  featured?: boolean;
  order?: number;
  sidebar?: boolean;
};

export type PluginManifestTranscriptSource = {
  name?: string;
  autoStart?: Partial<
    Record<(typeof TRANSCRIPT_SOURCE_LOCATOR_FIELDS)[number], "optional" | "required">
  >;
};

export type PluginManifestRecipe = {
  kind: string;
  version: number;
  id: string;
  spec: Record<string, unknown>;
};

export type PluginManifestBackupResource = {
  disposition: "include" | "regenerable";
  scope: "state" | "agent";
  relativePath: string;
  profile?: "local-companion";
  databaseFamily?: "state";
};

export type DecisionProviderCapabilities = {
  questionTypes: ("boolean" | "choice" | "score")[];
  maxQuestions?: number;
  maxChoiceAlternatives?: number;
  maxScoreLevels?: number;
  maxInputTokens?: number;
  inputTokenScope?: "encoded-question" | "state-plus-each-criterion";
  requiresBooleanCriteria?: boolean;
  confidence?: "provider-specific" | "none";
};

export type PluginManifestDecisionModel = {
  provider: string;
  id: string;
  name: string;
  capabilities?: DecisionProviderCapabilities;
};

type PluginManifestReload = {
  turnHandover?: boolean;
};

export type PluginManifest = {
  id: string;
  configSchema: JsonSchemaObject;
  categories?: PluginCategorySlug[];
  homepage?: string;
  privacyPolicyUrl?: string;
  termsOfServiceUrl?: string;
  backupResources?: PluginManifestBackupResource[];
  requiresPlugins?: string[];
  enabledByDefault?: boolean;
  enabledByDefaultOnPlatforms?: PluginManifestDefaultPlatform[];
  generationOverlap?: boolean;
  legacyPluginIds?: string[];
  autoEnableWhenConfiguredProviders?: string[];
  kind?: PluginKind | PluginKind[];
  memoryBackends?: boolean;
  contextEngineIds?: string[];
  reload?: PluginManifestReload;
  channels?: string[];
  channelAccountKeyPolicies?: Record<string, ChannelAccountKeyPolicyInput>;
  providers?: string[];
  providerNames?: Record<string, string>;
  managesOwnAvailability?: boolean;
  providerCatalogEntry?: string;
  capabilityCatalogEntry?: string;
  modelSupport?: PluginManifestModelSupport;
  modelCatalog?: ModelCatalog;
  modelPricing?: PluginManifestModelPricing;
  modelIdNormalization?: PluginManifestModelIdNormalization;
  providerEndpoints?: PluginManifestProviderEndpoint[];
  providerRequest?: PluginManifestProviderRequest;
  secretProviderIntegrations?: Record<string, PluginManifestSecretProviderIntegration>;
  cliBackends?: string[];
  syntheticAuthRefs?: string[];
  nonSecretAuthMarkers?: string[];
  commandAliases?: PluginManifestCommandAlias[];
  cliCommands?: PluginManifestCliCommand[];
  providerUsageAuthEnvVars?: Record<string, string[]>;
  providerUsageProfileTypes?: Record<string, string[]>;
  providerAuthAliases?: Record<string, string | { provider: string; baseUrls: string[] }>;
  providerAuthChoices?: PluginManifestProviderAuthChoice[];
  activation?: PluginManifestActivation;
  setup?: PluginManifestSetup;
  doctorContract?: PluginManifestDoctorContract;
  doctorHealthChecks?: boolean;
  sessionRouteStateOwners?: DoctorSessionRouteStateOwner[];
  qaRunners?: PluginManifestQaRunner[];
  dashboard?: PluginManifestDashboard;
  controlUi?: PluginManifestControlUi;
  uiCapabilities?: PluginUiCapability[];
  themes?: PluginManifestTheme[];
  mcpServers?: Record<string, PluginManifestMcpServer>;
  skills?: string[];
  agentSkillsDir?: string;
  name?: string;
  description?: string;
  recommendedPrompts?: string[];
  catalog?: PluginManifestCatalog;
  version?: string;
  uiHints?: Record<string, PluginConfigUiHint>;
  configGroups?: ConfigUiGroup[];
  contracts?: PluginManifestContracts;
  decisionModels?: PluginManifestDecisionModel[];
  transcriptSources?: Record<string, PluginManifestTranscriptSource>;
  recipes?: PluginManifestRecipe[];
  mediaUnderstandingProviderMetadata?: Record<string, MediaUnderstandingProviderMetadata>;
  imageGenerationProviderMetadata?: Record<string, PluginManifestCapabilityProviderMetadata>;
  videoGenerationProviderMetadata?: Record<string, PluginManifestCapabilityProviderMetadata>;
  musicGenerationProviderMetadata?: Record<string, PluginManifestCapabilityProviderMetadata>;
  toolMetadata?: Record<string, PluginManifestToolMetadata>;
  configContracts?: PluginManifestConfigContracts;
  channelConfigs?: Record<string, PluginManifestChannelConfig>;
};

export type PluginManifestContracts = Partial<
  Record<(typeof PLUGIN_MANIFEST_CONTRACT_KEYS)[number], string[]>
>;

export type PluginManifestProviderBaseUrlGuard = {
  provider: string;
  defaultBaseUrl?: string;
  allowedBaseUrls: string[];
};

export type PluginManifestCapabilityProviderAuthSignal = {
  provider: string;
  providerBaseUrl?: PluginManifestProviderBaseUrlGuard;
};

export type PluginManifestCapabilityProviderModeConfigSignal = {
  path?: string;
  default?: string;
  allowed?: string[];
  disallowed?: string[];
};

export type PluginManifestCapabilityProviderConfigSignal = {
  rootPath: string;
  overlayPath?: string;
  overlayMapPath?: string;
  required?: string[];
  requiredAny?: string[];
  mode?: PluginManifestCapabilityProviderModeConfigSignal;
};

export type PluginManifestCapabilityProviderMetadata = {
  aliases?: string[];
  authProviders?: string[];
  authSignals?: PluginManifestCapabilityProviderAuthSignal[];
  configSignals?: PluginManifestCapabilityProviderConfigSignal[];
  referenceAudioInputs?: boolean;
};

export type PluginManifestToolMetadata = PluginManifestCapabilityProviderMetadata & {
  optional?: boolean;
  profiles?: PluginManifestToolProfile[];
  replaySafe?: boolean;
  sideEffecting?: boolean;
  loading?: "always" | "deferred";
  policyOperations?: string[];
  readOnlyActions?: string[];
};

export type PluginManifestToolProfile = "minimal" | "coding" | "messaging" | "full";

export type PluginManifestProviderAuthChoice = {
  provider: string;
  method: string;
  choiceId: string;
  modelTarget?: "utility";
  platforms?: NodeJS.Platform[];
  choiceLabel?: string;
  choiceHint?: string;
  icon?: string;
  website?: string;
  docsUrl?: string;
  assistantPriority?: number;
  assistantVisibility?: "visible" | "manual-only" | "detected-only";
  deprecatedChoiceIds?: string[];
  groupId?: string;
  groupLabel?: string;
  groupHint?: string;
  onboardingFeatured?: boolean;
  onboardingFree?: boolean;
  optionKey?: string;
  cliFlag?: string;
  cliOption?: string;
  cliDescription?: string;
  appGuidedSecret?: boolean;
  personalAccount?: boolean;
  appGuidedActionLabel?: string;
  appGuidedAuth?: "oauth" | "device-code";
  credentialOnly?: boolean;
  channelLogin?: { aliases?: string[] };
  onboardingScopes?: PluginManifestOnboardingScope[];
  appGuidedDiscovery?: boolean;
};

export type PluginManifestOnboardingScope =
  | "text-inference"
  | "image-generation"
  | "music-generation";
