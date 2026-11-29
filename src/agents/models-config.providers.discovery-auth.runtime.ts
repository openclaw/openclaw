import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { sanitizeForLog } from "../../packages/terminal-core/src/ansi.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { parseSecretRef } from "../config/types.secrets.js";
import { formatErrorMessage } from "../infra/errors.js";
import { redactSensitiveText } from "../logging/redact.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { isProviderCatalogSourceAllowed } from "../plugins/provider-config-owner.js";
import { matchesProviderPluginRef } from "../plugins/provider-registry-shared.js";
import type { ProviderPlugin } from "../plugins/types.js";
import { secretRefKey } from "../secrets/ref-contract.js";
import { resolveAuthProfileSecretOwnerId } from "../secrets/runtime-auth-profile-owner.js";
import { SecretSurfaceUnavailableError } from "../secrets/runtime-degraded-state.js";
import { hasUsableOAuthCredential } from "./auth-profiles/credential-state.js";
import { resolveApiKeyForProfile } from "./auth-profiles/oauth.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import type { ProviderDiscoveryScope } from "./models-config.providers.discovery-scope.js";
import type {
  ProviderApiKeyResolver,
  ProviderAuthResolver,
} from "./models-config.providers.secret-helpers.js";
import { createProviderAuthResolver } from "./models-config.providers.secrets.js";
import { resolveProviderIdForAuth } from "./provider-auth-aliases.js";

const unavailableDiscoveryAuthProfiles = new WeakMap<object, string>();

function throwUnavailableDiscoveryAuthProfile(profileId: string, error: unknown): never {
  if (typeof error === "object" && error !== null) {
    // Preserve the selected account across the fail-closed throw so the catalog
    // outcome can retain profile provenance without exposing secret details.
    unavailableDiscoveryAuthProfiles.set(error, profileId);
  }
  throw error;
}

export function resolveUnavailableDiscoveryAuthProfileId(error: unknown): string | undefined {
  return typeof error === "object" && error !== null
    ? unavailableDiscoveryAuthProfiles.get(error)
    : undefined;
}

/** Prepares transient auth facts without changing synchronous catalog callback contracts. */
export async function prepareProviderDiscoveryAuth(
  {
    agentDir,
    authStore,
    env,
    resolveProviderApiKey,
    resolveProviderAuth,
  }: {
    agentDir: string;
    authStore: AuthProfileStore;
    env: NodeJS.ProcessEnv;
    resolveProviderApiKey: ProviderApiKeyResolver;
    resolveProviderAuth: ProviderAuthResolver;
  },
  config?: OpenClawConfig,
) {
  const profiles = new Map<string, () => string>();
  for (const [profileId, credential] of Object.entries(authStore.profiles)) {
    const field = credential.type === "api_key" ? "key" : "token";
    const ref = parseSecretRef(
      credential.type === "api_key"
        ? credential.keyRef
        : credential.type === "token"
          ? credential.tokenRef
          : undefined,
      config?.secrets?.defaults,
    );
    if (!ref) {
      continue;
    }
    // Cold catalog readers can use env material without a Gateway auth snapshot.
    const envValue = ref.source === "env" ? normalizeOptionalString(env[ref.id.trim()]) : undefined;
    if (envValue) {
      profiles.set(profileId, () => envValue);
      continue;
    }
    try {
      // Only the canonical owner may redeem this exact profile's published ref.
      const resolved = await resolveApiKeyForProfile({
        cfg: config,
        store: authStore,
        profileId,
        agentDir,
        allowProfileFallback: false,
      });
      if (!resolved) {
        throw new SecretSurfaceUnavailableError({
          ownerKind: "account",
          ownerId: resolveAuthProfileSecretOwnerId({ agentDir, profileId }),
          state: "unavailable",
          paths: [`auth-profiles.${profileId}.${field}`],
          refKeys: [secretRefKey(ref)],
          reason: "resolved secret value was invalid",
        });
      }
      profiles.set(profileId, () => resolved.apiKey);
    } catch (error) {
      // An unused account must not break another provider. Surface its failure
      // only when a callback selects that exact profile, before HTTP can run.
      profiles.set(profileId, () => throwUnavailableDiscoveryAuthProfile(profileId, error));
    }
  }
  const enrich = <T extends { profileId?: string }>(auth: T): T => {
    const resolve = auth.profileId ? profiles.get(auth.profileId) : undefined;
    return resolve ? { ...auth, discoveryApiKey: resolve() } : auth;
  };
  return {
    resolveProviderApiKey: (provider: string) => enrich(resolveProviderApiKey(provider)),
    resolveProviderAuth: (provider: string, options?: Parameters<ProviderAuthResolver>[1]) =>
      enrich(resolveProviderAuth(provider, options)),
  };
}

