import { resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import { resolveSharedMainAuthLoginTarget } from "../../agents/auth-profiles/shared-login-target.js";
import { normalizeProviderId } from "../../agents/model-ref-shared.js";
import { isCliProvider } from "../../agents/model-selection-cli.js";
import { formatCliCommand } from "../../cli/command-format.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../../config/config.js";
import { normalizePluginsConfig } from "../../plugins/config-state.js";
import { loadManifestMetadataSnapshot } from "../../plugins/manifest-contract-eligibility.js";
import { resolveManifestOwnerBasePolicyBlock } from "../../plugins/manifest-owner-policy.js";
import { normalizePluginPolicyId } from "../../plugins/plugin-policy-id.js";
import { resolveProviderMatch } from "../../plugins/provider-auth-choice-helpers.js";
import { resolveManifestDeclaredProviderAuthChoices } from "../../plugins/provider-auth-choices.js";
import {
  isProviderCliLoginChoiceStartable,
  matchesProviderLoginMethod,
} from "../../plugins/provider-login-options.js";
import {
  resolveDiscoverableProviderOwnerPluginIds,
  resolveOwningPluginIdsForProvider,
} from "../../plugins/providers.js";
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
  method?: string;
  mode: "gateway" | "offline";
}): string | undefined {
  try {
    const normalized = normalizeProviderId(params.provider);
    const snapshot = loadManifestMetadataSnapshot({
      config: params.config,
      workspaceDir: params.workspaceDir,
    });
    const ownerIds =
      snapshot.declaredProviderOwners.get(normalized) ??
      resolveOwningPluginIdsForProvider({
        provider: normalized,
        config: params.config,
        workspaceDir: params.workspaceDir,
        manifestRegistry: snapshot.manifestRegistry,
      }) ??
      [];
    const normalizedConfig = normalizePluginsConfig(params.config.plugins);
    const allowing = (ids: readonly string[]): OpenClawConfig => ({
      ...params.config,
      plugins: {
        ...params.config.plugins,
        allow: [...new Set([...normalizedConfig.allow, ...ids.map(normalizePluginPolicyId)])],
      },
    });
    const originOf = (id: string) => snapshot.byPluginId.get(id)?.origin;
    let blockedOwners = [...ownerIds].filter((id) => {
      const plugin = snapshot.byPluginId.get(id);
      if (!plugin) {
        return false;
      }
      return (
        resolveManifestOwnerBasePolicyBlock({ plugin, normalizedConfig }) === "not-in-allowlist"
      );
    });
    if (params.mode === "offline" && blockedOwners.length > 0) {
      blockedOwners = resolveDiscoverableProviderOwnerPluginIds({
        config: allowing(blockedOwners),
        workspaceDir: params.workspaceDir,
        pluginIds: blockedOwners,
        registry: snapshot.index,
        manifestRegistry: snapshot.manifestRegistry,
      });
      const installedOwners = blockedOwners.filter((id) => originOf(id) !== "workspace");
      blockedOwners = installedOwners.length > 0 ? installedOwners : blockedOwners;
    }
    if (blockedOwners.length === 0) {
      return undefined;
    }
    const method = params.method?.trim().toLowerCase();
    const allChoices = resolveManifestDeclaredProviderAuthChoices({
      config: allowing(blockedOwners),
      workspaceDir: params.workspaceDir,
      includeUntrustedWorkspacePlugins: false,
      includeWorkspacePlugins: params.mode === "offline",
    });
    const choices = allChoices.filter(
      (choice) => normalizeProviderId(choice.providerId) === normalized,
    );
    const entries = blockedOwners
      .map((id) => {
        const label = originOf(id) === "workspace" ? " (workspace plugin)" : "";
        return `"${normalizePluginPolicyId(id)}"${label}`;
      })
      .toSorted((a, b) => a.localeCompare(b))
      .join(", ");
    const blocked = `Provider "${params.provider}" is installed but blocked by \`plugins.allow\`. Add ${entries} to \`plugins.allow\``;
    const hint = `${blocked} to enable sign-in.`;
    if (params.mode === "gateway") {
      return choices.some(
        (choice) =>
          choice.providerId === normalized &&
          isProviderCliLoginChoiceStartable(choice) &&
          (!method || matchesProviderLoginMethod(choice, method)),
      )
        ? hint
        : undefined;
    }
    const signInUndeclared = blockedOwners.some((id) => {
      const plugin = snapshot.byPluginId.get(id);
      return plugin && plugin.origin !== "bundled" && !plugin.providerAuthChoices?.length;
    });
    if (choices.length === 0 && signInUndeclared) {
      return `${blocked}, then retry to see whether it offers sign-in.${method ? " If that method is not accepted, leave it out." : ""}`;
    }
    const isCredentialOnlySetupProvider = blockedOwners.some((id) =>
      (snapshot.byPluginId.get(id)?.setup?.providers ?? []).some(
        (setup) =>
          normalizeProviderId(setup.id) === normalized && (setup.authMethods?.length ?? 0) > 0,
      ),
    );
    if (choices.length === 0 && isCredentialOnlySetupProvider) {
      return undefined;
    }
    const canSignInAsRequested =
      choices.length > 0 && !isCliProvider(normalized, params.config, snapshot);
    const authTarget = blockedOwners
      .flatMap((id) => Object.entries(snapshot.byPluginId.get(id)?.providerAuthAliases ?? {}))
      .find(([alias]) => normalizeProviderId(alias) === normalized)?.[1];
    const aliasTarget = typeof authTarget === "string" ? authTarget : undefined;
    const signInProvider = canSignInAsRequested ? normalized : aliasTarget;
    const providerChoices = allChoices.filter(
      (choice) =>
        signInProvider &&
        normalizeProviderId(choice.providerId) === normalizeProviderId(signInProvider),
    );
    if (providerChoices.length === 0) {
      const ownerHasSignIn = allChoices.some((choice) => {
        const plugin = snapshot.byPluginId.get(choice.pluginId);
        return (
          blockedOwners.includes(choice.pluginId) &&
          Boolean(plugin?.setup?.providers?.length || plugin?.providerAuthAliases)
        );
      });
      return ownerHasSignIn
        ? `${blocked}, then rerun without \`--provider\` to choose a sign-in.${method ? " If that method is not accepted, leave it out too." : ""}`
        : undefined;
    }
    const methodFlags = (matching: typeof providerChoices) =>
      [...new Set(matching.map((choice) => `--method ${choice.methodId.toLowerCase()}`))].toSorted(
        (a, b) => a.localeCompare(b),
      );
    const confirmed = method
      ? methodFlags(providerChoices.filter((choice) => matchesProviderLoginMethod(choice, method)))
      : [];
    if (canSignInAsRequested && (!method || confirmed.includes(`--method ${method}`))) {
      return hint;
    }
    if (method && confirmed.length === 0) {
      const declared = methodFlags(providerChoices).map((flag) => `\`${flag}\``);
      return `${blocked}, then retry with \`--provider ${signInProvider}\` and the same method. If that method is not accepted, use ${declared.join(" or ")}.`;
    }
    const commands = (method ? confirmed.map((flag) => ` ${flag}`) : [""]).map(
      (flags) => `\`--provider ${signInProvider}${flags}\``,
    );
    return `${blocked}, then sign in with ${commands.join(" or ")}.`;
  } catch {
    return undefined;
  }
}
