import { resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import { resolveSharedMainAuthLoginTarget } from "../../agents/auth-profiles/shared-login-target.js";
import { normalizeProviderId } from "../../agents/model-ref-shared.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../../config/config.js";
import { resolvePluginProvidersCore } from "../../plugins/providers.runtime.js";
import {
  resolvePluginSetupProviderCore,
  resolvePluginSetupRegistry,
} from "../../plugins/setup-registry.js";
import type { ProviderPlugin } from "../../plugins/types.js";
import { normalizeManualAuthProvider } from "./auth-manual-input.js";
import { loadValidConfigSnapshotOrThrow, resolveModelsTargetAgent } from "./shared.js";

export type ResolvedModelsAuthContext = {
  config: OpenClawConfig;
  configSnapshot: ConfigFileSnapshot;
  agentId: string;
  /** `main` named the shared credential store outside the agent roster. */
  sharedCredentials: boolean;
  agentDir: string;
  workspaceDir: string;
  providers: ProviderPlugin[];
};

/** Resolves the credential target and the auth providers for a models auth command. */
export async function resolveModelsAuthContext(params?: {
  requestedProvider?: string;
  rawAgentId?: string | null;
  config?: OpenClawConfig;
  ownerPluginId?: string;
}): Promise<ResolvedModelsAuthContext> {
  const configSnapshot = await loadValidConfigSnapshotOrThrow();
  const config = params?.config ?? configSnapshot.runtimeConfig;
  const sharedTarget = resolveSharedMainAuthLoginTarget(config, params?.rawAgentId);
  const { agentId, agentDir } =
    sharedTarget ??
    resolveModelsTargetAgent(config, params?.rawAgentId ?? undefined, { kind: "mutation" });
  const workspaceDir = resolveAgentWorkspaceDir(config, agentId);
  const requestedProvider = params?.requestedProvider?.trim();
  const providerRef = requestedProvider
    ? normalizeManualAuthProvider(requestedProvider)
    : undefined;
  // Auth setup also runs inside the Gateway; discovery must not replace its live registry.
  const providers = resolvePluginProvidersCore({
    config,
    workspaceDir,
    mode: "setup",
    includeUntrustedWorkspacePlugins: false,
    ...(params?.ownerPluginId ? { onlyPluginIds: [params.ownerPluginId] } : {}),
    ...(providerRef ? { providerRefs: [providerRef] } : {}),
  });
  const ownerPluginId = params?.ownerPluginId;
  let authProviders: ProviderPlugin[];
  if (!ownerPluginId && providerRef) {
    const setupProvider = resolvePluginSetupProviderCore({
      provider: providerRef,
      config,
      workspaceDir,
    });
    authProviders = setupProvider ? [setupProvider] : [...providers];
  } else {
    const setupProviders = resolvePluginSetupRegistry({
      config,
      workspaceDir,
      ...(ownerPluginId ? { pluginIds: [ownerPluginId] } : {}),
    }).providers.map((entry) => entry.provider);
    const setupById = new Map(
      setupProviders.map((provider) => [normalizeProviderId(provider.id), provider] as const),
    );
    const existing = new Set(providers.map((provider) => normalizeProviderId(provider.id)));
    authProviders = [
      ...providers.map((provider) => setupById.get(normalizeProviderId(provider.id)) ?? provider),
      ...setupProviders.filter((provider) => !existing.has(normalizeProviderId(provider.id))),
    ];
  }
  return {
    config,
    configSnapshot,
    agentId,
    sharedCredentials: Boolean(sharedTarget),
    agentDir,
    workspaceDir,
    providers: authProviders,
  };
}
