import { DEFAULT_PROVIDER as CORE_DEFAULT_PROVIDER } from "../agents/defaults.js";
import {
  resolveThinkingDefault as resolveThinkingDefaultCore,
  resolveThinkingDefaultWithRuntimeCatalogCore,
} from "../agents/model-thinking-default.js";
import {
  readPreparedModelCatalog,
  refreshExpiredPreparedModelCatalog,
  type LoadPreparedModelCatalogParams,
} from "../agents/prepared-model-catalog.js";
/**
 * @deprecated Broad public SDK barrel. Prefer focused agent/runtime subpaths
 * and avoid adding new imports here.
 */
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import type { PluginRuntimeCore } from "../plugins/runtime/types-core.js";

export {
  resolveAgentEffectiveModelPrimary,
  resolveAgentWorkspaceDir,
  resolveDefaultAgentDir,
  setAgentEffectiveModelPrimary,
} from "../agents/agent-scope.js";
export { listAgentIds, resolveSessionAgentIds } from "./agent-scope-runtime.js";

/**
 * @deprecated No model is configured by default anymore. Read the agent's model with
 * `resolveDefaultModelForAgent`, which returns undefined when none is configured. This
 * export remains only the provider assumed for a bare model id during the SDK deprecation window.
 */
export const DEFAULT_PROVIDER = CORE_DEFAULT_PROVIDER;
// Consumed by the codex plugin's app-server usage surface.
export { CODEX_APP_SERVER_AUTH_MARKER } from "../agents/model-auth-markers.js";
export { resolveAgentAvatar } from "../agents/identity-avatar.js";
export type { AgentAvatarResolution } from "../agents/identity-avatar.js";
export {
  resolveAckReaction,
  resolveAgentIdentity,
  resolveHumanDelayConfig,
  resolveIdentityNamePrefix,
} from "../agents/identity.js";

export { resolveApiKeyForProviderCore as resolveApiKeyForProvider } from "../agents/model-auth.js";
export { findModelInCatalog, modelSupportsVision } from "../agents/model-catalog-lookup.js";
export type { ModelCatalogEntry } from "../agents/model-catalog.types.js";
/** Preserve the shipped SDK getter's background renewal; internal observations stay passive. */
export { refreshExpiredPreparedModelCatalog as getPreparedModelCatalogSnapshot };

/** Preserves the public SDK's writable default while internal catalog reads stay passive. */
export async function loadPreparedModelCatalog(params: LoadPreparedModelCatalogParams = {}) {
  return await readPreparedModelCatalog({ ...params, readOnly: params.readOnly ?? false });
}

type LoadModelCatalogCompatibilityParams = LoadPreparedModelCatalogParams & {
  /** @deprecated Lifecycle publication owns refreshes; retained for source compatibility. */
  useCache?: boolean;
  /** @deprecated Use getPreparedModelCatalogSnapshot for new nonblocking readers. */
  cacheOnly?: boolean;
  /** @deprecated Plugin metadata belongs to the published lifecycle generation. */
  metadataSnapshot?: Omit<PluginMetadataSnapshot, "owners" | "declaredProviderOwners"> & {
    // Shipped snapshots may predate prepared provider ownership, auth contributions, and normalization policies.
    declaredProviderOwners?: PluginMetadataSnapshot["declaredProviderOwners"];
    owners: Omit<
      PluginMetadataSnapshot["owners"],
      "modelIdNormalizationPolicies" | "providerAuthContributions"
    > &
      Partial<
        Pick<
          PluginMetadataSnapshot["owners"],
          "modelIdNormalizationPolicies" | "providerAuthContributions"
        >
      >;
  };
};

/** @deprecated Use loadPreparedModelCatalog or getPreparedModelCatalogSnapshot. */
export async function loadModelCatalog(params: LoadModelCatalogCompatibilityParams = {}) {
  const { agentId, agentDir, cacheOnly, config, env, readOnly, refreshFullCatalog, workspaceDir } =
    params;
  const preparedParams: LoadPreparedModelCatalogParams = {
    ...(agentId ? { agentId } : {}),
    ...(agentDir ? { agentDir } : {}),
    ...(config ? { config } : {}),
    ...(env ? { env } : {}),
    ...(readOnly !== undefined ? { readOnly } : {}),
    ...(refreshFullCatalog !== undefined ? { refreshFullCatalog } : {}),
    ...(workspaceDir ? { workspaceDir } : {}),
  };
  if (cacheOnly) {
    return refreshExpiredPreparedModelCatalog(preparedParams)?.entries ?? [];
  }
  return await loadPreparedModelCatalog(preparedParams);
}

