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
import { readCredentialDisplayName } from "../../agents/auth-profiles/identity.js";
import { buildAuthProfileUnusableHint } from "../../agents/auth-profiles/oauth-refresh-failure.js";
import { getPreparedSharedAuthStoreOwnership } from "../../agents/auth-profiles/path-resolve.js";
import { personalSignInStatus } from "../../agents/auth-profiles/personal-store.js";
import { CLAUDE_CLI_PROFILE_ID } from "../../agents/auth-profiles/profile-ids.js";
import { refreshRuntimeAuthProfileStoreSources } from "../../agents/auth-profiles/runtime-snapshots.js";
import { readPersonalCatalogProfiles } from "../../agents/auth-profiles/sqlite-read.js";
import type { RuntimeAuthProfileStore } from "../../agents/auth-profiles/types.js";
import {
  hasPermanentSignInFailure,
  hasRejectedSetupSignIn,
  isActiveUnusableWindow,
  readAuthProfileUsageStats,
} from "../../agents/auth-profiles/usage-state.js";
import { resolveLegacyInheritedAuthAgentId } from "../../agents/legacy-inherited-auth-dir.js";
import { resolveProviderIdForAuth } from "../../agents/provider-auth-aliases.js";
import { resolveProviderDisplayName } from "../../agents/provider-display-name.js";
import { signInNeedsApiKeyForVoice } from "../../agents/voice-sign-in-policy.js";
import { formatRecoveryCommand } from "../../cli/command-format.js";
import type { OpenClawConfig } from "../../config/config.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { resolveUsageProviderId } from "../../infra/provider-usage.shared.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { ProviderAuthMethod } from "../../plugins/provider-authentication.types.js";
import { getActivePluginRegistry } from "../../plugins/runtime.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { refreshActiveProviderAuthRuntimeSnapshot } from "../../secrets/runtime.js";
import { captureOpenClawStateReadWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { listUserProfileAuthLinksAsync } from "../../state/user-model-accounts.js";
import { createChatAbortOps } from "../chat-abort-ops.js";
import { abortChatRunsForProvider } from "../chat-abort.js";
import { refreshModelAuthStateAfterMutation } from "../model-auth-refresh.js";
import { hasGatewayAdminScope, READ_SCOPE } from "../operator-scopes.js";
import { loadDeferredCatalog, readPreparedCatalog } from "../server-model-catalog-auth.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { formatForLog } from "../ws-log.js";
import { hasCurrentPersonalGatewaySource } from "./gateway-personal-caller.js";
import {
  captureLocalStateMutationGuard,
  localStateOwnerChangedError,
} from "./local-state-owner.js";
import { resolveModelAuthAgentScope } from "./model-auth-agent-scope.js";
import { modelsAuthRefreshHandlers } from "./models-auth-refresh.js";
import { readModelAuthStatusFacts } from "./models-auth-status-facts.js";
import { readProviderUsage, type ProviderUsageStatus } from "./models-auth-status-usage-cache.js";
import type {
  ModelAuthExpiry,
  ModelAuthLogoutResult,
  ModelAuthStatusProvider,
  ModelAuthStatusResult,
  PersonalModelAccountStatus,
} from "./models-auth-status.types.js";
import { getProviderUsageRuntimeSnapshot } from "./provider-usage-runtime.js";
import { respondError, respondUnavailableOnThrow } from "./response.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type {
  GatewayRequestContext,
  GatewayRequestHandlerOptions,
  GatewayRequestHandlers,
} from "./types.js";
import { prepareUserModelAccountAction } from "./users-model-account-access.js";
import { assertValidParams } from "./validation.js";

const log = createSubsystemLogger("models-auth-status");
const PROFILE_PLAN_LABELS = new Map([
  ["prolite", "Pro Lite"],
  ["promax", "Pro Max"],
  ["team", "Business"],
  ["google-ai-ultra", "Google AI Ultra plan"],
]);

