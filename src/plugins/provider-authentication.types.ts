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
  /** Request host-owned SecretRef materialization at the final persistence boundary. */
  secretStorage?: {
    /** Final persistence target. The inline credential remains available for staged validation. */
    kind: "store";
    /** Environment-style prefix used for the host-owned secret-store entry. */
    namePrefix: string;
  };
};

type HeaderPatch<T> = Omit<T, "headers"> & {
  headers?: Record<string, SecretInput | undefined>;
};

/** Standard result payload returned by provider auth methods. */
export type ProviderAuthResult = {
  profiles: ProviderAuthProfile[];
  /**
   * Optional config patch to merge after credentials are written.
   *
   * Use this for provider-owned onboarding defaults such as
   * `models.providers.<id>` entries, default aliases, or agent model helpers.
   * The caller still persists auth-profile bindings separately.
   * Undefined header entries delete superseded credentials during the merge.
   */
  configPatch?: Omit<Partial<OpenClawConfig>, "models"> & {
    models?: Omit<NonNullable<OpenClawConfig["models"]>, "providers"> & {
      providers?: Record<
        string,
        Omit<HeaderPatch<ModelProviderConfigInput>, "request" | "models"> & {
          // Authored overrides need not pin defaults from the discovered catalog.
          models?: Array<
            Pick<ModelDefinitionConfig, "id" | "name"> & Partial<ModelDefinitionConfig>
          >;
          request?: HeaderPatch<NonNullable<ModelProviderConfigInput["request"]>>;
        }
      >;
    };
  };
  defaultModel?: string;
  /** Setup routes the selected agent's model through this runtime, without changing global defaults. */
  agentRuntimeId?: string;
  notes?: string[];
  /**
   * Opt in to replace `agents.defaults.models` wholesale with the patch map.
   * Default behavior merges the map so other providers' entries survive.
   * Set only from migrations that intentionally rename/remove model keys.
   */
  replaceDefaultModels?: boolean;
};

/** An inactive native enrollment. No credential, filesystem path, or browser URL crosses setup. */
export type ProviderNativeEnrollmentStage = Readonly<{
  runtimeId: string;
  generation: string;
  /** Release staging resources without relying on the retired sign-in generation. */
  release: (disposition: "discard" | "retain") => Promise<void>;
}>;

export type NativeSetupViewerOpener = (source: {
  openStream: (signal: AbortSignal) => Promise<import("node:stream").Duplex>;
  /** An explicit handoff back to the wizard, not an assertion of provider success. */
  confirm?: { message: string; label: string };
}) => { signal: AbortSignal; close: () => void; confirmed?: Promise<boolean> };

