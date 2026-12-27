import { resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import { resolveSharedMainAuthLoginTarget } from "../../agents/auth-profiles/shared-login-target.js";
import { normalizeProviderId } from "../../agents/model-ref-shared.js";
import { formatCliCommand } from "../../cli/command-format.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../../config/config.js";
import { normalizePluginsConfig } from "../../plugins/config-state.js";
import { loadManifestMetadataSnapshot } from "../../plugins/manifest-contract-eligibility.js";
import { resolveManifestOwnerBasePolicyBlock } from "../../plugins/manifest-owner-policy.js";
import { resolveProviderMatch } from "../../plugins/provider-auth-choice-helpers.js";
import { isProviderAuthChoicePlatformSupported } from "../../plugins/provider-auth-choices.js";
import { resolveOwningPluginIdsForProvider } from "../../plugins/providers.js";
import { resolvePluginProvidersCore } from "../../plugins/providers.runtime.js";
import {
  resolvePluginSetupProviderCore,
  resolvePluginSetupRegistry,
} from "../../plugins/setup-registry.js";
import type { ProviderPlugin } from "../../plugins/types.js";
import { normalizeManualAuthProvider } from "./auth-manual-input.js";
import { loadValidConfigSnapshotOrThrow, resolveModelsTargetAgent } from "./shared.js";

export function listProvidersWithTokenMethods(providers: ProviderPlugin[]): ProviderPlugin[] {
  return providers.filter((provider) => provider.auth.some((method) => method.kind === "token"));
}

export function resolveRequestedLoginProviderOrThrow(
  providers: ProviderPlugin[],
  rawProvider?: string,
): ProviderPlugin | null {
  const requested = rawProvider?.trim();
  if (!requested) {
    return null;
  }
  const matched = resolveProviderMatch(providers, requested);
  if (matched) {
    return matched;
  }
  const available = providers
    .map((provider) => provider.id)
    .filter(Boolean)
    .toSorted((a, b) => a.localeCompare(b));
  const availableText = available.length > 0 ? available.join(", ") : "(none)";
  throw new Error(
    `Unknown provider "${requested}". Loaded providers: ${availableText}. Verify plugins via \`${formatCliCommand("openclaw plugins list --json")}\`.`,
  );
}

export type ResolvedModelsAuthContext = {
  config: OpenClawConfig;
  configSnapshot: ConfigFileSnapshot;
  agentId: string;
  sharedCredentials: boolean;
  agentDir: string;
  workspaceDir: string;
  providers: ProviderPlugin[];
};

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

export function resolveAllowlistBlockedProviderHint(params: {
  provider: string;
  config: OpenClawConfig;
  workspaceDir: string;
  canSignInWith?: (config: OpenClawConfig) => boolean;
}): string | undefined {
  try {
    const { config, workspaceDir, canSignInWith } = params;
    const provider = normalizeProviderId(params.provider);
    const { declaredProviderOwners, manifestRegistry, byPluginId } = loadManifestMetadataSnapshot({
      config,
      workspaceDir,
    });
    const owners =
      declaredProviderOwners.get(provider) ??
      resolveOwningPluginIdsForProvider({ provider, manifestRegistry }) ??
      [];
    const normalizedConfig = normalizePluginsConfig(config.plugins);
    const blocked = [...owners]
      .flatMap((id) => byPluginId.get(id) ?? [])
      .filter((plugin) => {
        if (
          resolveManifestOwnerBasePolicyBlock({ plugin, normalizedConfig }) !== "not-in-allowlist"
        ) {
          return false;
        }
        if (canSignInWith) {
          const allow = [...normalizedConfig.allow, plugin.id];
          return canSignInWith({ ...config, plugins: { ...config.plugins, allow } });
        }
        const declared = plugin.providerAuthChoices ?? [];
        const own = declared.filter((choice) => normalizeProviderId(choice.provider) === provider);
        const credentialOnly = plugin.setup?.providers?.some(
          (setup) => normalizeProviderId(setup.id) === provider && setup.authMethods?.length,
        );
        if (own.length === 0 && credentialOnly) {
          return false;
        }
        const choices = own.length > 0 ? own : declared;
        return choices.length > 0
          ? choices.some((choice) => isProviderAuthChoicePlatformSupported(choice.platforms))
          : plugin.origin !== "bundled";
      });
    const installed = blocked.filter((plugin) => plugin.origin !== "workspace");
    const names = (installed.length > 0 ? installed : blocked).map(
      (plugin) => `"${plugin.id}"${plugin.origin === "workspace" ? " (workspace plugin)" : ""}`,
    );
    if (names.length === 0) {
      return undefined;
    }
    const add =
      names.length === 1
        ? `Add ${names[0]}`
        : `More than one plugin provides it: ${names.join(", ")}. Add the one you want`;
    return `Provider "${params.provider}" is installed but blocked by \`plugins.allow\`. ${add} to \`plugins.allow\`, then retry. The provider and method are checked once the plugin loads.`;
  } catch {
    return undefined;
  }
}
