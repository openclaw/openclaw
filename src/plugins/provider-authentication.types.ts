import type {
  ApiKeyCredential,
  AuthProfileCredential,
  OAuthCredential,
} from "../agents/auth-profiles/types.js";
import type { PromptMode } from "../agents/system-prompt.types.js";
import type {
  ModelDefinitionConfig,
  ModelProviderConfig,
  ModelProviderConfigInput,
  SecretInput,
} from "../config/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { RuntimeEnv } from "../runtime.js";
import type { WizardPrompter } from "../wizard/prompts.js";
import type { PluginManifestOnboardingScope } from "./manifest-types.js";
import type {
  ProviderAuthOptionBag,
  ProviderNonInteractiveApiKeyCredentialParams,
  ProviderNonInteractiveApiKeyResult,
  ProviderResolveNonInteractiveApiKeyParams,
  SecretInputMode,
} from "./provider-auth-types.js";
import type { createVpsAwareOAuthHandlers } from "./provider-oauth-flow.js";
import type { PluginRuntime } from "./runtime/types.js";

export type ProviderAuthProfile = {
  profileId: string;
  credential: AuthProfileCredential;
  secretStorage?: {
    kind: "store";
    namePrefix: string;
  };
};

type HeaderPatch<T> = Omit<T, "headers"> & {
  headers?: Record<string, SecretInput | undefined>;
};

export type ProviderAuthResult = {
  profiles: ProviderAuthProfile[];
  configPatch?: Omit<Partial<OpenClawConfig>, "models"> & {
    models?: Omit<NonNullable<OpenClawConfig["models"]>, "providers"> & {
      providers?: Record<
        string,
        Omit<HeaderPatch<ModelProviderConfigInput>, "request" | "models"> & {
          models?: Array<
            Pick<ModelDefinitionConfig, "id" | "name"> & Partial<ModelDefinitionConfig>
          >;
          request?: HeaderPatch<NonNullable<ModelProviderConfigInput["request"]>>;
        }
      >;
    };
  };
  defaultModel?: string;
  agentRuntimeId?: string;
  notes?: string[];
  replaceDefaultModels?: boolean;
};

export type ProviderAuthContext = {
  config: OpenClawConfig;
  existingProfiles?: readonly ProviderAuthProfile[];
  credentialOnly?: boolean;
  env?: NodeJS.ProcessEnv;
  agentDir?: string;
  workspaceDir?: string;
  prompter: WizardPrompter;
  runtime: RuntimeEnv;
  signal?: AbortSignal;
  assertCurrent?: () => void;
  opts?: ProviderAuthOptionBag;
  secretInputMode?: SecretInputMode;
  allowSecretRefPrompt?: boolean;
  isRemote: boolean;
  openUrl: (url: string) => Promise<void>;
  nodes?: {
    list: PluginRuntime["nodes"]["list"];
    invoke: (
      params: Omit<
        Parameters<PluginRuntime["nodes"]["invoke"]>[0],
        "scopes" | "sessionKey" | "assertCurrent"
      >,
    ) => Promise<unknown>;
  };
  oauth: {
    createVpsAwareHandlers: typeof createVpsAwareOAuthHandlers;
    authorize?: (params: {
      state: string;
      timeoutMs: number;
      buildAuthorizationUrl: (redirectUrl: string) => string;
    }) => Promise<{ code: string; state: string; iss?: string }>;
  };
};

export type ProviderAuthMethodNonInteractiveContext = {
  authChoice: string;
  config: OpenClawConfig;
  baseConfig: OpenClawConfig;
  opts: ProviderAuthOptionBag;
  runtime: RuntimeEnv;
  agentDir?: string;
  workspaceDir?: string;
  resolveApiKey: (
    params: ProviderResolveNonInteractiveApiKeyParams,
  ) => Promise<ProviderNonInteractiveApiKeyResult | null>;
  toApiKeyCredential: (
    params: ProviderNonInteractiveApiKeyCredentialParams,
  ) => ApiKeyCredential | null;
};

export type ProviderAppGuidedSetupContext = {
  config: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  workspaceDir?: string;
  signal?: AbortSignal;
};

export type ProviderAppGuidedSetupCandidate = {
  modelRef: string;
  detail?: string;
};

export type ProviderAppGuidedSetup = {
  detectAvailability?: (ctx: ProviderAppGuidedSetupContext) => Promise<boolean>;
  detect: (ctx: ProviderAppGuidedSetupContext) => Promise<ProviderAppGuidedSetupCandidate | null>;
  prepare: (
    ctx: ProviderAppGuidedSetupContext & { modelRef: string },
  ) => Promise<ProviderAuthResult | null>;
};

