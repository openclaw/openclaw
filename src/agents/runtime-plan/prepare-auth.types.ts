import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type {
  ProviderModelRouteAuthRequirement,
  ProviderModelRouteSource,
  ProviderResolveModelRoutesContext,
  ProviderRouteOverridePresence,
} from "../../plugin-sdk/provider-model-types.js";
import type { PluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.types.js";
import type { ProviderResolveAuthProfileIdContext } from "../../plugins/provider-runtime.types.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import type { AgentRuntimeCredentialSource } from "./credential-source.types.js";

export type SavedSubscription = {
  profileId: string;
  authRequirement: ProviderModelRouteAuthRequirement;
};

export type PrepareAgentRuntimeAuthPlanParams = {
  rateLimitRotation?: {
    provider: string;
    modelId: string;
    previousProfileId?: string;
    profileId?: string;
    source?: AgentRuntimeCredentialSource;
  };
  provider: string;
  modelId: string;
  modelApi?: string | null;
  modelBaseUrl?: unknown;
  observedRoutes?: readonly ProviderModelRouteSource[];
  requestTransportOverrides?: ProviderRouteOverridePresence;
  config?: OpenClawConfig;
  agentId?: string;
  routeIntent?: ProviderResolveModelRoutesContext["routeIntent"];
  env?: NodeJS.ProcessEnv;
  agentDir?: string;
  workspaceDir?: string;
  metadataSnapshot?: PluginMetadataSnapshot;
  authProfileStore?: AuthProfileStore;
  sessionAuthProfileId?: string;
  savedSubscription?: SavedSubscription;
  requiredAuthProfileId?: string;
  sessionAuthProfileSource?: "auto" | "user" | "user-link";
  allowAuthProfileFallback?: boolean;
  harnessId?: string;
  harnessRuntime?: string;
  harnessAuthBootstrap?: "harness";
  allowHarnessAuthProfileForwarding?: boolean;
  allowTransientCooldownProbe?: boolean;
  resolveProviderPreferredProfileId?(
    context: ProviderResolveAuthProfileIdContext,
  ): string | undefined;
};