/** Interactive auth context passed to provider login/setup methods. */
export type ProviderAuthContext = {
  config: OpenClawConfig;
  /** Host-authorized profiles available for reconnect; personal flows supply only their owner's selection. */
  existingProfiles?: readonly ProviderAuthProfile[];
  /** Save connection credentials without discovering or selecting a starter model. */
  credentialOnly?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Canonical configured agent, when supplied by app-guided setup. Not an authority grant. */
  agentId?: string;
  /** Hand a pending native enrollment to its authenticated setup owner, once. */
  stageNativeEnrollment?: (stage: ProviderNativeEnrollmentStage) => void;
  /** Operator-only sign-in display for this exact live wizard; no ordinary desktop access. */
  openNativeSetupViewer?: NativeSetupViewerOpener;
  agentDir?: string;
  workspaceDir?: string;
  prompter: WizardPrompter;
  runtime: RuntimeEnv;
  /** Cancels browser callbacks, device polling, and other app-owned auth work. */
  signal?: AbortSignal;
  /** Personal-account methods must recheck live caller authority immediately before external effects. */
  assertCurrent?: () => void;
  /**
   * Optional onboarding CLI options that triggered this auth flow.
   *
   * Present for setup/configure/auth-choice flows so provider methods can
   * honor preseeded flags like `--openai-api-key` or generic
   * `--token/--token-provider` pairs. Direct `models auth login` usually
   * leaves this undefined.
   */
  opts?: ProviderAuthOptionBag;
  /**
   * Onboarding secret persistence preference.
   *
   * Interactive wizard flows set this when the caller explicitly requested
   * plaintext or env/file/exec/store ref storage. Ad-hoc `models auth login` flows
   * usually leave it undefined.
   */
  secretInputMode?: SecretInputMode;
  /**
   * Whether the provider auth flow should offer the onboarding secret-storage
   * mode picker when `secretInputMode` is unset.
   *
   * This is true for onboarding/configure flows and false for direct
   * `models auth` commands, which should keep a tighter, provider-owned prompt
   * surface.
   */
  allowSecretRefPrompt?: boolean;
  isRemote: boolean;
  openUrl: (url: string) => Promise<void>;
  /**
   * Paired nodes, present only when sign-in runs inside the Gateway (absent in offline CLI login).
   * Invocations go through Gateway `node.invoke` policy with the sign-in caller's authority.
   */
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

/** Read-only context for app-guided discovery of already available inference. */
export type ProviderAppGuidedSetupContext = {
  config: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  workspaceDir?: string;
  signal?: AbortSignal;
};

export type ProviderAppGuidedSetupCandidate = {
  /** Canonical provider/model reference returned unchanged during activation. */
  modelRef: string;
  /** Optional provider-owned detail shown beside the auth-choice label. */
  detail?: string;
};

export type ProviderAppGuidedSetup = {
  /**
   * Report whether the provider's local service is reachable, even when no
   * model is suitable for automatic activation. This probe must be read-only.
   */
  detectAvailability?: (ctx: ProviderAppGuidedSetupContext) => Promise<boolean>;
  /** Detection is read-only: no model pull, download, login, or config write. */
  detect: (ctx: ProviderAppGuidedSetupContext) => Promise<ProviderAppGuidedSetupCandidate | null>;
  /** Recheck one detected model and return the config required for a live probe. */
  prepare: (
    ctx: ProviderAppGuidedSetupContext & { modelRef: string },
  ) => Promise<ProviderAuthResult | null>;
};

/** Context passed to an auth method's `revoke` hook for one saved sign-in. */
type ProviderAuthRevokeContext = {
  profileId: string;
  credential: OAuthCredential;
  config: OpenClawConfig;
  /** Aborts when the Gateway's revoke deadline passes. */
  signal: AbortSignal;
};

export type ProviderAuthMethod = {
  id: string;
  label: string;
  hint?: string;
  kind: "oauth" | "api_key" | "token" | "device_code" | "custom";
  /** Provider-owned model used to validate app-guided secret setup. */
  starterModel?: string;
  /** One-time import attempted only after the user starts this login method. */
  credentialImport?: {
    migrationProviderId: string;
    itemId: string;
    credentialKind: "oauth" | "api_key" | "token";
  };
  /**
   * Optional wizard/onboarding metadata for this specific auth method.
   *
   * Use this when one provider exposes multiple setup entries (for example API
   * key + OAuth, or region-specific login flows). OpenClaw uses this to expose
   * method-specific auth choices while keeping the provider id stable.
   */
  wizard?: ProviderPluginWizardSetup;
  /** Proven provider identity for reconnecting an owned personal account; absent means a new slot. */
  matchesPersonalAccount?: (
    credential: AuthProfileCredential,
    existing: AuthProfileCredential,
  ) => boolean;
  /** Match a shared-store reconnect; defaults to matchesPersonalAccount when absent. */
  matchesSharedAccount?: ProviderAuthMethod["matchesPersonalAccount"];
  /** Whether shared login may replace an occupied generated profile ID when no reconnect matched. */
  canReplaceGeneratedProfile?: (
    credential: AuthProfileCredential,
    existing: AuthProfileCredential,
  ) => boolean;
  run: (ctx: ProviderAuthContext) => Promise<ProviderAuthResult>;
  runNonInteractive?: (
    ctx: ProviderAuthMethodNonInteractiveContext,
  ) => Promise<OpenClawConfig | null>;
  /** Side-effect-free prerequisite validation used before destructive reset handling. */
  validateNonInteractive?: (
    ctx: Omit<ProviderAuthMethodNonInteractiveContext, "toApiKeyCredential">,
  ) => Promise<boolean>;
  /** Provider-owned local model discovery for the shared guided setup ladder. */
  appGuidedSetup?: ProviderAppGuidedSetup;
  /**
   * Revoke a saved OAuth sign-in's grant at the provider. Its presence enables the
   * Disconnect action. Resolve when the grant is revoked or already invalid; OpenClaw
   * then deletes the saved profile. Throw an Error with a user-facing message when the
   * grant may still be active; OpenClaw keeps the profile and shows that message.
   */
  revoke?: (ctx: ProviderAuthRevokeContext) => Promise<void>;
  /** Disconnect action label, for example "Disconnect Example Account". Defaults to "Disconnect account". */
  disconnectLabel?: string;
  /** HTTPS page where the person reviews or removes apps connected to their provider account. */
  accountManagementUrl?: string;
  /** Link text for `accountManagementUrl`. Defaults to "Manage connected apps". */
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
  /**
   * Interactive onboarding surfaces where this auth choice should appear.
   * Defaults to `["text-inference"]` when omitted.
   */
  onboardingScopes?: PluginManifestOnboardingScope[];
  /**
   * Optional model-allowlist prompt policy applied after this auth choice is
   * selected in configure/onboarding flows.
   *
   * Keep this UI-facing and static. Provider logic that needs runtime state
   * should stay in `run`/`runNonInteractive`.
   */
  modelAllowlist?: {
    allowedKeys?: string[];
    initialSelections?: string[];
    loadCatalog?: boolean;
    message?: string;
  };
  /**
   * Optional default-model prompt policy for this auth/setup choice.
   *
   * Use this when selecting the auth choice should still force a model picker
   * even if the choice was preseeded via CLI/configure, or when "keep current"
   * would skip required provider-owned post-selection work.
   */
  modelSelection?: {
    promptWhenAuthChoiceProvided?: boolean;
    allowKeepCurrent?: boolean;
  };
};

/** Optional model-picker metadata shown in interactive provider selection flows. */
export type ProviderPluginWizardModelPicker = {
  label?: string;
  hint?: string;
  methodId?: string;
};

/** UI metadata that lets provider plugins appear in onboarding and configure flows. */
export type ProviderPluginWizard = {
  setup?: ProviderPluginWizardSetup;
  modelPicker?: ProviderPluginWizardModelPicker;
};

export type ProviderOAuthProfileIdRepair = {
  /**
   * Legacy OAuth profile id to migrate away from.
   *
   * When omitted, OpenClaw falls back to `<provider>:default`.
   */
  legacyProfileId?: string;
  /**
   * Optional custom doctor prompt label.
   *
   * Defaults to the provider label when omitted.
   */
  promptLabel?: string;
};

export type ProviderModelSelectedContext = {
  config: OpenClawConfig;
  /** IDs already configured for this provider before onboarding offered new model rows. */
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
  /** Present for an authoritative profile, including fields explicitly cleared with null. */
  profilePromptOrigins?: Readonly<{
    instructions?: string;
    sectionReplacements?: Readonly<
      Partial<Record<"interaction_style" | "tool_call_style" | "execution_bias", string>>
    >;
  }>;
  trigger?: "cron" | "event" | "heartbeat" | "manual" | "memory" | "overflow" | "user";
};

export type ProviderTransformSystemPromptContext = ProviderSystemPromptContributionContext & {
  systemPrompt: string;
};
