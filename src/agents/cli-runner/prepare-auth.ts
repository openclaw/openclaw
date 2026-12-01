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
import { createUnrecordedScheduledAccountRefusal } from "../scheduled-unrecorded-account.js";
import { createCliProfileResolutionError } from "./auth-profile-preparation-error.js";
import type { BundledCliBackendAuthPolicy } from "./cli-backend-auth-policy.js";
import type { RunCliAgentParams } from "./types.js";

/** Keep provider-selected credential resolution and account identity in one preparation owner. */
export async function prepareCliAuthentication({
  params,
  backendResolved,
  backendAuthPolicy,
  backendAuthProvider,
  agentDir,
}: {
  params: RunCliAgentParams;
  backendResolved: ResolvedCliBackend;
  backendAuthPolicy: BundledCliBackendAuthPolicy | undefined;
  backendAuthProvider: string;
  agentDir: string;
}) {
  const requestedAuthProfileId = params.authProfileId?.trim() || undefined;
  let effectiveAuthProfileId =
    requestedAuthProfileId ?? backendResolved.defaultAuthProfileId?.trim() ?? undefined;
  let authStore: AuthProfileStore | undefined;
  let resolvedProfileAuth: ResolvedProviderAuth | undefined;
  const loadScopedAuthStore = (options: { profileId?: string } = {}) => {
    params.assertCurrent?.();
    return loadAuthProfileStoreForRuntimeAsync(agentDir, {
      readOnly: true,
      profileId: options.profileId,
      externalCli: externalCliDiscoveryForProviderAuth({
        cfg: params.config,
        provider: params.provider,
        ...(options.profileId ? { profileId: options.profileId } : {}),
      }),
    });
  };
  if (effectiveAuthProfileId) {
    authStore = await loadScopedAuthStore({ profileId: effectiveAuthProfileId });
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
  // A later removal must not exempt the credential already copied for this turn.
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
  if (!authCredential && backendAuthPolicy?.providerConfigApiKey) {
    const resolvedAuth = await resolveApiKeyForProviderCore({
      provider: backendAuthProvider,
      cfg: params.config,
      agentDir,
      allowAuthProfileFallback: false,
    });
    params.assertCurrent?.();
    authCredential = {
      type: "api_key",
      provider: backendAuthProvider,
      key: resolvedAuth.apiKey,
    };
    resolvedProfileAuth = resolvedAuth;
  }
  // Claude owns its native login and single-use refresh-token family. Never
  // preflight, refresh, or forward OpenClaw's snapshot; the installed Claude
  // process validates and refreshes its own current login.
  const usesNativeAuthProfile =
    effectiveAuthProfileId !== undefined &&
    backendAuthPolicy?.nativeAuthProfileIds?.includes(effectiveAuthProfileId);
  if (usesNativeAuthProfile) {
    effectiveAuthProfileId = undefined;
    authCredential = undefined;
  } else if (params.nativeAuthOnly && effectiveAuthProfileId) {
    throw createUnrecordedScheduledAccountRefusal({
      jobId: params.jobId,
      runtime: backendResolved.id,
      modelRef: `${params.modelProvider ?? params.provider}/${params.model ?? "default"}`,
      profileId: effectiveAuthProfileId,
    });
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
    const selectedAuthStore = await loadScopedAuthStore({ profileId: authProfileId });
    selectedAuthStore.runtimePersistedProfileIds?.forEach((id) => savedAuthProfileIds.add(id));
    const resolvedAuth = await resolveApiKeyForProfile({
      cfg: params.config,
      store: selectedAuthStore,
      profileId: authProfileId,
      agentDir,
      // Claude's selected profile is an account boundary. Never refresh or
      // substitute a sibling account while preparing this run.
      ...(backendAuthPolicy?.strictSelectedProfile ? { allowProfileFallback: false } : {}),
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
    authStore = await loadScopedAuthStore({ profileId: resolvedAuthProfileId });
    authCredential = resolvedAuth?.credential ?? authStore.profiles[resolvedAuthProfileId];
    if (
      backendAuthPolicy?.strictSelectedProfile &&
      (!authCredential ||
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
      // Apply resolved strings only to static credentials with secret refs.
      // OAuth CLI bridges need raw refreshed fields from the reloaded store.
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