/** A lightweight discovery entry needs full registration only to renew its selected account. */
export function addCatalogOAuthRuntimeOwners(params: {
  providers: readonly ProviderPlugin[];
  providerIds: readonly string[];
  discoveryScope: ProviderDiscoveryScope;
  registered: ReadonlySet<string>;
  runtimePluginIds: Set<string>;
  manifests: PluginMetadataSnapshot["byPluginId"];
  config: OpenClawConfig;
  sourceConfig: OpenClawConfig;
  authStore: AuthProfileStore;
  env: NodeJS.ProcessEnv;
  workspaceDir?: string;
}): void {
  if (params.config.models?.mode === "replace") {
    return;
  }
  const resolveAuth = createProviderAuthResolver(
    params.env,
    params.authStore,
    params.config,
    params.sourceConfig,
    params.workspaceDir,
  );
  for (const provider of params.providers) {
    const id = provider.pluginId;
    const manifest = id && params.manifests.get(id);
    if (
      !id ||
      !manifest ||
      params.registered.has(id) ||
      params.runtimePluginIds.has(id) ||
      !provider.catalog ||
      !provider.auth.some(({ kind }) => kind === "oauth" || kind === "device_code")
    ) {
      continue;
    }
    const ownedRefs = params.discoveryScope.get(id);
    if (
      params.providerIds.some(
        (ref) =>
          ownedRefs?.includes(normalizeProviderId(ref)) &&
          matchesProviderPluginRef(provider, ref) &&
          isProviderCatalogSourceAllowed({
            provider: ref,
            config: params.config,
            plugin: manifest,
          }),
      ) &&
      selectExpiringCatalogOAuthProfile(params.authStore, resolveAuth, provider.id)
    ) {
      params.runtimePluginIds.add(id);
    }
  }
}

function selectExpiringCatalogOAuthProfile(
  authStore: AuthProfileStore,
  resolveProviderAuth: ProviderAuthResolver,
  provider: string,
  excludeProfileIds?: readonly string[],
) {
  try {
    const auth = resolveProviderAuth(provider, { excludeProfileIds });
    if (!auth.profileId || auth.mode !== "oauth") {
      return undefined;
    }
    const credential = authStore.profiles[auth.profileId];
    if (
      credential?.type === "oauth" &&
      !credential.oauthRef &&
      !hasUsableOAuthCredential(credential)
    ) {
      return { profileId: auth.profileId, authFlow: auth.authFlow };
    }
  } catch {
    // An unavailable credential cannot authorize a renewal hook.
  }
  return undefined;
}

/** Excludes only failed expiring OAuth candidates for one live catalog hook. */
export async function prepareProviderCatalogOAuthAuth(
  {
    agentDir,
    authStore,
    env,
    provider,
    resolveProviderAuth,
    isActive,
    onPreparationFailure,
  }: {
    agentDir: string;
    authStore: AuthProfileStore;
    env: NodeJS.ProcessEnv;
    provider: string;
    resolveProviderAuth: ProviderAuthResolver;
    isActive: () => boolean;
    onPreparationFailure: (profileIds: readonly string[]) => void;
  },
  config?: OpenClawConfig,
) {
  const failedProfileIds: string[] = [];
  const failures: Array<{ profileId: string; message: string }> = [];
  let failedAuthFlow: string | undefined;
  let preparedProfile: { profileId: string; apiKey: string; authFlow?: string } | undefined;
  // Let an admitted refresh finish persisting its rotation, but do not start
  // another candidate after the catalog owner closes preparation admission.
  while (isActive()) {
    const auth = selectExpiringCatalogOAuthProfile(
      authStore,
      resolveProviderAuth,
      provider,
      failedProfileIds,
    );
    if (!auth) {
      break;
    }
    let message = "No OAuth credential was returned";
    try {
      const resolved = await resolveApiKeyForProfile({
        cfg: config,
        store: authStore,
        profileId: auth.profileId,
        agentDir,
        allowProfileFallback: false,
      });
      if (resolved?.apiKey) {
        preparedProfile = {
          profileId: auth.profileId,
          apiKey: resolved.apiKey,
          authFlow:
            resolved.credential?.type === "oauth" ? resolved.credential.authFlow : undefined,
        };
        break;
      }
    } catch (error) {
      message = sanitizeForLog(redactSensitiveText(formatErrorMessage(error), { mode: "tools" }))
        .replace(/\s+/gu, " ")
        .slice(0, 500);
    }
    failedProfileIds.push(auth.profileId);
    failures.push({ profileId: auth.profileId, message });
    failedAuthFlow = auth.authFlow;
  }
  const resolvePreparedProviderAuth = (
    requestedProvider?: string,
    options?: { oauthMarker?: string },
  ) => {
    const target = requestedProvider?.trim() || provider;
    const auth = resolveProviderAuth(target, {
      ...options,
      excludeProfileIds: failedProfileIds,
    });
    if (
      auth.mode === "none" &&
      failedProfileIds.length > 0 &&
      resolveProviderIdForAuth(target, { config, env }) ===
        resolveProviderIdForAuth(provider, { config, env })
    ) {
      onPreparationFailure(failedProfileIds);
      return {
        ...auth,
        preparationFailed: true,
        ...(failedAuthFlow ? { authFlow: failedAuthFlow } : {}),
      };
    }
    // Refresh owns a separate store; the captured catalog snapshot can still
    // contain the old token and grants. Carry both facts for this exact profile.
    return preparedProfile && auth.profileId === preparedProfile.profileId
      ? {
          ...auth,
          discoveryApiKey: preparedProfile.apiKey,
          authFlow: preparedProfile.authFlow,
        }
      : auth;
  };
  return { resolveProviderAuth: resolvePreparedProviderAuth, failures };
}
