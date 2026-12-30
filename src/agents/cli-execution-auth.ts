import type { CliSessionBinding } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { isTrustedSecretSurfaceUnavailableError } from "../secrets/runtime-degraded-state.js";
import { hasUsableOAuthCredential } from "./auth-profiles/credential-state.js";
import { isSettledOAuthRefreshFailure } from "./auth-profiles/oauth-refresh-failure.js";
import { resolveAuthProfileOrderWithMetadata } from "./auth-profiles/order.js";
import type { loadAuthProfileStoreForRuntimeAsync } from "./auth-profiles/store-runtime.js";
import type { AuthProfileCredential, AuthProfileStore } from "./auth-profiles/types.js";
import { isProfileInCooldown } from "./auth-profiles/usage-state.js";
import { resolveCliBackendConfig, resolveCliRuntimeCanonicalProvider } from "./cli-backends.js";
import { resolveBundledCliBackendAuthPolicy } from "./cli-runner/cli-backend-auth-policy.js";
import type { SavedSubscription } from "./provider-model-route-auth.js";

const GOOGLE_GEMINI_CLI_PROVIDER_ID = "google-gemini-cli";
const GOOGLE_PROVIDER_ID = "google";
const CLAUDE_CLI_PROVIDER_ID = "claude-cli";

export class CliExecutionAuthProfileError extends Error {
  override name = "CliExecutionAuthProfileError";
}

export function cliBackendAcceptsAuthProfileForwarding(params: {
  provider: string;
  config: OpenClawConfig;
  agentId?: string;
}): boolean {
  const backend = resolveCliBackendConfig(params.provider, params.config, {
    agentId: params.agentId,
  });
  return backend?.id === GOOGLE_GEMINI_CLI_PROVIDER_ID || backend?.id === CLAUDE_CLI_PROVIDER_ID;
}

export function selectCliExecutionAuthProfile(params: {
  cliExecutionProvider: string;
  authProfileProvider: string;
  config: OpenClawConfig;
  store: AuthProfileStore;
  selected?: {
    authProfileId?: string;
    authProfileIdSource?: "auto" | "user";
  };
  savedSubscription?: SavedSubscription;
  sessionBinding?: CliSessionBinding;
  readinessMode?: "execution" | "read-only";
  metadataSnapshot?: PluginMetadataSnapshot;
}):
  | { kind: "stored"; profileId: string; provider: string; pendingSubscriptionId?: string }
  | { kind: "native"; profileId: string }
  | undefined {
  const { store } = params;
  const selectedAuthProfileId = params.selected?.authProfileId?.trim();
  const hasExplicitSelection =
    selectedAuthProfileId && params.selected?.authProfileIdSource !== "auto";
  const sessionAuthProfileId = params.sessionBinding?.authProfileId?.trim();
  const policy = resolveBundledCliBackendAuthPolicy(params.cliExecutionProvider);
  const nativeAuthProfileIds = policy?.nativeAuthProfileIds;
  if (!hasExplicitSelection && params.sessionBinding && !sessionAuthProfileId) {
    return undefined;
  }
  const retainedProfileId = hasExplicitSelection
    ? selectedAuthProfileId
    : sessionAuthProfileId &&
        (store.profiles[sessionAuthProfileId] ||
          nativeAuthProfileIds?.includes(sessionAuthProfileId))
      ? sessionAuthProfileId
      : undefined;
  const nativeProfileId = retainedProfileId ?? selectedAuthProfileId;
  if (nativeProfileId && nativeAuthProfileIds?.includes(nativeProfileId)) {
    return { kind: "native", profileId: nativeProfileId };
  }
  const canonicalProvider = resolveCliRuntimeCanonicalProvider({
    runtime: params.cliExecutionProvider,
    config: params.config,
    includeSetupRegistry: true,
    metadataSnapshot: params.metadataSnapshot,
  });
  const acceptsCredential = (credential: AuthProfileCredential, explicitSelection: boolean) =>
    credential.provider === params.cliExecutionProvider ||
    (credential.provider === canonicalProvider &&
      (params.cliExecutionProvider === CLAUDE_CLI_PROVIDER_ID
        ? explicitSelection || credential.type !== "api_key"
        : params.cliExecutionProvider === GOOGLE_GEMINI_CLI_PROVIDER_ID &&
          credential.type === "api_key"));
  if (retainedProfileId) {
    const credential = store.profiles[retainedProfileId];
    if (!credential) {
      throw new CliExecutionAuthProfileError(
        `No credentials found for profile "${retainedProfileId}".`,
      );
    }
    if (acceptsCredential(credential, true)) {
      return { kind: "stored", profileId: retainedProfileId, provider: credential.provider };
    }
    throw new CliExecutionAuthProfileError(
      `CLI backend "${params.cliExecutionProvider}" cannot use auth profile "${retainedProfileId}" owned by "${credential.provider}".`,
    );
  }

  const providers = [params.cliExecutionProvider];
  if (
    canonicalProvider &&
    (params.cliExecutionProvider === CLAUDE_CLI_PROVIDER_ID ||
      (params.cliExecutionProvider === GOOGLE_GEMINI_CLI_PROVIDER_ID &&
        params.authProfileProvider === GOOGLE_PROVIDER_ID))
  ) {
    providers.push(canonicalProvider);
  }
  const saved = params.savedSubscription;
  let key: { kind: "stored"; profileId: string; provider: string } | undefined;
  for (const provider of providers) {
    const order = resolveAuthProfileOrderWithMetadata({
      cfg: params.config,
      store,
      provider,
      preferredProfile: selectedAuthProfileId,
      readinessMode: params.readinessMode,
      authAliasLookupParams: { metadataSnapshot: params.metadataSnapshot },
    });
    for (const profileId of order.profileIds) {
      const credential = store.profiles[profileId];
      if (
        credential &&
        acceptsCredential(credential, false) &&
        !nativeAuthProfileIds?.includes(profileId)
      ) {
        const candidate = { kind: "stored" as const, profileId, provider: credential.provider };
        if (!key && (saved?.authRequirement !== "subscription" || credential.type !== "api_key")) {
          return candidate;
        }
        if (
          profileId === saved?.profileId &&
          credential.type !== "api_key" &&
          !isProfileInCooldown(store, profileId)
        ) {
          if (
            key &&
            (credential.type === "token"
              ? credential.tokenRef
              : policy?.oauthRefreshOwner === "core" && !hasUsableOAuthCredential(credential))
          ) {
            return { ...key, pendingSubscriptionId: profileId };
          }
          return candidate;
        }
        key ??= candidate;
      }
    }
    if (order.hasExplicitOrder) {
      break;
    }
  }
  return key;
}

