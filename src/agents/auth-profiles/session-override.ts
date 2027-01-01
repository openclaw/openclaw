import { normalizeUniqueTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import {
  matchesSessionAuthProfileOverrideSnapshot,
  resolveSessionAuthProfileOverrideSource,
} from "../../config/sessions/auth-profile-override-provenance.js";
import type { SessionEntryCohortReader } from "../../config/sessions/session-entry-read-runtime.types.js";
import {
  sessionEntryCommitGuardOptions,
  type SessionSourceAssertion,
} from "../../config/sessions/session-source-authority.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ProviderModelRouteAuthRequirement } from "../../plugin-sdk/provider-model-types.js";
import { resolveProviderModelRoutes } from "../../plugins/provider-model-routes.js";
import { resolveSessionPinnedHarnessId } from "../../sessions/agent-harness-session-key.js";
import { shouldPreserveUnavailableSessionAuthProfileOverride } from "../../sessions/auth-profile-preservation.js";
import { createLazyImportLoader } from "../../shared/lazy-promise.js";
import { isUserModelAuthProfileId } from "../../state/user-model-account-id.js";
import { listUserProfileAuthLinksAsync } from "../../state/user-model-accounts.js";
import {
  isConfiguredAwsSdkAuthProfileForProvider,
  isStoredCredentialCompatibleWithAuthProvider,
  resolveAuthProfileOrderWithMetadata,
} from "../auth-profiles/order.js";
import {
  isActiveUnusableWindow,
  isModelScopedCooldownReason,
  readAuthProfileUsageStats,
} from "../auth-profiles/usage-state.js";
import { isProfileInCooldown } from "../auth-profiles/usage.js";
import { resolveNativeLoginBackendId } from "../cli-runner/cli-backend-auth-policy.js";
import { resolveRunEntryCandidateRoute } from "../embedded-agent-runner/run-entry-runtime.js";
import { resolveProviderModelAuthPolicy } from "../model-auth-policy.js";
import { resolveModelProviderAuthConfig } from "../model-auth-provider-route.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import { resolveModelRouteIntent } from "../model-runtime-policy.js";
import { resolveDefaultModelForAgent } from "../model-selection.js";
import { resolveSessionRuntimeOverrideForProvider } from "../session-runtime-compat.js";
import { authProfilesLog } from "./constants.js";
import { createSelectedAuthProfileUnavailableError } from "./selection-error.js";
import { resolveSessionAuthProfilePreference } from "./selection-preference.js";
import { hasAnyAuthProfileStoreSourceAsync } from "./source-check.js";
import {
  ensureAuthProfileStoreAsync,
  loadAuthProfileStoreForRuntimeAsync,
} from "./store-runtime.js";
import type { AuthProfileStore } from "./types.js";

const sessionAccessorLoader = createLazyImportLoader(
  () => import("../../config/sessions/session-accessor.js"),
);

type SessionAuthProfileOverrideState = Pick<
  SessionEntry,
  "authProfileOverride" | "authProfileOverrideSource" | "authProfileOverrideCompactionCount"
>;
type SessionAuthProfileOverrideSnapshot = SessionAuthProfileOverrideState &
  Pick<SessionEntry, "sessionId">;
type SessionAuthProfileOverrideResult = {
  profileId: string | undefined;
  store: AuthProfileStore | undefined;
};

function profileAuthRequirement(params: {
  cfg: OpenClawConfig;
  store: AuthProfileStore | undefined;
  profileId: string;
}): ProviderModelRouteAuthRequirement | undefined {
  const credential = params.store?.profiles[params.profileId];
  const configured = params.cfg.auth?.profiles?.[params.profileId];
  const provider = credential?.provider ?? configured?.provider;
  if (!provider) {
    return undefined;
  }
  return (
    resolveProviderModelAuthPolicy({
      provider,
      mode: credential?.type ?? configured?.mode,
      authFlow: credential?.type === "oauth" ? credential.authFlow : undefined,
    }).authRequirement ?? undefined
  );
}

function applySessionAuthProfileOverrideState(
  entry: SessionEntry,
  state: SessionAuthProfileOverrideState,
  updatedAt: number,
): void {
  const apply = <K extends keyof SessionAuthProfileOverrideState>(
    key: K,
    value: SessionAuthProfileOverrideState[K],
  ) => {
    if (value === undefined) {
      delete entry[key];
    } else {
      entry[key] = value;
    }
  };
  apply("authProfileOverride", state.authProfileOverride);
  apply("authProfileOverrideSource", state.authProfileOverrideSource);
  apply("authProfileOverrideCompactionCount", state.authProfileOverrideCompactionCount);
  entry.updatedAt = Math.max(entry.updatedAt ?? 0, updatedAt);
}

function synchronizeSessionEntry(entry: SessionEntry, latest: SessionEntry): void {
  for (const key of Object.keys(entry)) {
    if (!Object.hasOwn(latest, key)) {
      Reflect.deleteProperty(entry, key);
    }
  }
  Object.assign(entry, latest);
}

async function persistSessionAuthProfileOverrideState(
  params: Parameters<typeof clearSessionAuthProfileOverride>[0] & {
    state: SessionAuthProfileOverrideState;
  },
): Promise<SessionEntry | undefined> {
  const { sessionEntry, sessionStore, sessionKey, state, storePath, expectedSnapshot } = params;
  params.assertCommitAllowed?.();
  const updatedAt = Date.now();
  if (!storePath) {
    if (expectedSnapshot && !Object.hasOwn(sessionStore, sessionKey)) {
      return undefined;
    }
    const latest = sessionStore[sessionKey] ?? sessionEntry;
    if (expectedSnapshot && !matchesSessionAuthProfileOverrideSnapshot(latest, expectedSnapshot)) {
      synchronizeSessionEntry(sessionEntry, latest);
      return latest;
    }
    const target = expectedSnapshot ? latest : sessionEntry;
    applySessionAuthProfileOverrideState(target, state, updatedAt);
    if (target !== sessionEntry) {
      synchronizeSessionEntry(sessionEntry, target);
    }
    sessionStore[sessionKey] = target;
    return target;
  }
  if (!expectedSnapshot) {
    applySessionAuthProfileOverrideState(sessionEntry, state, updatedAt);
    sessionStore[sessionKey] = sessionEntry;
  }
  const persisted = await (
    await sessionAccessorLoader.load()
  ).patchSessionEntryCore(
    { agentId: params.agentId, storePath, sessionKey },
    (current) => {
      if (
        expectedSnapshot &&
        !matchesSessionAuthProfileOverrideSnapshot(current, expectedSnapshot)
      ) {
        return null;
      }
      return {
        ...state,
        updatedAt: Math.max(current.updatedAt ?? 0, updatedAt),
      };
    },
    {
      ...(expectedSnapshot ? {} : { fallbackEntry: sessionEntry }),
      ...sessionEntryCommitGuardOptions(params.assertCommitAllowed),
    },
  );
  if (persisted) {
    if (expectedSnapshot) {
      synchronizeSessionEntry(sessionEntry, persisted);
    }
    sessionStore[sessionKey] = persisted;
  }
  return persisted ?? (expectedSnapshot ? undefined : sessionEntry);
}

function isProfileForProvider(params: {
  cfg: OpenClawConfig;
  providers: readonly string[];
  profileId: string;
  store: AuthProfileStore;
}): boolean {
  const entry = params.store.profiles[params.profileId];
  if (entry && !entry.provider) {
    return false;
  }
  return params.providers.some((provider) =>
    entry
      ? isStoredCredentialCompatibleWithAuthProvider({
          cfg: params.cfg,
          provider,
          credential: entry,
        })
      : isConfiguredAwsSdkAuthProfileForProvider({
          cfg: params.cfg,
          provider,
          profileId: params.profileId,
        }),
  );
}

function resolveSessionAuthProfileOverrideCompatibility(params: {
  cfg: OpenClawConfig;
  agentDir: string;
  entry: SessionEntry;
  store: AuthProfileStore;
  provider: string;
  providers: readonly string[];
}): "available" | "unavailable" | "personal-unavailable" | "incompatible" {
  const { cfg, agentDir, entry, store, provider, providers } = params;
  const profileId = entry.authProfileOverride?.trim();
  if (!profileId) {
    return "incompatible";
  }
  if (
    !store.profiles[profileId] &&
    !providers.some((candidateProvider) =>
      isConfiguredAwsSdkAuthProfileForProvider({ cfg, provider: candidateProvider, profileId }),
    )
  ) {
    if (isUserModelAuthProfileId(profileId)) {
      return "personal-unavailable";
    }
    return providers.some((candidateProvider) =>
      shouldPreserveUnavailableSessionAuthProfileOverride({
        cfg,
        agentDir,
        entry,
        store,
        currentProvider: entry.providerOverride ?? provider,
        provider: candidateProvider,
      }),
    )
      ? "unavailable"
      : "incompatible";
  }
  return isProfileForProvider({ cfg, providers, profileId, store }) ? "available" : "incompatible";
}

function uniqueProviders(provider: string, acceptedProviderIds?: readonly string[]): string[] {
  return normalizeUniqueTrimmedStringList(
    acceptedProviderIds?.length ? acceptedProviderIds : [provider],
  );
}

export async function resolveUserLinkedAuthProfile(params: {
  cfg: OpenClawConfig;
  agentDir: string;
  provider: string;
  requesterProfileId: string;
  acceptedProviderIds?: readonly string[];
  store?: AuthProfileStore;
}): Promise<{ profileId: string; store: AuthProfileStore } | undefined> {
  const providers = uniqueProviders(params.provider, params.acceptedProviderIds);
  const links = await listUserProfileAuthLinksAsync(params.requesterProfileId);
  const profileId = providers
    .map((provider) => links.find((link) => link.provider === provider)?.authProfileId)
    .find((id) => id !== undefined);
  if (!profileId) {
    return undefined;
  }
  const store =
    !params.store || isUserModelAuthProfileId(profileId)
      ? await loadAuthProfileStoreForRuntimeAsync(params.agentDir, {
          allowKeychainPrompt: false,
          profileId,
        })
      : params.store;
  return isProfileForProvider({ cfg: params.cfg, providers, profileId, store })
    ? { profileId, store }
    : undefined;
}

function isProfileGloballyInCooldown(store: AuthProfileStore, profileId: string): boolean {
  if (!isProfileInCooldown(store, profileId)) {
    return false;
  }
  const usage = readAuthProfileUsageStats(store, profileId);
  if (!usage) {
    return true;
  }
  const now = Date.now();
  return (
    isActiveUnusableWindow(usage.disabledUntil, now) ||
    (isActiveUnusableWindow(usage.blockedUntil, now) &&
      (usage.blockedScope !== "model" || !usage.blockedModel)) ||
    (isActiveUnusableWindow(usage.cooldownUntil, now) &&
      (!isModelScopedCooldownReason(usage.cooldownReason) || !usage.cooldownModel))
  );
}

export async function clearSessionAuthProfileOverride(params: {
  agentId: string;
  sessionEntry: SessionEntry;
  sessionStore: Record<string, SessionEntry>;
  sessionKey: string;
  storePath?: string;
  assertCommitAllowed?: SessionSourceAssertion;
  expectedSnapshot?: SessionAuthProfileOverrideSnapshot;
}) {
  await persistSessionAuthProfileOverrideState({
    ...params,
    state: {
      authProfileOverride: undefined,
      authProfileOverrideSource: undefined,
      authProfileOverrideCompactionCount: undefined,
    },
  });
}

async function resolveSessionAuthProfileOverride(
  params: Omit<Parameters<typeof resolveSessionAuthSelection>[0], "configuredProfileId"> & {
    acceptedProviderIds?: string[];
    runsOnNativeLogin: (profileId: string) => boolean;
  },
): Promise<SessionAuthProfileOverrideResult> {
  const {
    agentId,
    cfg,
    provider,
    agentDir,
    sessionEntry,
    sessionStore,
    sessionKey,
    storePath,
    isNewSession,
  } = params;
  if (!sessionEntry || !sessionStore || !sessionKey) {
    return { profileId: sessionEntry?.authProfileOverride, store: undefined };
  }

  let current = sessionEntry.authProfileOverride?.trim();
  const source = resolveSessionAuthProfileOverrideSource(sessionEntry);
  if (
    current &&
    (source === "user" || source === "user-link") &&
    (params.nativeAuthProfileIds?.includes(current) || params.runsOnNativeLogin(current))
  ) {
    return { profileId: current, store: undefined };
  }

  const hasConfiguredAuthProfiles =
    Boolean(params.cfg.auth?.profiles && Object.keys(params.cfg.auth.profiles).length > 0) ||
    Boolean(params.cfg.auth?.order && Object.keys(params.cfg.auth.order).length > 0);
  if (
    !sessionEntry.authProfileOverride?.trim() &&
    !params.requesterProfileId &&
    !hasConfiguredAuthProfiles &&
    !(await hasAnyAuthProfileStoreSourceAsync(
      agentDir,
      params.reader ? { agentId, reader: params.reader } : undefined,
    ))
  ) {
    return { profileId: undefined, store: undefined };
  }

  const store = await ensureAuthProfileStoreAsync(agentDir, {
    allowKeychainPrompt: false,
    profileId: sessionEntry.authProfileOverride,
  });
  const providers = uniqueProviders(provider, params.acceptedProviderIds);
  const orderResolutions = providers.map((candidateProvider) =>
    resolveAuthProfileOrderWithMetadata({
      cfg,
      store,
      provider: candidateProvider,
      forModel: sessionEntry.model,
    }),
  );
  const order = [...new Set(orderResolutions.flatMap((resolution) => resolution.profileIds))];
  const overrideTarget = {
    agentId,
    sessionEntry,
    sessionStore,
    sessionKey,
    storePath,
    assertCommitAllowed: params.assertCommitAllowed,
  };

  const compatibility = resolveSessionAuthProfileOverrideCompatibility({
    cfg,
    agentDir,
    entry: sessionEntry,
    store,
    provider,
    providers,
  });
  if (compatibility === "personal-unavailable") {
    throw new Error(
      "This session's personal model account is unavailable. Select another account for this session, or reconnect your account and start a new session.",
    );
  }
  if (compatibility === "unavailable") {
    authProfilesLog.warn(
      "selected session auth profile is unavailable; explicit pin remains strict",
      {
        event: "session_auth_profile_unavailable",
        sessionKey,
        profileId: current,
        recovery:
          "select a configured model@profile or reconnect the intended account with models auth login --profile-id",
        tags: ["auth_profiles", "session_recovery"],
      },
    );
    return { profileId: current, store };
  }
  if (current && compatibility === "incompatible") {
    await clearSessionAuthProfileOverride(overrideTarget);
    current = undefined;
  }

  if ((source === "user" || source === "user-link") && current) {
    return { profileId: current, store };
  }

  if (params.requesterProfileId && isNewSession) {
    const linked = await resolveUserLinkedAuthProfile({
      cfg,
      agentDir,
      provider,
      requesterProfileId: params.requesterProfileId,
      acceptedProviderIds: providers,
      store,
    });
    if (linked) {
      await persistSessionAuthProfileOverrideState({
        ...overrideTarget,
        state: {
          authProfileOverride: linked.profileId,
          authProfileOverrideSource: "user-link",
          authProfileOverrideCompactionCount: undefined,
        },
      });
      return linked;
    }
  }

  if (current && order.length > 0 && !order.includes(current)) {
    await clearSessionAuthProfileOverride(overrideTarget);
    current = undefined;
  }

  if (order.length === 0) {
    return { profileId: undefined, store };
  }

  if (order.every((profileId) => isProfileGloballyInCooldown(store, profileId))) {
    if (current) {
      const latest = await persistSessionAuthProfileOverrideState({
        ...overrideTarget,
        state: {
          authProfileOverride: undefined,
          authProfileOverrideSource: undefined,
          authProfileOverrideCompactionCount: undefined,
        },
        expectedSnapshot: {
          sessionId: sessionEntry.sessionId,
          authProfileOverride: sessionEntry.authProfileOverride,
          authProfileOverrideSource: sessionEntry.authProfileOverrideSource,
          authProfileOverrideCompactionCount: sessionEntry.authProfileOverrideCompactionCount,
        },
      });
      const latestProfileId = latest?.authProfileOverride;
      const latestSource = resolveSessionAuthProfileOverrideSource(latest);
      return {
        profileId:
          latestProfileId &&
          (latestSource === "user" || latestSource === "user-link") &&
          isProfileForProvider({ cfg, providers, profileId: latestProfileId, store })
            ? latestProfileId
            : undefined,
        store,
      };
    }
    return { profileId: undefined, store };
  }

  const isProfileUnavailableForSessionModel = (profileId: string) =>
    isProfileInCooldown(store, profileId, undefined, sessionEntry.model);
  const currentUnavailable = current ? isProfileUnavailableForSessionModel(current) : false;
  const compactionCount = sessionEntry.compactionCount ?? 0;
  const retryableHigherPriorityProfile =
    source === "auto" && !currentUnavailable && current
      ? orderResolutions
          .filter((resolution) => resolution.hasExplicitOrder)
          .flatMap((resolution) => {
            const currentOrderIndex = resolution.profileIds.indexOf(current);
            return currentOrderIndex > 0 ? resolution.profileIds.slice(0, currentOrderIndex) : [];
          })
          .find(
            (profileId) =>
              store.usageStats?.[profileId]?.lastRateLimitAt !== undefined &&
              !isProfileUnavailableForSessionModel(profileId),
          )
      : undefined;
  const shouldRotateCurrent =
    Boolean(current) &&
    !isNewSession &&
    (currentUnavailable || retryableHigherPriorityProfile !== undefined);

  const routeResolution =
    shouldRotateCurrent && !retryableHigherPriorityProfile
      ? resolveProviderModelRoutes({
          provider,
          modelId: params.modelId,
          config: cfg,
          routeIntent: resolveModelRouteIntent({
            config: cfg,
            provider,
            modelId: params.modelId,
            agentId: params.agentId,
            primaryModel: resolveDefaultModelForAgent({
              cfg,
              agentId: params.agentId,
              allowManifestNormalization: false,
              allowPluginNormalization: false,
            }),
            resolveProfileAuthMode: (profileId) => store.profiles[profileId]?.type,
            resolveProfileAuthFlow: (profileId) => {
              const credential = store.profiles[profileId];
              return credential?.type === "oauth" ? credential.authFlow : undefined;
            },
          }),
        })
      : null;
  const currentAuthRequirement =
    current && routeResolution?.kind === "routes" && routeResolution.routes.length > 1
      ? profileAuthRequirement({ cfg, store, profileId: current })
      : undefined;
  const rotationOrder = currentAuthRequirement
    ? order.filter(
        (profileId) => profileAuthRequirement({ cfg, store, profileId }) === currentAuthRequirement,
      )
    : order;
  const pickAvailable = (active?: string) => {
    const startIndex = active ? rotationOrder.indexOf(active) : -1;
    for (let offset = 1; offset <= rotationOrder.length; offset += 1) {
      const candidate = rotationOrder[(startIndex + offset) % rotationOrder.length];
      if (candidate && !isProfileUnavailableForSessionModel(candidate)) {
        return candidate;
      }
    }
    return rotationOrder[startIndex] ?? rotationOrder[0];
  };

  let next = current;
  if (retryableHigherPriorityProfile) {
    next = retryableHigherPriorityProfile;
  } else if (isNewSession || shouldRotateCurrent || !current) {
    next = pickAvailable(currentUnavailable ? undefined : current);
  }

  if (!next) {
    return { profileId: current, store };
  }
  const shouldPersist =
    next !== sessionEntry.authProfileOverride || sessionEntry.authProfileOverrideSource !== "auto";
  if (shouldPersist) {
    await persistSessionAuthProfileOverrideState({
      ...overrideTarget,
      state: {
        authProfileOverride: next,
        authProfileOverrideSource: "auto",
        authProfileOverrideCompactionCount: compactionCount,
      },
    });
  }

  return { profileId: next, store };
}

type SessionAuthSelection = {
  profileId: string;
  source: "auto" | "user";
  routeRequirement: ProviderModelRouteAuthRequirement | undefined;
};

export async function resolveSessionAuthSelection(params: {
  cfg: OpenClawConfig;
  provider: string;
  modelId: string;
  agentId: string;
  configuredProfileId?: string;
  recordedProfileId?: string;
  nativeAuthProfileIds?: readonly string[];
  nativeLoginFromRoute?: boolean;
  agentDir: string;
  reader?: SessionEntryCohortReader;
  sessionEntry?: SessionEntry;
  sessionStore?: Record<string, SessionEntry>;
  sessionKey?: string;
  storePath?: string;
  assertCommitAllowed?: SessionSourceAssertion;
  isNewSession: boolean;
  requesterProfileId?: string;
}): Promise<SessionAuthSelection | undefined> {
  const modelId = splitTrailingAuthProfile(params.modelId).model;
  const cfg = resolveModelProviderAuthConfig({
    config: params.cfg,
    provider: params.provider,
    modelId,
  });
  const runsOnNativeLogin = (profileId: string): boolean => {
    const backend = params.nativeLoginFromRoute
      ? resolveNativeLoginBackendId(profileId)
      : undefined;
    if (!backend) {
      return false;
    }
    const route = resolveRunEntryCandidateRoute({
      config: params.cfg,
      provider: params.provider,
      model: modelId,
      agentId: params.agentId,
      authProfileId: profileId,
      sessionRuntimeOverride:
        resolveSessionRuntimeOverrideForProvider({
          provider: params.provider,
          entry: params.sessionEntry,
          cfg: params.cfg,
        }) ?? (params.cfg.cloudWorkers?.requiredProfile ? "openclaw" : undefined),
      pinnedHarnessId: resolveSessionPinnedHarnessId(params.sessionEntry),
    });
    return route.kind === "cli" && route.backend === backend;
  };
  const { profileId: rotatedProfileId, store } = await resolveSessionAuthProfileOverride({
    ...params,
    cfg,
    modelId,
    runsOnNativeLogin,
  });
  const rotatedSource = rotatedProfileId
    ? params.sessionEntry?.authProfileOverride?.trim() === rotatedProfileId
      ? (resolveSessionAuthProfileOverrideSource(params.sessionEntry) ?? "auto")
      : "auto"
    : undefined;
  const preference = resolveSessionAuthProfilePreference({
    cfg: params.cfg,
    agentId: params.agentId,
    provider: params.provider,
    modelId,
    configuredProfileId: params.configuredProfileId,
    sessionProfileId: rotatedProfileId,
    sessionProfileSource: rotatedSource,
  });
  if (!preference) {
    return undefined;
  }
  const { profileId, source } = preference;
  const isRecordedProfile =
    preference.origin === "model" && profileId === params.recordedProfileId?.trim();
  if (
    params.nativeAuthProfileIds?.includes(profileId) ||
    (source === "user" && !isRecordedProfile && runsOnNativeLogin(profileId))
  ) {
    return { profileId, source, routeRequirement: undefined };
  }
  const authStore =
    !store || (isUserModelAuthProfileId(profileId) && !store.profiles[profileId])
      ? await ensureAuthProfileStoreAsync(params.agentDir, {
          allowKeychainPrompt: false,
          profileId,
        })
      : store;
  if (
    preference.origin === "model" &&
    !isProfileForProvider({
      cfg,
      providers: uniqueProviders(params.provider),
      profileId,
      store: authStore,
    })
  ) {
    if (!authStore.profiles[profileId] && cfg.auth?.profiles?.[profileId]?.mode !== "aws-sdk") {
      throw createSelectedAuthProfileUnavailableError({
        profileId,
        provider: params.provider,
        modelId,
      });
    }
    throw new Error(`Auth profile "${profileId}" is not configured for ${params.provider}.`);
  }
  return {
    profileId,
    source,
    routeRequirement: profileAuthRequirement({ cfg, store: authStore, profileId }),
  };
}
