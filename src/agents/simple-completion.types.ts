import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { Model } from "../llm/types.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import type { ResolvedProviderAuth } from "./model-auth.js";
import type { PreparedModelRuntimeSnapshot } from "./prepared-model-runtime.js";
import type { SimpleCompletionModelResolver } from "./simple-completion-scope.js";

export type PrepareModelWithCredentialsParams = {
  cfg: OpenClawConfig | undefined;
  agentId?: string;
  provider: string;
  modelId: string;
  modelIdSource?: "input" | "selected";
  agentDir?: string;
  profileId?: string;
  preferredProfile?: string;
  authStore?: AuthProfileStore;
  onAuthStore?: (store: AuthProfileStore) => void;
  credentialScopedModelMetadata?: boolean;
  allowMissingApiKeyModes?: ReadonlyArray<ResolvedProviderAuth["mode"]>;
  allowBundledStaticCatalogFallback?: boolean;
  skipAgentDiscovery?: boolean;
  bindAuthOwner?: boolean;
  modelResolver?: SimpleCompletionModelResolver;
  selectedModelStores?: boolean;
  signal?: AbortSignal;
  preparedModelRuntime?: PreparedModelRuntimeSnapshot;
  workspaceDir?: string;
  agentRuntimeId?: string;
  transport?: "simple-completion" | "provider-stream";
};

export type PrepareSimpleCompletionModelParams = PrepareModelWithCredentialsParams & {
  workerInferenceAuthority?: { assertCurrent: () => void };
};

export type PreparedSimpleCompletionModel =
  | {
      model: Model;
      auth: ResolvedProviderAuth;
      sourceAuthFingerprint?: string;
    }
  | {
      error: string;
      auth?: ResolvedProviderAuth;
      cause?: unknown;
    };

export type AgentSimpleCompletionSelection = {
  provider: string;
  modelId: string;
  runtimeProvider?: string;
  profileId?: string;
  agentDir: string;
};

export type PreparedSimpleCompletionModelForAgent =
  | (Extract<PreparedSimpleCompletionModel, { model: Model }> & {
      selection: AgentSimpleCompletionSelection;
    })
  | (Extract<PreparedSimpleCompletionModel, { error: string }> & {
      selection?: AgentSimpleCompletionSelection;
    });

export type PrepareSimpleCompletionModelForAgentParams = {
  cfg: OpenClawConfig;
  agentId: string;
  agentDir?: string;
  modelRef?: string;
  useUtilityModel?: boolean | "required";
  preferredProfile?: string;
  allowMissingApiKeyModes?: ReadonlyArray<ResolvedProviderAuth["mode"]>;
  allowBundledStaticCatalogFallback?: boolean;
  /** @deprecated no-op; kept for plugin-SDK source compatibility, remove at next SDK-breaking window. */
  useAsyncModelResolution?: boolean;
  skipAgentDiscovery?: boolean;
  bindAuthOwner?: boolean;
  modelResolver?: SimpleCompletionModelResolver;
  signal?: AbortSignal;
};
