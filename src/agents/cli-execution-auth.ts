/**
 * Auth-profile forwarding shared by normal and narrow CLI-backed agent runs.
 */
import type { CliSessionBinding } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { resolveAuthProfileOrderWithMetadata } from "./auth-profiles/order.js";
import type { loadAuthProfileStoreForRuntimeAsync } from "./auth-profiles/store-runtime.js";
import type { AuthProfileCredential, AuthProfileStore } from "./auth-profiles/types.js";
import { isProfileInCooldown } from "./auth-profiles/usage-state.js";
import { resolveCliBackendConfig, resolveCliRuntimeCanonicalProvider } from "./cli-backends.js";
import { resolveBundledCliBackendAuthPolicy } from "./cli-runner/cli-backend-auth-policy.js";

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

type CliAuthSelectionParams = Parameters<typeof selectCliExecutionAuthProfile>[0];

function resolveCliCanonicalProvider(params: CliAuthSelectionParams): string | undefined {
  return resolveCliRuntimeCanonicalProvider({
    runtime: params.cliExecutionProvider,
    config: params.config,
    includeSetupRegistry: true,
    metadataSnapshot: params.metadataSnapshot,
  });
}

function cliBackendAcceptsCredential(
  params: CliAuthSelectionParams,
  canonicalProvider: string | undefined,
  credential: AuthProfileCredential,
  explicitSelection: boolean,
): boolean {
  return (
    credential.provider === params.cliExecutionProvider ||
    (credential.provider === canonicalProvider &&
      (params.cliExecutionProvider === CLAUDE_CLI_PROVIDER_ID
        ? explicitSelection || credential.type !== "api_key"
        : params.cliExecutionProvider === GOOGLE_GEMINI_CLI_PROVIDER_ID &&
          credential.type === "api_key"))
  );
}

/**
 * The single ordered-candidate walk used both to pick an account and to decide whether a
 * replacement exists: same provider walk, credential compatibility, and explicit-order stop.
 */
function findAutoCandidateProfile(
  params: CliAuthSelectionParams,
  options: { excludeProfileId?: string; skipCooldown?: boolean } = {},
): { profileId: string; provider: string } | undefined {
  const { store } = params;
  const canonicalProvider = resolveCliCanonicalProvider(params);
  const nativeAuthProfileIds = resolveBundledCliBackendAuthPolicy(
    params.cliExecutionProvider,
  )?.nativeAuthProfileIds;
  const selectedAuthProfileId = params.selected?.authProfileId?.trim();
  const providers = [params.cliExecutionProvider];
  if (
    canonicalProvider &&
    canonicalProvider !== params.cliExecutionProvider &&
    (params.cliExecutionProvider === CLAUDE_CLI_PROVIDER_ID ||
      (params.cliExecutionProvider === GOOGLE_GEMINI_CLI_PROVIDER_ID &&
        params.authProfileProvider === GOOGLE_PROVIDER_ID))
  ) {
    providers.push(canonicalProvider);
  }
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
        profileId !== options.excludeProfileId &&
        !nativeAuthProfileIds?.includes(profileId) &&
        !(options.skipCooldown && isProfileInCooldown(store, profileId)) &&
        cliBackendAcceptsCredential(params, canonicalProvider, credential, false)
      ) {
        return { profileId, provider: credential.provider };
      }
    }
    if (order.hasExplicitOrder) {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Preserve the session account unless the user selects another, it was removed, or an
 * automatically chosen account is in cooldown and another ordered account is eligible.
 * A user-locked profile must fail closed rather than run as another user.
 */
export function selectCliExecutionAuthProfile(params: {
  cliExecutionProvider: string;
  authProfileProvider: string;
  config: OpenClawConfig;
  store: AuthProfileStore;
  selected?: {
    authProfileId?: string;
    authProfileIdSource?: "auto" | "user";
  };
  sessionBinding?: CliSessionBinding;
  readinessMode?: "execution" | "read-only";
  metadataSnapshot?: PluginMetadataSnapshot;
}):
  | { kind: "stored"; profileId: string; provider: string }
  | { kind: "native"; profileId: string }
  | undefined {
  const { store } = params;
  const selectedAuthProfileId = params.selected?.authProfileId?.trim();
  const hasExplicitSelection =
    selectedAuthProfileId && params.selected?.authProfileIdSource !== "auto";
  const sessionAuthProfileId = params.sessionBinding?.authProfileId?.trim();
  const nativeAuthProfileIds = resolveBundledCliBackendAuthPolicy(
    params.cliExecutionProvider,
  )?.nativeAuthProfileIds;
  if (!hasExplicitSelection && params.sessionBinding && !sessionAuthProfileId) {
    return undefined;
  }
  let retainedProfileId = hasExplicitSelection
    ? selectedAuthProfileId
    : sessionAuthProfileId &&
        (store.profiles[sessionAuthProfileId] ||
          nativeAuthProfileIds?.includes(sessionAuthProfileId))
      ? sessionAuthProfileId
      : undefined;
  if (
    !hasExplicitSelection &&
    retainedProfileId &&
    !nativeAuthProfileIds?.includes(retainedProfileId) &&
    isProfileInCooldown(store, retainedProfileId) &&
    findAutoCandidateProfile(params, { excludeProfileId: retainedProfileId, skipCooldown: true })
  ) {
    // An automatically chosen account must not trap an existing session while
    // it is rate-limited/disabled and another ordered account is available.
    retainedProfileId = undefined;
  }
  const nativeProfileId = retainedProfileId ?? selectedAuthProfileId;
  if (nativeProfileId && nativeAuthProfileIds?.includes(nativeProfileId)) {
    // Preserve an explicit native choice separately from missing credentials so callers
    // can authorize an account transition without forwarding a stored credential.
    return { kind: "native", profileId: nativeProfileId };
  }
  const canonicalProvider = resolveCliCanonicalProvider(params);
  const acceptsCredential = (credential: AuthProfileCredential, explicitSelection: boolean) =>
    cliBackendAcceptsCredential(params, canonicalProvider, credential, explicitSelection);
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

  const candidate = findAutoCandidateProfile(params);
  return candidate
    ? { kind: "stored", profileId: candidate.profileId, provider: candidate.provider }
    : undefined;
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

export async function resolveCliExecutionAuthSelection(
  params: Parameters<typeof readCliExecutionAuthSelection>[0],
) {
  return (await readCliExecutionAuthSelection(params)).selection;
}

export async function resolveCliExecutionAuthProfileId(
  params: Parameters<typeof resolveCliExecutionAuthSelection>[0],
): Promise<string | undefined> {
  const selection = await resolveCliExecutionAuthSelection(params);
  return selection?.kind === "stored" ? selection.profileId : undefined;
}
