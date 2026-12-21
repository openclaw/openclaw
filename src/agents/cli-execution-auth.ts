import type { CliSessionBinding } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { resolveAuthProfileOrderWithMetadata } from "./auth-profiles/order.js";
import type { loadAuthProfileStoreForRuntimeAsync } from "./auth-profiles/store-runtime.js";
import type { AuthProfileCredential, AuthProfileStore } from "./auth-profiles/types.js";
import { isProfileInCooldown } from "./auth-profiles/usage-state.js";
import { resolveCliBackendConfig, resolveCliRuntimeCanonicalProvider } from "./cli-backends.js";
import { resolveBundledCliBackendAuthPolicy } from "./cli-runner/cli-backend-auth-policy.js";
import { normalizeStaticProviderModelId } from "./model-selection-normalize.js";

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

const CLAUDE_CLI_CONTEXT_WINDOW_SUFFIX = "[1m]";

function normalizeCliCooldownModelId(
  cliProvider: string,
  canonicalProvider: string | undefined,
  model: string | undefined,
): string | undefined {
  let trimmed = model?.trim();
  if (
    cliProvider.trim().toLowerCase() === CLAUDE_CLI_PROVIDER_ID &&
    trimmed?.endsWith(CLAUDE_CLI_CONTEXT_WINDOW_SUFFIX)
  ) {
    trimmed = trimmed.slice(0, -CLAUDE_CLI_CONTEXT_WINDOW_SUFFIX.length).trim();
  }
  if (!trimmed) {
    return undefined;
  }
  return canonicalProvider ? normalizeStaticProviderModelId(canonicalProvider, trimmed) : trimmed;
}

/**
 * Names a CLI run's model as its provider's canonical model ID, so a cooldown recorded under a
 * native alias such as `opus`, or with Claude's `[1m]` context window, also holds when a fresh
 * chat names the same model another way.
 */
export function resolveCliCooldownModelId(
  cliProvider: string,
  model: string | undefined,
  config?: OpenClawConfig,
): string | undefined {
  const canonicalProvider = resolveCliRuntimeCanonicalProvider({
    runtime: cliProvider,
    config,
    includeSetupRegistry: true,
  });
  return normalizeCliCooldownModelId(cliProvider, canonicalProvider, model);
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
  sessionBinding?: CliSessionBinding;
  /** Model of the run; ranks automatic picks past accounts cooling down for it. */
  forModel?: string;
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
  const forModel = normalizeCliCooldownModelId(
    params.cliExecutionProvider,
    canonicalProvider,
    params.forModel,
  );
  // An automatic pick made without the model must not jump an account cooling for this model.
  const preferredProfile =
    selectedAuthProfileId &&
    !(forModel && isProfileInCooldown(store, selectedAuthProfileId, undefined, forModel))
      ? selectedAuthProfileId
      : undefined;
  for (const provider of providers) {
    const order = resolveAuthProfileOrderWithMetadata({
      cfg: params.config,
      store,
      provider,
      preferredProfile,
      forModel,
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