type ProviderAuthRevokeContext = {
  profileId: string;
  credential: OAuthCredential;
  config: OpenClawConfig;
  signal: AbortSignal;
};

export type ProviderAuthMethod = {
  id: string;
  label: string;
  hint?: string;
  kind: "oauth" | "api_key" | "token" | "device_code" | "custom";
  starterModel?: string;
  credentialImport?: {
    migrationProviderId: string;
    itemId: string;
    credentialKind: "oauth" | "api_key" | "token";
  };
  wizard?: ProviderPluginWizardSetup;
  matchesPersonalAccount?: (
    credential: AuthProfileCredential,
    existing: AuthProfileCredential,
  ) => boolean;
  matchesSharedAccount?: ProviderAuthMethod["matchesPersonalAccount"];
  canReplaceGeneratedProfile?: (
    credential: AuthProfileCredential,
    existing: AuthProfileCredential,
  ) => boolean;
  /** Reconnect a CLI's own login without importing a profile or selecting a model. */
  runNativeLogin?: (ctx: {
    /** Call synchronously before delivering the private answer to the credential owner. */
    beforePersistentEffect: () => void;
    signal: AbortSignal;
    openUrl: ProviderAuthContext["openUrl"];
    prompter: Pick<WizardPrompter, "text">;
  }) => Promise<void>;
  run: (ctx: ProviderAuthContext) => Promise<ProviderAuthResult>;
  runNonInteractive?: (
    ctx: ProviderAuthMethodNonInteractiveContext,
  ) => Promise<OpenClawConfig | null>;
  validateNonInteractive?: (
    ctx: Omit<ProviderAuthMethodNonInteractiveContext, "toApiKeyCredential">,
  ) => Promise<boolean>;
  appGuidedSetup?: ProviderAppGuidedSetup;
  revoke?: (ctx: ProviderAuthRevokeContext) => Promise<void>;
  disconnectLabel?: string;
  accountManagementUrl?: string;
  accountManagementLabel?: string;
};

export type ProviderPluginWizardSetup = {
  modelTarget?: "utility";
  choiceId?: string;
  choiceLabel?: string;
  choiceHint?: string;
  assistantPriority?: number;
  assistantVisibility?: "visible" | "manual-only" | "detected-only";
  onboardingFeatured?: boolean;
  groupId?: string;
  groupLabel?: string;
  groupHint?: string;
  methodId?: string;
  onboardingScopes?: PluginManifestOnboardingScope[];
  modelAllowlist?: {
    allowedKeys?: string[];
    initialSelections?: string[];
    loadCatalog?: boolean;
    message?: string;
  };
  modelSelection?: {
    promptWhenAuthChoiceProvided?: boolean;
    allowKeepCurrent?: boolean;
  };
};

export type ProviderPluginWizardModelPicker = {
  label?: string;
  hint?: string;
  methodId?: string;
};

export type ProviderPluginWizard = {
  setup?: ProviderPluginWizardSetup;
  modelPicker?: ProviderPluginWizardModelPicker;
};

export type ProviderOAuthProfileIdRepair = {
  legacyProfileId?: string;
  promptLabel?: string;
};

export type ProviderModelSelectedContext = {
  config: OpenClawConfig;
  modelIdsBeforeSetup?: readonly string[];
  model: string;
  prompter: WizardPrompter;
  agentDir?: string;
  workspaceDir?: string;
};

export type ProviderDeferSyntheticProfileAuthContext = {
  config?: OpenClawConfig;
  provider: string;
  providerConfig?: ModelProviderConfig;
  resolvedApiKey?: string;
};

export type ProviderSystemPromptContributionContext = {
  config?: OpenClawConfig;
  agentDir?: string;
  workspaceDir?: string;
  provider: string;
  modelId: string;
  promptMode: PromptMode;
  runtimeChannel?: string;
  runtimeCapabilities?: string[];
  agentId?: string;
  profilePromptOrigins?: Readonly<{
    instructions?: string;
    runtimeInstructions?: string;
    sectionReplacements?: Readonly<
      Partial<Record<"interaction_style" | "tool_call_style" | "execution_bias", string>>
    >;
  }>;
  trigger?: "cron" | "event" | "heartbeat" | "manual" | "memory" | "overflow" | "user";
};

export type ProviderTransformSystemPromptContext = ProviderSystemPromptContributionContext & {
  systemPrompt: string;
};