function formatProfilePlanLabel(plan: string | undefined): string | undefined {
  const normalized = plan?.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }
  return (
    PROFILE_PLAN_LABELS.get(normalized) ??
    normalized.replace(/[-_]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase())
  );
}

const PROVIDER_REVOKE_TIMEOUT_MS = 30_000;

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
): ModelAuthStatusProvider["oauthAccountActions"] {
  const methods = listLoadedAuthMethods(provider);
  const revoking = methods.find((method) => method.revoke);
  const managing = methods.find(
    (method) =>
      method.accountManagementUrl && URL.parse(method.accountManagementUrl)?.protocol === "https:",
  );
  const disconnectLabel = revoking?.disconnectLabel?.trim();
  const manageLabel = managing?.accountManagementLabel?.trim();
  if (!revoking && !managing?.accountManagementUrl) {
    return undefined;
  }
  return {
    ...(revoking ? { disconnect: disconnectLabel ? { label: disconnectLabel } : {} } : {}),
    ...(managing?.accountManagementUrl
      ? {
          manage: {
            url: managing.accountManagementUrl,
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
    return `Model auth changes were saved, but the Gateway could not refresh them. Run \`${formatRecoveryCommand("openclaw gateway restart")}\` to apply the saved changes.`;
  }
}

async function readPersonalAccountStatus(options: GatewayRequestHandlerOptions, now: number) {
  const { client, context } = options;
  const requester = client?.authenticatedUserProfile?.profileId;
  if (
    !requester ||
    !context.modelAccountConnectService ||
    !hasCurrentPersonalGatewaySource(client, context) ||
    !(await listUserProfileAuthLinksAsync(requester)).length
  ) {
    return undefined;
  }
  const result: Pick<ModelAuthStatusResult, "personalAccounts" | "personalExpiryAt"> = {};
  const action = await prepareUserModelAccountAction(options, undefined, READ_SCOPE);
  const { profiles } = await readPersonalCatalogProfiles(
    { requesterProfileId: action.owner },
    captureOpenClawStateReadWorkerContext(),
  );
  action.assertCurrent();
  let catalog: ReturnType<typeof context.modelAccountConnectService.catalog> | undefined;
  for (const [profileId, profile] of Object.entries(profiles)) {
    const selected: PersonalModelAccountStatus = { profileId };
    (result.personalAccounts ??= []).push(selected);
    const { credential } = profile;
    const { expiresAt, rejected } = personalSignInStatus(profile);
    if (rejected || (expiresAt !== undefined && expiresAt <= now)) {
      catalog ??= context.modelAccountConnectService.catalog(action);
      const provider = catalog.providers.find((entry) => entry.id === credential.provider);
      if (!provider) {
        selected.reconnectUnavailable = true;
        continue;
      }
      selected.reconnect = {
        provider: provider.id,
        displayName: provider.label,
        account: credential.email || readCredentialDisplayName(credential),
        lastUsedAt: profile.usageStats?.lastUsed,
        type: credential.type,
      };
    } else if (expiresAt !== undefined && expiresAt > now) {
      result.personalExpiryAt = Math.min(result.personalExpiryAt ?? Infinity, expiresAt);
    }
  }
  return result;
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
      const { ProviderKeySetInConfigError, saveModelProviderApiKey } =
        await import("../../commands/models/auth-api-key.js");
      const requestedProfileId =
        typeof params.profileId === "string" && params.profileId.trim()
          ? params.profileId.trim()
          : undefined;
      const saved = await saveModelProviderApiKey({
        config,
        provider,
        apiKey: params.apiKey,
        ...(requestedProfileId ? { profileId: requestedProfileId } : {}),
        ...(params.agentId ? { agentSelector: params.agentId } : {}),
        tokenPasteSurface: expectedOwnerId !== undefined ? "cli-via-gateway" : "gateway-rpc",
        agentId: scope.agentId,
        agentDir: scope.agentDir,
        ...(expectedOwnerId !== undefined ? { keepSharedKey: true } : {}),
        assertCurrent,
      }).catch((error: unknown) => {
        if (!(error instanceof ProviderKeySetInConfigError)) {
          throw error;
        }
        respondError(respond, ErrorCodes.INVALID_REQUEST, error.message, {
          details: { mutationAccepted: false },
        });
        return undefined;
      });
      if (!saved) {
        return;
      }
      const { profileId, warning: configWarning, billingRouteWarnings, modelAccess } = saved;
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
        const revokeGrant = listLoadedAuthMethods(provider).find((method) => method.revoke)?.revoke;
        if (credential?.type !== "oauth" || !revokeGrant) {
          respondError(
            respond,
            ErrorCodes.INVALID_REQUEST,
            "This sign-in cannot be disconnected at its provider. Sign out on this device instead.",
          );
          return;
        }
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
  "models.authStatus": async (options) => {
    const { params, respond, context, client } = options;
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
        configuredProfileByProvider,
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
      const nativeClaudeMode = preparedSnapshot.authModes["claude-cli"];
      const readsNativeClaudeUsage =
        typeof nativeClaudeMode === "object" &&
        nativeClaudeMode.display?.kind === "subscription" &&
        !authHealth.providers.some(
          (prov) => resolveUsageProviderId(prov.provider) === "anthropic",
        ) &&
        !Object.values(cfg.skills?.entries ?? {}).some(
          (skill) => skill?.env?.CLAUDE_CONFIG_DIR || skill?.env?.CLAUDE_SECURESTORAGE_CONFIG_DIR,
        );
      const nativeClaudeUsageParams = {
        ...usageParams,
        providerIds: ["anthropic"],
        requiredAuthProfileId: CLAUDE_CLI_PROFILE_ID,
      };
      const [{ usageByProvider, refreshAt: sharedUsageRefreshAt }, nativeClaudeUsage] =
        await Promise.all([
          usageProviderIds.length > 0 || !readsNativeClaudeUsage
            ? readProviderUsage({ ...usageParams, awaitRefresh: Boolean(params.refreshUsage) })
            : { usageByProvider: new Map<string, ProviderUsageStatus>(), refreshAt: undefined },
          readsNativeClaudeUsage
            ? readProviderUsage({
                ...nativeClaudeUsageParams,
                awaitRefresh: Boolean(params.refreshUsage),
              }).catch(() => readProviderUsage({ ...nativeClaudeUsageParams, forceRefresh: false }))
            : undefined,
        ]);
      const nativeClaudeReading = nativeClaudeUsage?.usageByProvider.get("anthropic");
      const usageRefreshAt =
        sharedUsageRefreshAt === undefined || nativeClaudeUsage?.refreshAt === undefined
          ? (sharedUsageRefreshAt ?? nativeClaudeUsage?.refreshAt)
          : Math.min(sharedUsageRefreshAt, nativeClaudeUsage.refreshAt);
      const projectUsage = (
        usageKey: string,
        usage: ProviderUsageStatus,
      ): NonNullable<ModelAuthStatusProvider["usage"]> => ({
        providerId: usageKey,
        ...(usage.updatedAt ? { updatedAt: usage.updatedAt } : {}),
        windows: usage.windows,
        ...(usage.usageSource ? { usageSource: usage.usageSource } : {}),
        ...(usage.summary ? { summary: usage.summary } : {}),
        ...(usage.plan ? { plan: usage.plan } : {}),
        ...(usage.billing?.length ? { billing: usage.billing } : {}),
        ...(includeProfileIdentity && usage.authProfileId
          ? { authProfileId: usage.authProfileId }
          : {}),
        ...(includeProfileIdentity && usage.accountEmail
          ? { accountEmail: usage.accountEmail }
          : {}),
      });

      const sharedStore =
        includeProfileIdentity &&
        getPreparedSharedAuthStoreOwnership(process.env)?.location === "legacy-main" &&
        agentId === normalizeAgentId(resolveLegacyInheritedAuthAgentId(cfg));
      const localProfileIds = new Set(
        store.runtimeLocalProfileIds ??
          Object.keys(store.profiles).filter((profileId) => !externalProfileIds.has(profileId)),
      );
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
        const rejected =
          (!apiKey || apiKey.shadowedByProfiles) &&
          effectiveProfileOrder.length > 0 &&
          effectiveProfileOrder.every((id) => hasRejectedSetupSignIn(store, id));
        const hasRefreshableProfile = prov.profiles.some(
          (profile) => profile.type === "oauth" || profile.type === "token",
        );
        providers.push({
          provider: prov.provider,
          authProvider: authProviderKey,
          displayName: resolveProviderDisplayName(prov.provider, nameSources),
          status: rejected
            ? "missing"
            : apiKey && !hasRefreshableProfile && rollup.status === "missing"
              ? "static"
              : rollup.status,
          expiry: buildExpiry(rollup.remainingMs, rollup.expiresAt),
          profiles: prov.profiles.map((prof) => {
            const metadata = resolveAuthProfileMetadata({ cfg, store, profileId: prof.profileId });
            const usageStats = readAuthProfileUsageStats(store, prof.profileId);
            const lastUsedAt = Math.max(
              usageStats?.lastUsed ?? 0,
              usageStats?.lastInheritedUse ?? 0,
            );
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
              status:
                rejected && effectiveProfileOrder.includes(prof.profileId)
                  ? "missing"
                  : prof.status,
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
              if (
                !externalProfileIds.has(prof.profileId) &&
                (sharedStore || !localProfileIds.has(prof.profileId))
              ) {
                profile.shared = true;
              }
              if (hasPermanentSignInFailure(usageStats)) {
                profile.reconnectRequired = true;
              }
              if (
                prof.type === "api_key" &&
                configuredProfileByProvider.get(providerKey) === prof.profileId
              ) {
                profile.configuredForProvider = true;
              }
              const credential = store.profiles[prof.profileId];
              const storedProvider = resolveProviderIdForAuth(
                credential?.provider ?? prof.provider,
                { ...authAliasLookupParams, storedCredential: true },
              );
              if (storedProvider !== authProviderKey) {
                profile.provider = storedProvider;
              }
              if (providerUsageRuntime.accountProviders.has(prof.profileId)) {
                profile.accountUsage = true;
              }
              profile.refreshExpiresAt =
                credential?.type === "oauth" ? credential.refreshExpiresAt : undefined;
              const planLabel =
                credential?.type === "oauth"
                  ? (formatProfilePlanLabel(credential.chatgptPlanType) ??
                    formatProfilePlanLabel(credential.subscriptionType))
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
            ? projectOAuthAccountActions(prov.provider)
            : undefined,
          ...(!apiKey &&
          !prov.profiles.some((profile) => profile.type === "api_key") &&
          signInNeedsApiKeyForVoice(store, prov.provider)
            ? { voiceApiKeyRequired: true as const }
            : {}),
          usage: usage && usageKey ? projectUsage(usageKey, usage) : undefined,
        });
      }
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
            ...(provider === "claude-cli" &&
            nativeClaudeReading?.authProfileId === CLAUDE_CLI_PROFILE_ID
              ? { usage: projectUsage("anthropic", nativeClaudeReading) }
              : {}),
          });
        }
      }
      const result: ModelAuthStatusResult = {
        ts: now,
        providers,
        providerCapabilities,
        usageRefreshAt,
      };
      if (includeProfileIdentity) {
        result.sharedApiKeyProviders = sharedStore
          ? "all"
          : Object.keys(cfg.models?.providers ?? {}).map(normalizeProviderId);
      }
      try {
        const personal = await readPersonalAccountStatus(options, now);
        Object.assign(result, personal);
      } catch (error) {
        if (options.signal?.aborted || error instanceof SessionMutationAuthorizationChangedError) {
          throw error;
        }
      }
      respond(true, result, undefined);
    });
  },
};