export {
  buildModelAliasIndex,
  findNormalizedProviderValue,
  parseModelRef,
  resolveAllowedModelRef,
  resolveModelRefFromString,
} from "../agents/model-selection.js";

// Preserve the v2026.7.1-2 callback contract at the SDK boundary; internal
// owners use loadRuntimeCatalog. Remove only at an approved SDK-breaking boundary.
export function resolveThinkingDefaultWithRuntimeCatalog(
  params: Omit<
    Parameters<typeof resolveThinkingDefaultWithRuntimeCatalogCore>[0],
    "loadRuntimeCatalog"
  > & {
    loadModelCatalog: Parameters<
      typeof resolveThinkingDefaultWithRuntimeCatalogCore
    >[0]["loadRuntimeCatalog"];
  },
) {
  const { loadModelCatalog: loadRuntimeCatalog, ...rest } = params;
  return resolveThinkingDefaultWithRuntimeCatalogCore({
    ...rest,
    loadRuntimeCatalog,
  });
}

export { EmbeddedBlockChunker } from "../agents/embedded-agent-block-chunker.js";
export { formatReasoningMessage } from "../agents/embedded-agent-utils.js";
export { resolveProviderIdForAuth } from "../agents/provider-auth-aliases.js";
export type { ProviderAuthAliasLookupParams } from "../agents/provider-auth-aliases.js";

export {
  readNonNegativeIntegerParam,
  readPositiveIntegerParam,
  readStringArrayParam,
} from "../agents/tools/common.js";

// Intentional public runtime surface: channel plugins use ingress agent helpers directly.
export { agentCommandFromIngress } from "../agents/agent-command.js";
export {
  getTtsProvider,
  getTtsProviderAsync,
  resolveTtsConfig,
  resolveTtsPrefsPath,
  resolveTtsPrefsPathAsync,
} from "../tts/tts.js";
export type { ResolvedTtsConfig } from "../tts/tts.js";

export {
  listProfilesForProvider,
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  ensureAuthProfileStoreAsync,
  loadAuthProfileStoreWithoutExternalProfiles,
  loadAuthProfileStoreWithoutExternalProfilesAsync,
  loadAuthProfileStoreForSecretsRuntime,
  loadAuthProfileStoreForRuntime,
  loadAuthProfileStoreForRuntimeAsync,
  replaceRuntimeAuthProfileStoreSnapshots,
  replaceRuntimeAuthProfileStoreSnapshotsAsync,
  saveAuthProfileStore,
  findPersistedAuthProfileCredential,
  findPersistedAuthProfileCredentialAsync,
  resolvePersistedAuthProfileOwnerAgentDir,
  resolvePersistedAuthProfileOwnerAgentDirAsync,
  clearExpiredCooldowns,
  isProfileInCooldown,
  markAuthProfileBlockedUntil,
  refreshOAuthCredentialForRuntime,
  resolveProfilesUnavailableReason,
  resolveProfileUnusableUntilForDisplay,
  resolveApiKeyForProfile,
  resolveAuthProfileEligibility,
  resolveAuthProfileOrder,
  resolveAuthStorePathForDisplay,
} from "../agents/auth-profiles.js";
export type {
  AuthProfileCredential,
  AuthProfileFailureReason,
  AuthProfileStore,
  OAuthCredential,
} from "../agents/auth-profiles.js";
export {
  isPendingOAuthRefreshFence,
  isSameOAuthRefreshGeneration,
} from "../agents/auth-profiles/oauth-refresh-marker.js";

export { buildConfiguredModelCatalog } from "../agents/model-selection-shared.js";
export { extractEmbeddedAssistantText as extractAssistantText } from "../agents/embedded-agent-utils.js";
export { jsonResult } from "../agents/tools/tool-results.js";
export { readToolStringParam as readStringParam } from "../agents/tools/common.js";
export {
  resolveAgentConfig,
  resolveAgentDir,
  resolveDefaultAgentId,
} from "../agents/agent-scope-config.js";
export { resolveDefaultModelForAgent } from "../agents/model-selection-config.js";
type SdkThinkingDefaultParams = Parameters<
  PluginRuntimeCore["agent"]["resolveThinkingDefault"]
>[0] &
  Pick<
    Parameters<typeof resolveThinkingDefaultCore>[0],
    | "agentId"
    | "agentRuntime"
    | "withoutAgentThinkingDefault"
    | "providerPolicySource"
    | "catalogResolver"
  >;

// Keep the shipped catalog rows and resolver options on the public SDK.
export const resolveThinkingDefault: (
  params: SdkThinkingDefaultParams,
) => ReturnType<typeof resolveThinkingDefaultCore> = resolveThinkingDefaultCore;
