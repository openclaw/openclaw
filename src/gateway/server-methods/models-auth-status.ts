import {
  findNormalizedProviderKey,
  normalizeProviderId,
} from "@openclaw/model-catalog-core/provider-id";
import { asDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { normalizeUniqueStringEntries } from "@openclaw/normalization-core/string-normalization";
import {
  ErrorCodes,
  validateModelsAuthSetApiKeyParams,
  type ModelsAuthSetApiKeyResult,
} from "../../../packages/gateway-protocol/src/index.js";
import { tryResolveAmbientOwnerAgentId } from "../../agents/agent-scope-config.js";
import {
  type AuthProfileHealthStatus,
  type AuthProviderHealth,
  formatRemainingShort,
} from "../../agents/auth-health.js";
import {
  ensureAuthProfileStoreWithoutExternalProfilesAsync,
  externalCliDiscoveryForConfigStatus,
  listProfilesForProvider,
  resolveAuthProfileMetadata,
  resolveExplicitAuthOrderSelection,
} from "../../agents/auth-profiles.js";
import { resolveAuthProfileDisplayNameTarget } from "../../agents/auth-profiles/display-name.js";
import { buildAuthProfileUnusableHint } from "../../agents/auth-profiles/oauth-refresh-failure.js";
import { refreshRuntimeAuthProfileStoreSources } from "../../agents/auth-profiles/runtime-snapshots.js";
import type { RuntimeAuthProfileStore } from "../../agents/auth-profiles/types.js";
import {
  isActiveUnusableWindow,
  readAuthProfileUsageStats,
} from "../../agents/auth-profiles/usage-state.js";
import { resolveProviderIdForAuth } from "../../agents/provider-auth-aliases.js";
import { resolveProviderDisplayName } from "../../agents/provider-display-name.js";
import { signInNeedsApiKeyForVoice } from "../../agents/voice-sign-in-policy.js";
import type { OpenClawConfig } from "../../config/config.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { resolveUsageProviderId } from "../../infra/provider-usage.shared.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { normalizePluginsConfig, resolveEnableState } from "../../plugins/config-state.js";
import type { ProviderAuthMethod } from "../../plugins/provider-authentication.types.js";
import { getActivePluginRegistry } from "../../plugins/runtime.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import type { PluginOrigin } from "../../plugins/types.js";
import { refreshActiveProviderAuthRuntimeSnapshot } from "../../secrets/runtime.js";
import { createChatAbortOps } from "../chat-abort-ops.js";
import { abortChatRunsForProvider } from "../chat-abort.js";
import { refreshModelAuthStateAfterMutation } from "../model-auth-refresh.js";
import { hasGatewayAdminScope } from "../operator-scopes.js";
import { loadDeferredCatalog, readPreparedCatalog } from "../server-model-catalog-auth.js";
import { formatForLog } from "../ws-log.js";
import {
  captureLocalStateMutationGuard,
  localStateOwnerChangedError,
} from "./local-state-owner.js";
import { resolveModelAuthAgentScope } from "./model-auth-agent-scope.js";
import { modelsAuthRefreshHandlers } from "./models-auth-refresh.js";
import { readModelAuthStatusFacts } from "./models-auth-status-facts.js";
import { readProviderUsage } from "./models-auth-status-usage-cache.js";
import type {
  ModelAuthExpiry,
  ModelAuthLogoutResult,
  ModelAuthStatusProvider,
  ModelAuthStatusResult,
} from "./models-auth-status.types.js";
import { getProviderUsageRuntimeSnapshot } from "./provider-usage-runtime.js";
import { respondError, respondUnavailableOnThrow } from "./response.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestContext, GatewayRequestHandlers } from "./types.js";
import { assertValidParams } from "./validation.js";

const log = createSubsystemLogger("models-auth-status");
// Known presentation labels only. Never project arbitrary provider or token metadata.
const PROFILE_PLAN_LABELS = new Map([
  ["free", "Free"],
  ["plus", "Plus"],
  ["pro", "Pro"],
  ["team", "Business"],
  ["business", "Business"],
  ["enterprise", "Enterprise"],
  ["edu", "Edu"],
  ["google-ai-ultra", "Google AI Ultra plan"],
]);

const PROVIDER_REVOKE_TIMEOUT_MS = 30_000;

/**
 * A provider's auth methods from the loaded plugin registry; a status read never
 * loads a plugin to find its account actions.
 */
function listLoadedAuthMethods(provider: string): readonly ProviderAuthMethod[] {
  const registry =
    getPluginRuntimeGatewayRequestScope()?.pluginRegistry ?? getActivePluginRegistry();
  const providerId = normalizeProviderId(provider);
  return (
    registry?.providers.find((entry) => normalizeProviderId(entry.provider.id) === providerId)
      ?.provider.auth ?? []
  );
}

function projectOAuthAccountActions(
  provider: string,
  cfg?: OpenClawConfig,
  manifestPlugins?: readonly {
    id: string;
    origin: PluginOrigin;
    enabledByDefault?: boolean;
    providerAuthChoices?: readonly {
      provider: string;
      supportsRevoke?: boolean;
      disconnectLabel?: string;
      accountManagementUrl?: string;
      accountManagementLabel?: string;
    }[];
  }[],
): ModelAuthStatusProvider["oauthAccountActions"] {
  const methods = listLoadedAuthMethods(provider);
  // Disconnect and the manage link may come from different auth methods.
  const revoking = methods.find((method) => method.revoke);
  const managing = methods.find(
    (method) =>
      method.accountManagementUrl && URL.parse(method.accountManagementUrl)?.protocol === "https:",
  );
  const normalizedProvider = normalizeProviderId(provider);
  const normalizedPlugins = cfg ? normalizePluginsConfig(cfg.plugins) : undefined;
  const manifestChoices =
    manifestPlugins?.flatMap((plugin) => {
      const enabled = normalizedPlugins
        ? resolveEnableState(plugin.id, plugin.origin, normalizedPlugins, plugin.enabledByDefault)
            .enabled
        : true;
      return (plugin.providerAuthChoices ?? [])
        .filter((choice) => normalizeProviderId(choice.provider) === normalizedProvider)
        .map((choice) => ({ choice, enabled }));
    }) ?? [];
  const manifestRevoking = manifestChoices.find(
    ({ choice, enabled }) => enabled && choice.supportsRevoke,
  )?.choice;
  const manifestManaging = manifestChoices.find(
    ({ choice }) =>
      choice.accountManagementUrl && URL.parse(choice.accountManagementUrl)?.protocol === "https:",
  )?.choice;
  const hasDisconnect = Boolean(revoking || manifestRevoking);
  const disconnectLabel = (revoking?.disconnectLabel ?? manifestRevoking?.disconnectLabel)?.trim();
  const manageUrl = managing?.accountManagementUrl ?? manifestManaging?.accountManagementUrl;
  const manageLabel = (
    managing?.accountManagementLabel ?? manifestManaging?.accountManagementLabel
  )?.trim();
  if (!hasDisconnect && !manageUrl) {
    return undefined;
  }
  return {
    ...(hasDisconnect ? { disconnect: disconnectLabel ? { label: disconnectLabel } : {} } : {}),
    ...(manageUrl
      ? {
          manage: {
            url: manageUrl,
            ...(manageLabel ? { label: manageLabel } : {}),
          },
        }
      : {}),
  };
}

function resolveAuthRefreshScope(cfg: OpenClawConfig): {
  providerIds: string[];
  profileIds?: string[];
} {
  const discovery = externalCliDiscoveryForConfigStatus({ cfg });
  if (discovery.mode !== "scoped") {
    return { providerIds: [] };
  }
  const providerIds = [...(discovery.providerIds ?? [])];
  const profileIds = [...(discovery.profileIds ?? [])];
  return {
    providerIds,
    ...(profileIds.length > 0 ? { profileIds } : {}),
  };
}

function readProviderParam(params: Record<string, unknown>): string | null {
  const raw = params.provider;
  if (typeof raw !== "string") {
    return null;
  }
  const provider = normalizeProviderId(raw);
  return provider || null;
}

type LogoutProfileSelection = { ok: true; profileIds?: string[] } | { ok: false; message: string };

function readLogoutProfileSelection(params: Record<string, unknown>): LogoutProfileSelection {
  if (!("profileIds" in params)) {
    return { ok: true };
  }
  if (!Array.isArray(params.profileIds) || params.profileIds.length === 0) {
    return { ok: false, message: "profileIds must be a non-empty string array" };
  }
  for (const value of params.profileIds) {
    if (typeof value !== "string" || !value.trim()) {
      return { ok: false, message: "profileIds must be a non-empty string array" };
    }
  }
  return { ok: true, profileIds: normalizeUniqueStringEntries(params.profileIds) };
}

// UI expiry fields are emitted only when both timestamp and remaining duration
// are valid, keeping profile/provider expiry shapes all-or-nothing.
function buildExpiry(
  remainingMs: number | undefined,
  expiresAt: number | undefined,
): ModelAuthExpiry | undefined {
  const normalizedExpiresAt = asDateTimestampMs(expiresAt);
  if (normalizedExpiresAt === undefined || typeof remainingMs !== "number") {
    return undefined;
  }
  return { at: normalizedExpiresAt, remainingMs, label: formatRemainingShort(remainingMs) };
}

type ModelAuthStatusRollup = Pick<AuthProviderHealth, "status" | "expiresAt" | "remainingMs">;

function aggregateProfileStatus(
  profiles: AuthProviderHealth["profiles"],
  now: number,
): ModelAuthStatusRollup {
  const statuses = new Set<AuthProfileHealthStatus>(profiles.map((profile) => profile.status));
  const status = (["expired", "missing", "expiring", "ok", "static"] as const).find((candidate) =>
    statuses.has(candidate),
  );
  const expirable = profiles
    .map((p) => p.expiresAt)
    .filter((v): v is number => asDateTimestampMs(v) !== undefined);
  const expiresAt = expirable.length > 0 ? Math.min(...expirable) : undefined;
  const remainingMs = expiresAt !== undefined ? expiresAt - now : undefined;
  return { status: status ?? "static", expiresAt, remainingMs };
}

/**
 * Aggregate the effective refreshable credential status for the dashboard.
 * OAuth remains authoritative when present; token credentials are the
 * supported fallback after an OAuth-to-token migration. Explicit auth-order
 * exclusions remain authoritative through `effectiveProfiles`.
 *
 * `expectsOAuth` keeps an API-key-only provider `missing` after config switches
 * to OAuth but login has not completed.
 */
export function aggregateRefreshableAuthStatus(
  prov: AuthProviderHealth,
  now: number = Date.now(),
  expectsOAuth = false,
): ModelAuthStatusRollup {
  const profiles = prov.effectiveProfiles ?? prov.profiles;
  for (const type of ["oauth", "token"] as const) {
    const selected = profiles.filter((profile) => profile.type === type);
    if (selected.length > 0) {
      return aggregateProfileStatus(selected, now);
    }
  }
  if (expectsOAuth) {
    return { status: "missing" };
  }
  return { status: prov.status, expiresAt: prov.expiresAt, remainingMs: prov.remainingMs };
}

async function refreshAfterCredentialMutation(
  context: GatewayRequestContext,
  agentId: string,
): Promise<string | undefined> {
  try {
    await refreshModelAuthStateAfterMutation(context.getRuntimeConfig, agentId);
    return undefined;
  } catch (error) {
    log.warn(`credential change saved but auth refresh failed: ${formatForLog(error)}`);
    return "Model auth changes were saved, but the Gateway could not refresh them. Run `openclaw gateway restart` to apply the saved changes.";
  }
}

export const modelsAuthStatusHandlers: GatewayRequestHandlers = {
  ...modelsAuthRefreshHandlers,
  "models.authSetApiKey": async (options) => {
    const { params, respond, context, client } = options;
    const expectedOwnerId = params.expectedOwnerId;
    if (
      !assertValidParams(params, validateModelsAuthSetApiKeyParams, "models.authSetApiKey", respond)
    ) {
      return;
    }
    // The save writes credentials and can widen the model allowlist: both need live requester authority.
    const requestAuthority = readGatewayRequestMutationAuthority(options);
    let assertCurrent: () => void = requestAuthority.assertCurrent;
    if (expectedOwnerId !== undefined) {
      if (typeof expectedOwnerId !== "string" || !expectedOwnerId.trim()) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          "expectedOwnerId must be a non-empty string",
        );
        return;
      }
      if (!hasGatewayAdminScope(client)) {
        respondError(respond, ErrorCodes.FORBIDDEN, "missing scope: operator.admin");
        return;
      }
      try {
        const assertOwnerCurrent = captureLocalStateMutationGuard(expectedOwnerId, options);
        assertCurrent = () => {
          requestAuthority.assertCurrent();
          assertOwnerCurrent();
        };
      } catch (error) {
        respond(false, undefined, localStateOwnerChangedError(error));
        return;
      }
    }
    const provider = normalizeProviderId(params.provider);
    await respondUnavailableOnThrow(respond, async () => {
      const config = context.getRuntimeConfig();
      // CLI-only target semantics must not load the model-command runtime during Gateway startup.
      const scope =
        expectedOwnerId !== undefined
          ? {
              ok: true as const,
              ...(await import("../../commands/models/shared.js")).resolveModelsTargetAgent(
                config,
                params.agentId,
                { kind: "mutation" },
              ),
            }
          : resolveModelAuthAgentScope(config, params.agentId);
      if (!scope.ok) {
        respond(false, undefined, scope.error);
        return;
      }
      const { saveModelProviderApiKey } = await import("../../commands/models/auth-api-key.js");
      const requestedProfileId =
        typeof params.profileId === "string" && params.profileId.trim()
          ? params.profileId.trim()
          : undefined;
      const {
        profileId,
        warning: configWarning,
        billingRouteWarnings,
        modelAccess,
      } = await saveModelProviderApiKey({
        config,
        provider,
        apiKey: params.apiKey,
        ...(requestedProfileId ? { profileId: requestedProfileId } : {}),
        agentId: scope.agentId,
        agentDir: scope.agentDir,
        assertCurrent,
      });
      if (modelAccess) {
        log.info(modelAccess);
      }
      const refreshWarning = await refreshAfterCredentialMutation(context, scope.agentId);
      const warning = [configWarning, refreshWarning].filter(Boolean).join(" ");
      const result: ModelsAuthSetApiKeyResult = {
        provider,
        profileId,
        ...(warning ? { warning } : {}),
        ...(billingRouteWarnings?.length ? { billingRouteWarnings } : {}),
      };
      respond(true, result, undefined);
    });
  },
  "models.authLogout": async ({ params, respond, context }) => {
    const provider = readProviderParam(params);
    if (!provider) {
      respondError(respond, ErrorCodes.INVALID_REQUEST, "provider is required");
      return;
    }
    const selection = readLogoutProfileSelection(params);
    if (!selection.ok) {
      respondError(respond, ErrorCodes.INVALID_REQUEST, selection.message);
      return;
    }
    if (
      (params.credentialType !== undefined && params.credentialType !== "api_key") ||
      (params.credentialType !== undefined && selection.profileIds !== undefined)
    ) {
      respondError(
        respond,
        ErrorCodes.INVALID_REQUEST,
        "Choose either API keys or specific profiles",
      );
      return;
    }
    const revoke = params.revoke !== undefined;
    if (revoke && (params.revoke !== true || selection.profileIds?.length !== 1)) {
      respondError(respond, ErrorCodes.INVALID_REQUEST, "revoke requires exactly one profileId");
      return;
    }
    const apiKeyOnly = params.credentialType === "api_key";
    await respondUnavailableOnThrow(respond, async () => {
      const cfg = context.getRuntimeConfig();
      const scope = resolveModelAuthAgentScope(cfg, params.agentId);
      if (!scope.ok) {
        respond(false, undefined, scope.error);
        return;
      }
      const { agentDir } = scope;
      const authProvider = resolveProviderIdForAuth(provider, { config: cfg });
      const store = await ensureAuthProfileStoreWithoutExternalProfilesAsync(agentDir);
      const availableProfiles = listProfilesForProvider(store, provider);
      const removedProfiles =
        selection.profileIds ??
        availableProfiles.filter((profileId) => {
          const credential = store.profiles[profileId];
          return !apiKeyOnly || (credential?.type === "api_key" && !credential.keyRef);
        });
      if (
        selection.profileIds &&
        selection.profileIds.some((profileId) => !availableProfiles.includes(profileId))
      ) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          "profileIds contain unavailable auth profiles",
        );
        return;
      }
      if (revoke) {
        const profileId = removedProfiles[0]!;
        const credential = store.profiles[profileId];
        let revokeGrant = listLoadedAuthMethods(provider).find((method) => method.revoke)?.revoke;
        if (!revokeGrant) {
          const [{ resolveOwningPluginIdsForProvider }, { resolvePluginProvidersCore }] =
            await Promise.all([
              import("../../plugins/providers.js"),
              import("../../plugins/providers.runtime.js"),
            ]);
          const onlyPluginIds = resolveOwningPluginIdsForProvider({ provider, config: cfg });
          if (onlyPluginIds && onlyPluginIds.length > 0) {
            const providerId = normalizeProviderId(provider);
            revokeGrant = resolvePluginProvidersCore({
              config: cfg,
              onlyPluginIds: [...onlyPluginIds],
            })
              .find((entry) => normalizeProviderId(entry.id) === providerId)
              ?.auth?.find((method) => method.revoke)?.revoke;
          }
        }
        if (credential?.type !== "oauth" || !revokeGrant) {
          respondError(
            respond,
            ErrorCodes.INVALID_REQUEST,
            "This sign-in cannot be disconnected at its provider. Sign out on this device instead.",
          );
          return;
        }
        // The saved sign-in stays until the provider confirms the grant is gone.
        try {
          await revokeGrant({
            profileId,
            credential,
            config: cfg,
            signal: AbortSignal.timeout(PROVIDER_REVOKE_TIMEOUT_MS),
          });
        } catch (error) {
          log.warn(`provider revoke failed for ${provider}: ${formatForLog(error)}`);
          respondError(
            respond,
            ErrorCodes.UNAVAILABLE,
            `${formatErrorMessage(error)} The sign-in is still saved on this device.`,
          );
          return;
        }
      }
      const { removeModelAuthCredentials } = await import("../../commands/models/auth-logout.js");
      const configWarning = await removeModelAuthCredentials({
        cfg,
        agentDir,
        profileIds: removedProfiles,
        ...(apiKeyOnly ? { apiKeyProvider: provider } : {}),
        ...(!apiKeyOnly && !selection.profileIds ? { provider } : {}),
      });
      // A provider-wide abort would terminate runs using credentials this
      // logout preserved (other profiles, tokens, or the config API key). Abort
      // entries do not carry the profile id, so a targeted logout cannot scope
      // the abort and instead leaves in-flight runs to fail on their next
      // request; only a full-provider logout revokes everything and aborts.
      const { runIds: abortedRunIds } =
        selection.profileIds || apiKeyOnly
          ? { runIds: [] as string[] }
          : abortChatRunsForProvider(createChatAbortOps(context), {
              cfg,
              providerId: authProvider,
              agentId: scope.agentId,
            });
      const refreshWarning = await refreshAfterCredentialMutation(context, scope.agentId);
      const warning = [configWarning, refreshWarning].filter(Boolean).join(" ");
      const result: ModelAuthLogoutResult = {
        provider,
        removedProfiles,
        abortedRunIds,
        ...(warning ? { warning } : {}),
      };
      respond(true, result, undefined);
    });
  },
  "models.authStatus": async ({ params, respond, context, client }) => {
    const now = Date.now();
    const refreshRequested = Boolean(params.refresh);
    const includeProfileIdentity = hasGatewayAdminScope(client);
    const resolveScope = (cfg: OpenClawConfig) =>
      resolveModelAuthAgentScope(
        cfg,
        params.agentId === undefined || params.agentId === ""
          ? tryResolveAmbientOwnerAgentId(cfg)
          : params.agentId,
      );
    await respondUnavailableOnThrow(respond, async () => {
      let cfg = context.getRuntimeConfig();
      let scope = resolveScope(cfg);
      if (!scope.ok) {
        respond(false, undefined, scope.error);
        return;
      }
      if (refreshRequested) {
        // Refresh into the transient prepared owner; mutations alone clear warmed auth state.
        await refreshRuntimeAuthProfileStoreSources();
        await refreshActiveProviderAuthRuntimeSnapshot();
        cfg = context.getRuntimeConfig();
        scope = resolveScope(cfg);
        if (!scope.ok) {
          respond(false, undefined, scope.error);
          return;
        }
      }
      const preparedSnapshot = refreshRequested
        ? await loadDeferredCatalog(context, scope.agentId, {
            readOnly: true,
            authScope: resolveAuthRefreshScope(cfg),
            refreshAuth: true,
            refreshFullCatalog: false,
          })
        : await readPreparedCatalog(context, scope.agentId);
      if (!preparedSnapshot) {
        // A lifecycle replacement may temporarily withdraw this owner. Status must not
        // rediscover credentials or turn missing preparation into a connection failure.
        const result: ModelAuthStatusResult = {
          ts: now,
          providers: [],
          unavailable: {
            code: "PREPARED_MODEL_AUTH_UNAVAILABLE",
            message:
              "Model authentication status is unavailable. Refresh Models after setup finishes; restart the Gateway if it persists.",
          },
        };
        respond(true, result, undefined);
        return;
      }
      cfg = preparedSnapshot.config;
      const nameSources = { config: cfg, owners: preparedSnapshot.metadataSnapshot.owners };
      const { agentId, agentDir } = preparedSnapshot;
      const store: RuntimeAuthProfileStore = preparedSnapshot.authStore;
      const {
        authAliasLookupParams,
        apiKeys,
        explicitConfigApiKeyProviders,
        expectsOAuth,
        authHealth,
        usageProviderIds,
        externalProfileIds,
        logoutProfileIds,
        configBoundProfileIds,
        configBoundAuthProviders,
        providerCapabilities,
      } = readModelAuthStatusFacts(preparedSnapshot, refreshRequested, now);

      const providerUsageRuntime = await getProviderUsageRuntimeSnapshot({
        config: cfg,
        agentId,
        agentDir,
        store,
      });
      const usageParams = {
        agentId,
        agentDir,
        authStore: providerUsageRuntime.store,
        configRef: cfg,
        credentialKey: providerUsageRuntime.credentialKey,
        forceRefresh: refreshRequested,
        providerIds: usageProviderIds,
        now,
      };
      const { usageByProvider, refreshAt: usageRefreshAt } = await readProviderUsage({
        ...usageParams,
        awaitRefresh: Boolean(params.refreshUsage),
      });

      const providers: ModelAuthStatusProvider[] = [];
      for (const prov of authHealth.providers) {
        const providerKey = normalizeProviderId(prov.provider);
        const authProviderKey = resolveProviderIdForAuth(prov.provider, authAliasLookupParams);
        const profileOrder = resolveExplicitAuthOrderSelection({
          storeOrder: store.order,
          configuredOrder: cfg.auth?.order,
          providerKey,
          providerAuthKey: authProviderKey,
        });
        const storedOrderKey =
          findNormalizedProviderKey(store.order, authProviderKey) ??
          findNormalizedProviderKey(store.order, providerKey);
        const localOrderStored =
          storedOrderKey !== undefined &&
          store.runtimeLocalOrderProviderIds?.includes(storedOrderKey);
        const localProfileIds = new Set(
          store.runtimeLocalProfileIds ??
            Object.keys(store.profiles).filter((profileId) => !externalProfileIds.has(profileId)),
        );
        const providerOrderLocked = configBoundAuthProviders.has(authProviderKey);
        const configuredOrderLocked = profileOrder.order !== undefined && !profileOrder.fromStore;
        const usageProfile =
          prov.profiles.find((profile) => profile.type === "oauth" || profile.type === "token") ??
          prov.profiles.find((profile) => profile.type === "api_key");
        const usageKey = resolveUsageProviderId(prov.provider, {
          credentialType: usageProfile?.type,
        });
        const usage = usageKey ? usageByProvider.get(usageKey) : undefined;
        const rollup = aggregateRefreshableAuthStatus(
          prov,
          Date.now(),
          expectsOAuth.has(prov.provider),
        );
        const rawApiKey = apiKeys.get(providerKey);
        const effectiveProfileOrder = (prov.effectiveProfiles ?? prov.profiles).map(
          (profile) => profile.profileId,
        );
        const apiKey =
          rawApiKey?.source === "env" &&
          effectiveProfileOrder.length > 0 &&
          !explicitConfigApiKeyProviders.has(providerKey)
            ? { ...rawApiKey, shadowedByProfiles: true as const }
            : rawApiKey;
        const hasRefreshableProfile = prov.profiles.some(
          (profile) => profile.type === "oauth" || profile.type === "token",
        );
        providers.push({
          provider: prov.provider,
          authProvider: authProviderKey,
          displayName: resolveProviderDisplayName(prov.provider, nameSources),
          status:
            apiKey && !hasRefreshableProfile && rollup.status === "missing"
              ? "static"
              : rollup.status,
          expiry: buildExpiry(rollup.remainingMs, rollup.expiresAt),
          profiles: prov.profiles.map((prof) => {
            const metadata = resolveAuthProfileMetadata({ cfg, store, profileId: prof.profileId });
            const usageStats = readAuthProfileUsageStats(store, prof.profileId);
            const lastUsedAt = usageStats?.lastUsed;
            const blockedActive = isActiveUnusableWindow(usageStats?.blockedUntil, now);
            const blockedUntil = blockedActive ? usageStats?.blockedUntil : undefined;
            const blockedModel =
              usageStats?.blockedScope === "model" ? usageStats.blockedModel : undefined;
            const cooldownUntil = isActiveUnusableWindow(usageStats?.cooldownUntil, now)
              ? usageStats?.cooldownUntil
              : undefined;
            const disabledUntil = isActiveUnusableWindow(usageStats?.disabledUntil, now)
              ? usageStats?.disabledUntil
              : undefined;
            const disabledActive = disabledUntil !== undefined;
            const unusableReason = disabledActive
              ? usageStats?.disabledReason
              : cooldownUntil !== undefined
                ? usageStats?.cooldownReason
                : undefined;
            const recoveryHint =
              disabledUntil !== undefined || cooldownUntil !== undefined
                ? buildAuthProfileUnusableHint({
                    kind: disabledActive ? "disabled" : "cooldown",
                    reason: unusableReason,
                    provider: prof.provider,
                    profileId: prof.profileId,
                  })
                : undefined;
            const profile: ModelAuthStatusProvider["profiles"][number] = {
              profileId: prof.profileId,
              type: prof.type,
              status: prof.status,
              reasonCode: prof.reasonCode,
              source: configBoundProfileIds.has(prof.profileId)
                ? "config"
                : externalProfileIds.has(prof.profileId)
                  ? "external"
                  : localProfileIds.has(prof.profileId)
                    ? "saved"
                    : "inherited",
              expiry: buildExpiry(
                prof.expiresAt === undefined ? prof.remainingMs : prof.expiresAt - Date.now(),
                prof.expiresAt,
              ),
              ...(blockedUntil !== undefined
                ? {
                    blockedUntil,
                    ...(usageStats?.blockedReason
                      ? { blockedReason: usageStats.blockedReason }
                      : {}),
                    ...(usageStats?.blockedSource
                      ? { blockedSource: usageStats.blockedSource }
                      : {}),
                    blockedScope: blockedModel ? ("model" as const) : ("profile" as const),
                    ...(blockedModel ? { blockedModel } : {}),
                  }
                : {}),
              ...(cooldownUntil !== undefined
                ? {
                    cooldownUntil,
                    ...(usageStats?.cooldownReason
                      ? { cooldownReason: usageStats.cooldownReason }
                      : {}),
                    ...(usageStats?.cooldownClassification
                      ? { cooldownClassification: usageStats.cooldownClassification }
                      : {}),
                  }
                : {}),
              ...(disabledUntil !== undefined
                ? {
                    disabledUntil,
                    ...(usageStats?.disabledReason
                      ? { disabledReason: usageStats.disabledReason }
                      : {}),
                  }
                : {}),
              ...(recoveryHint ? { recoveryHint } : {}),
            };
            if (includeProfileIdentity) {
              const credential = store.profiles[prof.profileId];
              profile.refreshExpiresAt =
                credential?.type === "oauth" ? credential.refreshExpiresAt : undefined;
              const planLabel =
                credential?.type === "oauth"
                  ? (PROFILE_PLAN_LABELS.get(credential.chatgptPlanType?.toLowerCase() ?? "") ??
                    PROFILE_PLAN_LABELS.get(credential.subscriptionType?.toLowerCase() ?? ""))
                  : undefined;
              const renameTarget = resolveAuthProfileDisplayNameTarget({
                cfg,
                store,
                agentDir,
                profileId: prof.profileId,
                configBound: configBoundProfileIds.has(prof.profileId),
              });
              if (metadata.displayName) {
                profile.displayName = metadata.displayName;
              }
              if (planLabel) {
                profile.planLabel = planLabel;
              }
              if (renameTarget === "local" || renameTarget === "shared") {
                profile.renameSupported = true;
                profile.source = "saved";
              } else if (renameTarget === "config") {
                profile.nameManagedByConfig = true;
              } else if (renameTarget === "external") {
                profile.source = "external";
              }
            }
            if (prof.reasonCode === "setup_inactive") {
              profile.displayName = "Saved sign-in (inactive)";
            }
            if (includeProfileIdentity && metadata.email) {
              profile.email = metadata.email;
            }
            if (includeProfileIdentity && lastUsedAt) {
              profile.lastUsedAt = lastUsedAt;
            }
            if (logoutProfileIds.has(prof.profileId)) {
              profile.logoutSupported = true;
            }
            return profile;
          }),
          effectiveProfileOrder,
          ...(profileOrder.order !== undefined ? { profileOrder: profileOrder.order } : {}),
          ...(profileOrder.fromStore && localOrderStored ? { profileOrderStored: true } : {}),
          ...(providerOrderLocked
            ? { profileOrderLocked: "provider-config" as const }
            : configuredOrderLocked
              ? { profileOrderLocked: "auth-config" as const }
              : {}),
          ...(apiKey ? { apiKey } : {}),
          oauthAccountActions: hasRefreshableProfile
            ? projectOAuthAccountActions(
                prov.provider,
                cfg,
                preparedSnapshot.metadataSnapshot.manifestRegistry.plugins,
              )
            : undefined,
          ...(!apiKey &&
          !prov.profiles.some((profile) => profile.type === "api_key") &&
          signInNeedsApiKeyForVoice(store, prov.provider)
            ? { voiceApiKeyRequired: true as const }
            : {}),
          usage:
            usage && usageKey
              ? {
                  providerId: usageKey,
                  windows: usage.windows,
                  ...(usage.summary ? { summary: usage.summary } : {}),
                  ...(usage.plan ? { plan: usage.plan } : {}),
                  ...(usage.billing?.length ? { billing: usage.billing } : {}),
                  ...(includeProfileIdentity && usage.authProfileId
                    ? { authProfileId: usage.authProfileId }
                    : {}),
                  ...(includeProfileIdentity && usage.accountEmail
                    ? { accountEmail: usage.accountEmail }
                    : {}),
                }
              : undefined,
        });
      }
      // Native login has no saved profile. Project the already-prepared display facts;
      // a status read must never probe a CLI or manufacture a removable account.
      for (const [provider, mode] of Object.entries(preparedSnapshot.authModes)) {
        if (typeof mode !== "object" || !mode.display) {
          continue;
        }
        const existing = providers.find((entry) => entry.provider === provider);
        if (existing) {
          existing.nativeAuth = mode.display;
        } else {
          providers.push({
            provider,
            displayName: resolveProviderDisplayName(provider, nameSources),
            status: "ok",
            profiles: [],
            nativeAuth: mode.display,
          });
        }
      }
      const result: ModelAuthStatusResult = {
        ts: now,
        providers,
        providerCapabilities,
        usageRefreshAt,
      };
      respond(true, result, undefined);
    });
  },
};