export async function readCliExecutionAuthSelection(
  params: Omit<Parameters<typeof selectCliExecutionAuthProfile>[0], "store"> & {
    agentDir: string;
    loadAuthProfileStoreForRuntimeAsync?: typeof loadAuthProfileStoreForRuntimeAsync;
  },
) {
  const loadStore =
    params.loadAuthProfileStoreForRuntimeAsync ??
    (await import("./auth-profiles/store-runtime.js")).loadAuthProfileStoreForRuntimeAsync;
  const selected = params.selected?.authProfileId?.trim();
  const store = await loadStore(params.agentDir, {
    readOnly: true,
    allowKeychainPrompt: false,
    externalCliProviderIds: [params.cliExecutionProvider],
    profileId:
      selected && params.selected?.authProfileIdSource !== "auto"
        ? selected
        : (params.sessionBinding?.authProfileId?.trim() ?? selected),
  });
  return { selection: selectCliExecutionAuthProfile({ ...params, store }), store };
}

export async function resolveCliExecutionAuthProfileId(
  params: Parameters<typeof readCliExecutionAuthSelection>[0] & {
    signal?: AbortSignal;
    assertRefreshAdmission?: () => void;
  },
): Promise<string | undefined> {
  const { selection, store } = await readCliExecutionAuthSelection(params);
  if (selection?.kind !== "stored") {
    return undefined;
  }
  const profileId = selection.pendingSubscriptionId;
  if (profileId) {
    const { resolveApiKeyForProfile } = await import("./auth-profiles/oauth.js");
    try {
      const resolved = await resolveApiKeyForProfile({
        cfg: params.config,
        agentDir: params.agentDir,
        store,
        profileId,
        allowProfileFallback: false,
        signal: params.signal,
        assertRefreshAdmission: params.assertRefreshAdmission,
      });
      if (
        resolved?.profileId === profileId &&
        (resolved.profileType === "token" ||
          (resolved.credential?.type === "oauth" && hasUsableOAuthCredential(resolved.credential)))
      ) {
        return profileId;
      }
    } catch (error) {
      params.signal?.throwIfAborted();
      const unavailableToken =
        store.profiles[profileId]?.type === "token" &&
        isTrustedSecretSurfaceUnavailableError(error);
      if (!unavailableToken && !isSettledOAuthRefreshFailure(error)) {
        throw error;
      }
    }
  }
  return selection.profileId;
}
