import { hasUsableOAuthCredential } from "../auth-profiles/credential-state.js";
import { externalCliDiscoveryForProviderAuth } from "../auth-profiles/external-cli-discovery.js";
import { resolveApiKeyForProfile } from "../auth-profiles/oauth.js";
import { resolveAuthProfileOrder } from "../auth-profiles/order.js";
import { isSetupCredentialAccessible } from "../auth-profiles/setup-access.js";
import { loadAuthProfileStoreForRuntimeAsync } from "../auth-profiles/store-runtime.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import type { ResolvedCliBackend } from "../cli-backends.js";
import { resolveApiKeyForProviderCore } from "../model-auth-provider.js";
import type { ResolvedProviderAuth } from "../model-auth-runtime-shared.js";
import { recordModelFallbackStop } from "../model-fallback-stop.js";
import {
  CliCredentialRemovedError,
  createCliProfileResolutionError,
} from "./auth-profile-preparation-error.js";
import type { BundledCliBackendAuthPolicy } from "./cli-backend-auth-policy.js";
import type { RunCliAgentParams } from "./types.js";

/** Keep provider-selected credential resolution and account identity in one preparation owner. */
export async function prepareCliAuthentication({
  params,
  backendResolved,
  backendAuthPolicy,
  agentDir,
}: {
  params: RunCliAgentParams;
  backendResolved: ResolvedCliBackend;
  backendAuthPolicy: BundledCliBackendAuthPolicy | undefined;
  agentDir: string;
}) {
  const keyOwner = backendAuthPolicy?.configuredKeyOwner;
  if (
    keyOwner &&
    (backendResolved.pluginId !== keyOwner.pluginId ||
      backendResolved.modelProvider !== keyOwner.provider)
  ) {
    throw new Error("This CLI runtime requires the registered Z.AI plugin and provider.");
  }
  const requestedAuthProfileId = params.authProfileId?.trim() || undefined;
  let effectiveAuthProfileId =
    requestedAuthProfileId ?? backendResolved.defaultAuthProfileId?.trim() ?? undefined;
  let authStore: AuthProfileStore | undefined;
  let resolvedProfileAuth: ResolvedProviderAuth | undefined;
  const loadScopedAuthStore = (profileId?: string) => {
    params.assertCurrent?.();
    return loadAuthProfileStoreForRuntimeAsync(agentDir, {
      readOnly: true,
      profileId,
      externalCli: externalCliDiscoveryForProviderAuth({
        cfg: params.config,
        provider: params.provider,
        profileId,
      }),
    });
  };
  if (effectiveAuthProfileId) {
    authStore = await loadScopedAuthStore(effectiveAuthProfileId);
  } else if (
    backendResolved.autoSelectAuthProfile !== false &&
    (backendResolved.authEpochMode === "profile-only" || backendResolved.prepareExecution)
  ) {
    authStore = await loadScopedAuthStore();
    effectiveAuthProfileId =
      resolveAuthProfileOrder({
        cfg: params.config,
        store: authStore,
        provider: params.provider,
        includePendingOAuthRefresh: true,
      })[0]?.trim() || undefined;
  }
  let authCredential = effectiveAuthProfileId
    ? authStore?.profiles[effectiveAuthProfileId]
    : undefined;
  const savedAuthProfileIds = new Set(authStore?.runtimePersistedProfileIds);
  if (
    effectiveAuthProfileId &&
    authCredential &&
    !isSetupCredentialAccessible({
      profileId: effectiveAuthProfileId,
      credential: authCredential,
      agentDir,
    })
  ) {
    throw new Error("This saved sign-in is inactive. Test and activate it in Model Setup.");
  }
  if (keyOwner && effectiveAuthProfileId && !authCredential) {
    const error = new CliCredentialRemovedError(effectiveAuthProfileId);
    recordModelFallbackStop(error);
    throw error;
  }
  if (keyOwner && !effectiveAuthProfileId) {
    const resolvedAuth = await resolveApiKeyForProviderCore({
      provider: keyOwner.provider,
      cfg: params.config,
      agentDir,
      allowAuthProfileFallback: false,
    });
    params.assertCurrent?.();
    authCredential = {
      type: "api_key",
      provider: keyOwner.provider,
      key: resolvedAuth.apiKey,
    };
    resolvedProfileAuth = resolvedAuth;
  }
  const usesNativeAuthProfile =
    effectiveAuthProfileId !== undefined &&
    backendAuthPolicy?.nativeAuthProfileIds?.includes(effectiveAuthProfileId);
  if (usesNativeAuthProfile) {
    effectiveAuthProfileId = undefined;
    authCredential = undefined;
  } else if (
    effectiveAuthProfileId &&
    backendAuthPolicy &&
    (authCredential
      ? authCredential.type !== "oauth" || backendAuthPolicy.oauthRefreshOwner === "core"
      : backendAuthPolicy.strictSelectedProfile)
  ) {
    const authProfileId = effectiveAuthProfileId;
    const profileResolutionError = createCliProfileResolutionError(
      backendResolved.id,
      authProfileId,
      agentDir,
    );
    const selectedAuthStore = await loadScopedAuthStore(authProfileId);
    if (keyOwner && selectedAuthStore.profiles[authProfileId]?.provider !== keyOwner.provider) {
      throw profileResolutionError(keyOwner.provider);
    }
    selectedAuthStore.runtimePersistedProfileIds?.forEach((id) => savedAuthProfileIds.add(id));
    const resolvedAuth = await resolveApiKeyForProfile({
      cfg: params.config,
      store: selectedAuthStore,
      profileId: authProfileId,
      agentDir,
      ...(backendAuthPolicy.strictSelectedProfile ? { allowProfileFallback: false } : {}),
    });
    params.assertCurrent?.();
    if (backendAuthPolicy.strictSelectedProfile && resolvedAuth?.profileId !== authProfileId) {
      throw profileResolutionError(
        resolvedAuth?.provider ??
          selectedAuthStore.profiles[authProfileId]?.provider ??
          params.provider,
        resolvedAuth?.profileId,
      );
    }
    const resolvedAuthProfileId = resolvedAuth?.profileId ?? authProfileId;
    authStore = await loadScopedAuthStore(resolvedAuthProfileId);
    authCredential = resolvedAuth?.credential ?? authStore.profiles[resolvedAuthProfileId];
    if (
      backendAuthPolicy.strictSelectedProfile &&
      (!authCredential ||
        (keyOwner &&
          (authCredential.provider !== keyOwner.provider ||
            resolvedAuth?.provider !== keyOwner.provider)) ||
        (authCredential.type === "oauth" && !hasUsableOAuthCredential(authCredential)))
    ) {
      throw profileResolutionError(resolvedAuth?.provider ?? params.provider);
    }
    if (resolvedAuth && authCredential) {
      effectiveAuthProfileId = resolvedAuthProfileId;
      resolvedProfileAuth = {
        apiKey: resolvedAuth.apiKey,
        profileId: resolvedAuthProfileId,
        source: `profile:${resolvedAuthProfileId}`,
        mode: resolvedAuth.profileType === "api_key" ? "api-key" : resolvedAuth.profileType,
      };
      if (authCredential.type === "api_key") {
        authCredential = { ...authCredential, key: resolvedAuth.apiKey };
      } else if (authCredential.type === "token") {
        authCredential = { ...authCredential, token: resolvedAuth.apiKey };
      }
    }
  }
  return {
    requestedAuthProfileId,
    effectiveAuthProfileId,
    authStore,
    authCredential,
    resolvedProfileAuth,
    savedAuthProfileIds,
    loadScopedAuthStore,
  };
}
