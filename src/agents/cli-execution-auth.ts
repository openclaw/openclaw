/**
 * Auth-profile forwarding shared by normal and narrow CLI-backed agent runs.
 */
import type { CliSessionBinding } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { resolveAuthProfileOrderWithMetadata } from "./auth-profiles/order.js";
import type { loadAuthProfileStoreForRuntimeAsync } from "./auth-profiles/store-runtime.js";
import type { AuthProfileCredential, AuthProfileStore } from "./auth-profiles/types.js";
import { resolveCliBackendConfig, resolveCliRuntimeCanonicalProvider } from "./cli-backends.js";
import { resolveBundledCliBackendAuthPolicy } from "./cli-runner/cli-backend-auth-policy.js";

const GOOGLE_GEMINI_CLI_PROVIDER_ID = "google-gemini-cli";
const GOOGLE_PROVIDER_ID = "google";
const CLAUDE_CLI_PROVIDER_ID = "claude-cli";

export class CliExecutionAuthProfileError extends Error {
  override name = "CliExecutionAuthProfileError";
}

/** Forwarding admission is independent of credential freshness and CLI-owned OAuth refresh. */
export function evaluateCliExecutionAuthProfileAdmission(params: {
  cliExecutionProvider: string;
  canonicalProvider?: string;
  credential?: AuthProfileCredential;
  explicitSelection: boolean;
}): { kind: "missing" } | { kind: "accepted" | "incompatible"; credential: AuthProfileCredential } {
  const { credential, cliExecutionProvider, canonicalProvider, explicitSelection } = params;
  if (!credential) {
    return { kind: "missing" };
  }
  const accepted =
    (credential.provider === cliExecutionProvider &&
      (cliExecutionProvider !== GOOGLE_GEMINI_CLI_PROVIDER_ID || credential.type !== "token")) ||
    (credential.provider === canonicalProvider &&
      (cliExecutionProvider === CLAUDE_CLI_PROVIDER_ID
        ? explicitSelection || credential.type !== "api_key"
        : cliExecutionProvider === GOOGLE_GEMINI_CLI_PROVIDER_ID && credential.type === "api_key"));
  return { kind: accepted ? "accepted" : "incompatible", credential };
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

/**
 * Preserve the session account unless the user selects another or it was removed.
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
  const retainedProfileId = hasExplicitSelection
    ? selectedAuthProfileId
    : sessionAuthProfileId &&
        (store.profiles[sessionAuthProfileId] ||
          nativeAuthProfileIds?.includes(sessionAuthProfileId))
      ? sessionAuthProfileId
      : undefined;
  const nativeProfileId = retainedProfileId ?? selectedAuthProfileId;
  if (nativeProfileId && nativeAuthProfileIds?.includes(nativeProfileId)) {
    // Preserve an explicit native choice separately from missing credentials so callers
    // can authorize an account transition without forwarding a stored credential.
    return { kind: "native", profileId: nativeProfileId };
  }
  const canonicalProvider = resolveCliRuntimeCanonicalProvider({
    runtime: params.cliExecutionProvider,
    config: params.config,
    includeSetupRegistry: true,
    metadataSnapshot: params.metadataSnapshot,
  });
  const admission = (credential: AuthProfileCredential | undefined, explicitSelection: boolean) =>
    evaluateCliExecutionAuthProfileAdmission({
      cliExecutionProvider: params.cliExecutionProvider,
      canonicalProvider,
      credential,
      explicitSelection,
    });
  if (retainedProfileId) {
    const decision = admission(store.profiles[retainedProfileId], true);
    if (decision.kind === "missing") {
      throw new CliExecutionAuthProfileError(
        `No credentials found for profile "${retainedProfileId}".`,
      );
    }
    const { credential } = decision;
    if (decision.kind === "accepted") {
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
        admission(credential, false).kind === "accepted" &&
        !nativeAuthProfileIds?.includes(profileId)
      ) {
        return { kind: "stored", profileId, provider: credential.provider };
      }
    }
    if (order.hasExplicitOrder) {
      return undefined;
    }
  }
  return undefined;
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
