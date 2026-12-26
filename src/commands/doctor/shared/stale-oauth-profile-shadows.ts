import fs from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { resolveAgentDir, listAgentEntries } from "../../../agents/agent-scope.js";
import {
  hasRefreshableOAuthGrant,
  hasUsableOAuthCredential,
} from "../../../agents/auth-profiles/credential-state.js";
import {
  isLegacyOAuthRef,
  LEGACY_OAUTH_REF_PROVIDER,
} from "../../../agents/auth-profiles/legacy-oauth-ref.js";
import { hasOidcRegistration } from "../../../agents/auth-profiles/oauth-identity.js";
import {
  isFailedOAuthRefreshFence,
  isOAuthRefreshFence,
  isPendingOAuthRefreshFence,
} from "../../../agents/auth-profiles/oauth-refresh-marker.js";
import {
  areOAuthCredentialsEquivalent,
  hasMatchingOAuthIdentity,
  isSafeToAdoptMainStoreOAuthIdentity,
} from "../../../agents/auth-profiles/oauth-shared.js";
import { resolveAuthProfileOrder } from "../../../agents/auth-profiles/order.js";
import { resolveSharedAuthStorePath } from "../../../agents/auth-profiles/path-resolve.js";
import {
  loadPersistedAuthProfileStore,
  loadPersistedSharedAuthProfileStore,
  mergeAuthProfileStores,
} from "../../../agents/auth-profiles/persisted.js";
import { resolveAuthProfileDatabasePath } from "../../../agents/auth-profiles/sqlite.js";
import { updateAuthProfileStoreWithLock } from "../../../agents/auth-profiles/store-runtime.js";
import type {
  AuthProfileCredential,
  AuthProfileStore,
  OAuthCredential,
  ProfileUsageStats,
} from "../../../agents/auth-profiles/types.js";
import { resolveProfileUnusableUntil } from "../../../agents/auth-profiles/usage-state.js";
import { resolveStateDir } from "../../../config/paths.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { hasErrnoCode } from "../../../infra/errno.js";
import {
  loadBundledPluginPublicSurfaceModuleSyncCore,
  MissingPublicSurfaceError,
} from "../../../plugin-sdk/facade-loader.js";
import type { ProviderPlugin } from "../../../plugins/types.js";
import { shortenHomePath } from "../../../utils.js";
import { resolveLegacyAuthProfilesPath } from "../../doctor-auth-legacy-paths.js";

type StaleOAuthProfileShadow = {
  agentDir: string;
  authPath: string;
  profileId: string;
};

async function loadLegacyAuthProfileStore(
  agentDir: string,
): Promise<Record<string, unknown> | null> {
  const authPath = resolveLegacyAuthProfilesPath(agentDir);
  try {
    const raw = JSON.parse(await fs.readFile(authPath, "utf8")) as unknown;
    if (!isRecord(raw)) {
      throw new Error("Expected an auth profile store object");
    }
    return raw;
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      return null;
    }
    throw new Error(
      `Cannot read legacy auth profile store ${shortenHomePath(authPath)}; skipped OAuth shadow cleanup. Inspect or restore the file and rerun doctor.`,
      { cause: error },
    );
  }
}

function hasLegacyOAuthSidecarRef(raw: Record<string, unknown> | null, profileId: string): boolean {
  const profile = raw && isRecord(raw.profiles) ? raw.profiles[profileId] : undefined;
  // Sidecar-backed profiles need legacy migration, never shadow cleanup.
  return (
    isRecord(profile) &&
    profile.type === "oauth" &&
    profile.provider === LEGACY_OAUTH_REF_PROVIDER &&
    isLegacyOAuthRef(profile.oauthRef)
  );
}

async function collectCandidateAgentDirs(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
): Promise<{ dirs: string[]; warnings: string[] }> {
  const dirs = new Set<string>();
  const warnings: string[] = [];
  for (const entry of listAgentEntries(cfg)) {
    const id = entry.id?.trim();
    if (id) {
      dirs.add(path.resolve(resolveAgentDir(cfg, id, env)));
    }
  }
  const agentsRoot = path.join(resolveStateDir(env), "agents");
  try {
    const entries = await fs.readdir(agentsRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        dirs.add(path.resolve(agentsRoot, entry.name, "agent"));
      }
    }
  } catch (error) {
    if (!hasErrnoCode(error, "ENOENT")) {
      warnings.push(
        `Cannot list agent directories under ${shortenHomePath(agentsRoot)}; additional directory discovery was skipped. Inspect permissions and rerun doctor.`,
      );
    }
  }
  return { dirs: [...dirs].toSorted((left, right) => left.localeCompare(right)), warnings };
}

function parseOAuthScopes(scope: string | undefined): Set<string> {
  const normalized = normalizeOptionalString(scope);
  return new Set(normalized ? normalized.split(/\s+/u) : []);
}

function coversOAuthScopes(localScope: string | undefined, mainScope: string | undefined): boolean {
  const localScopes = parseOAuthScopes(localScope);
  if (localScopes.size === 0) {
    return true;
  }
  const mainScopes = parseOAuthScopes(mainScope);
  for (const scope of localScopes) {
    if (!mainScopes.has(scope)) {
      return false;
    }
  }
  return true;
}

type OpenAIProviderContractSurface = {
  createOpenAIProvider: () => ProviderPlugin;
};

let cachedOpenAIMatchers:
  | {
      matchesSharedAccount?: NonNullable<ProviderPlugin["auth"][number]["matchesSharedAccount"]>;
      matchesTokenSharingAccount?: NonNullable<
        ProviderPlugin["auth"][number]["matchesPersonalAccount"]
      >;
    }
  | null
  | undefined;

function loadOpenAISharedMatchers() {
  if (cachedOpenAIMatchers !== undefined) {
    return cachedOpenAIMatchers;
  }
  try {
    const surface = loadBundledPluginPublicSurfaceModuleSyncCore<OpenAIProviderContractSurface>({
      dirName: "openai",
      artifactBasename: "provider-contract-api.js",
      env: {},
    });
    const provider = surface.createOpenAIProvider();
    const sharedMethod = provider.auth.find((method) => method.matchesSharedAccount);
    const siwcMethod = provider.auth.find(
      (method) => method.id === "siwc" && method.matchesPersonalAccount,
    );
    cachedOpenAIMatchers = {
      matchesSharedAccount: sharedMethod?.matchesSharedAccount,
      matchesTokenSharingAccount: siwcMethod?.matchesPersonalAccount,
    };
  } catch (error) {
    if (error instanceof MissingPublicSurfaceError) {
      cachedOpenAIMatchers = null;
      return null;
    }
    throw error;
  }
  return cachedOpenAIMatchers;
}

function matchesOpenAISharedAccountIdentity(
  local: OAuthCredential,
  main: OAuthCredential,
): boolean {
  if (local.provider !== "openai" && local.provider !== "openai-codex") {
    return true;
  }
  const matchers = loadOpenAISharedMatchers();
  if (!matchers) {
    return false;
  }
  const normalizedLocal = local.provider === "openai" ? local : { ...local, provider: "openai" };
  const normalizedMain = main.provider === "openai" ? main : { ...main, provider: "openai" };
  if (hasOidcRegistration(local) || hasOidcRegistration(main)) {
    if (local.idToken && main.idToken && matchers.matchesTokenSharingAccount) {
      return matchers.matchesTokenSharingAccount(normalizedMain, normalizedLocal);
    }
    return true;
  }
  return Boolean(matchers.matchesSharedAccount?.(normalizedMain, normalizedLocal));
}

function isProfileUsageUnusable(stats: ProfileUsageStats | undefined, now: number): boolean {
  if (!stats) {
    return false;
  }
  const unusableUntil = resolveProfileUnusableUntil(stats);
  return unusableUntil !== null && unusableUntil > now;
}

function canSharedOAuthGrantReplaceLocal(local: OAuthCredential, main: OAuthCredential): boolean {
  const localEmail = normalizeOptionalLowercaseString(local.email);
  const mainEmail = normalizeOptionalLowercaseString(main.email);
  if (localEmail !== undefined && mainEmail !== undefined && localEmail !== mainEmail) {
    return false;
  }
  if (normalizeOptionalString(local.authFlow) !== normalizeOptionalString(main.authFlow)) {
    return false;
  }
  if (
    !coversOAuthScopes(local.grantedScope, main.grantedScope) ||
    !coversOAuthScopes(local.authorizationScope, main.authorizationScope)
  ) {
    return false;
  }
  const localProjectId = normalizeOptionalString(local.projectId);
  if (localProjectId !== undefined && localProjectId !== normalizeOptionalString(main.projectId)) {
    return false;
  }
  const localTokenEndpoint = normalizeOptionalString(local.tokenEndpoint);
  if (
    localTokenEndpoint !== undefined &&
    localTokenEndpoint !== normalizeOptionalString(main.tokenEndpoint)
  ) {
    return false;
  }
  const localDeviceAuthEndpoint = normalizeOptionalString(local.deviceAuthorizationEndpoint);
  if (
    localDeviceAuthEndpoint !== undefined &&
    localDeviceAuthEndpoint !== normalizeOptionalString(main.deviceAuthorizationEndpoint)
  ) {
    return false;
  }
  return true;
}

function hasUsableLocalRefreshGrant(credential: OAuthCredential, now: number): boolean {
  return !isFailedOAuthRefreshFence(credential) && hasRefreshableOAuthGrant(credential, now);
}

function coversRefreshGrantLifetime(
  local: OAuthCredential,
  main: OAuthCredential,
  now: number,
): boolean {
  if (!hasUsableLocalRefreshGrant(local, now)) {
    return true;
  }
  if (isOAuthRefreshFence(main) || !hasRefreshableOAuthGrant(main, now)) {
    return false;
  }
  if (main.refreshExpiresAt === undefined) {
    return true;
  }
  if (local.refreshExpiresAt === undefined) {
    return false;
  }
  return main.refreshExpiresAt >= local.refreshExpiresAt;
}

function retireProfileFromStore(store: AuthProfileStore, profileId: string): void {
  delete store.profiles[profileId];
  if (store.usageStats && profileId in store.usageStats) {
    delete store.usageStats[profileId];
    if (Object.keys(store.usageStats).length === 0) {
      store.usageStats = undefined;
    }
  }
  if (store.lastGood) {
    for (const [provider, lastGoodProfileId] of Object.entries(store.lastGood)) {
      if (lastGoodProfileId === profileId) {
        delete store.lastGood[provider];
      }
    }
    if (Object.keys(store.lastGood).length === 0) {
      store.lastGood = undefined;
    }
  }
}

function cloneAuthProfileStoreForRetirement(localStore: AuthProfileStore): AuthProfileStore {
  return {
    ...localStore,
    profiles: { ...localStore.profiles },
    usageStats: localStore.usageStats ? { ...localStore.usageStats } : undefined,
    lastGood: localStore.lastGood ? { ...localStore.lastGood } : undefined,
  };
}

const OTHER_MODEL_ORDER_SENTINEL = "__openclaw_other_model_order_check__";

function collectScopedUsageModels(stores: readonly AuthProfileStore[]): string[] {
  const models = new Set<string>();
  for (const store of stores) {
    if (!store.usageStats) {
      continue;
    }
    for (const stats of Object.values(store.usageStats)) {
      const blockedModel = normalizeOptionalString(stats.blockedModel);
      if (blockedModel) {
        models.add(blockedModel);
      }
      const cooldownModel = normalizeOptionalString(stats.cooldownModel);
      if (cooldownModel) {
        models.add(cooldownModel);
      }
      const resetModel = normalizeOptionalString(stats.rateLimitReset?.model);
      if (resetModel) {
        models.add(resetModel);
      }
      const otherModelCooldowns = (
        stats as ProfileUsageStats & {
          otherModelCooldowns?: ReadonlyArray<{ model?: unknown }>;
        }
      ).otherModelCooldowns;
      if (Array.isArray(otherModelCooldowns)) {
        for (const entry of otherModelCooldowns) {
          const secondaryModel = normalizeOptionalString(entry?.model);
          if (secondaryModel) {
            models.add(secondaryModel);
          }
        }
      }
    }
  }
  if (models.size > 0) {
    models.add(OTHER_MODEL_ORDER_SENTINEL);
  }
  return [...models];
}

function wouldChangeEffectiveAccountOrder(params: {
  cfg: OpenClawConfig;
  localStore: AuthProfileStore;
  mainStore: AuthProfileStore;
  profileId: string;
  main: StoredOAuthCredential;
}): boolean {
  const { cfg, localStore, mainStore, profileId, main } = params;
  const afterLocal = cloneAuthProfileStoreForRetirement(localStore);
  retireProfileFromStore(afterLocal, profileId);
  const beforeMerged = mergeAuthProfileStores(mainStore, localStore);
  const afterMerged = mergeAuthProfileStores(mainStore, afterLocal);
  const modelsToCheck: Array<string | undefined> = [
    undefined,
    ...collectScopedUsageModels([localStore, mainStore]),
  ];
  for (const forModel of modelsToCheck) {
    const beforeOrder = resolveAuthProfileOrder({
      cfg,
      store: beforeMerged,
      provider: main.provider,
      forModel,
      readinessMode: "read-only",
    });
    const afterOrder = resolveAuthProfileOrder({
      cfg,
      store: afterMerged,
      provider: main.provider,
      forModel,
      readinessMode: "read-only",
    });
    if (beforeOrder.length === 0) {
      continue;
    }
    if (JSON.stringify(beforeOrder) !== JSON.stringify(afterOrder)) {
      return true;
    }
  }
  return false;
}

type StoredOAuthCredential = Extract<AuthProfileCredential, { type: "oauth" }>;

function shouldRemoveLocalOAuthShadow(params: {
  cfg: OpenClawConfig;
  local: StoredOAuthCredential;
  main: StoredOAuthCredential | undefined;
  localStore: AuthProfileStore;
  mainStore: AuthProfileStore;
  profileId: string;
  now: number;
}): boolean {
  const { cfg, local, main, localStore, mainStore, profileId, now } = params;
  const mainUsageStats = mainStore.usageStats?.[profileId];
  if (
    !main ||
    isLegacyOAuthRef(local.oauthRef) ||
    isPendingOAuthRefreshFence(local) ||
    local.provider !== main.provider ||
    local.setup !== undefined ||
    main.setup !== undefined ||
    (local.dpop !== undefined && main.dpop === undefined) ||
    !canSharedOAuthGrantReplaceLocal(local, main) ||
    !coversRefreshGrantLifetime(local, main, now) ||
    wouldChangeEffectiveAccountOrder({
      cfg,
      localStore,
      mainStore,
      profileId,
      main,
    })
  ) {
    return false;
  }
  if (mainUsageStats?.disabledUntil !== undefined && mainUsageStats.disabledUntil > now) {
    return false;
  }
  if (
    (hasUsableOAuthCredential(local, { now, refreshMarginMs: 0 }) ||
      hasUsableLocalRefreshGrant(local, now)) &&
    isProfileUsageUnusable(mainUsageStats, now)
  ) {
    return false;
  }
  if (areOAuthCredentialsEquivalent(local, main)) {
    return isSafeToAdoptMainStoreOAuthIdentity(local, main);
  }
  if (
    !matchesOpenAISharedAccountIdentity(local, main) ||
    !hasMatchingOAuthIdentity(local, main) ||
    !hasUsableOAuthCredential(main, { now })
  ) {
    return false;
  }
  if (!hasUsableOAuthCredential(local, { now })) {
    return true;
  }
  const localExpires = Number.isFinite(local.expires) ? local.expires : 0;
  const mainExpires = Number.isFinite(main.expires) ? main.expires : 0;
  return mainExpires >= localExpires;
}

export async function scanStaleOAuthProfileShadows(params: {
  cfg: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  now?: number;
}): Promise<{ hits: StaleOAuthProfileShadow[]; warnings: string[] }> {
  const env = params.env ?? process.env;
  const now = params.now ?? Date.now();
  const mainStore = loadPersistedSharedAuthProfileStore(env);
  if (!mainStore) {
    return { hits: [], warnings: [] };
  }
  const sharedAuthPath = path.resolve(resolveSharedAuthStorePath(env));
  const hits: StaleOAuthProfileShadow[] = [];
  const warnings: string[] = [];
  const { dirs: candidateDirs, warnings: dirWarnings } = await collectCandidateAgentDirs(
    params.cfg,
    env,
  );
  warnings.push(...dirWarnings);
  for (const agentDir of candidateDirs) {
    const authPath = resolveAuthProfileDatabasePath(agentDir);
    if (authPath === sharedAuthPath) {
      continue;
    }
    const rawLocalStore = await loadLegacyAuthProfileStore(agentDir).catch((error: unknown) => {
      warnings.push(String(error));
    });
    if (rawLocalStore === undefined) {
      continue;
    }
    const localStore = loadPersistedAuthProfileStore(agentDir);
    if (!localStore) {
      continue;
    }
    for (const [profileId, local] of Object.entries(localStore.profiles)) {
      if (local.type !== "oauth" || hasLegacyOAuthSidecarRef(rawLocalStore, profileId)) {
        continue;
      }
      const main = mainStore.profiles[profileId];
      if (
        shouldRemoveLocalOAuthShadow({
          cfg: params.cfg,
          local,
          main: main?.type === "oauth" ? main : undefined,
          localStore,
          mainStore,
          profileId,
          now,
        })
      ) {
        hits.push({ agentDir, authPath, profileId });
      }
    }
  }
  return { hits, warnings };
}

function removeStaleProfilesFromStore(params: {
  cfg: OpenClawConfig;
  store: AuthProfileStore;
  mainStore: AuthProfileStore;
  profileIds: Set<string>;
  now: number;
}): string[] {
  const removedProfileIds: string[] = [];
  const { profiles } = params.store;
  for (const profileId of params.profileIds) {
    const local = profiles[profileId];
    const main = params.mainStore.profiles[profileId];
    if (
      local?.type !== "oauth" ||
      !shouldRemoveLocalOAuthShadow({
        cfg: params.cfg,
        local,
        main: main?.type === "oauth" ? main : undefined,
        localStore: params.store,
        mainStore: params.mainStore,
        profileId,
        now: params.now,
      })
    ) {
      continue;
    }
    retireProfileFromStore(params.store, profileId);
    removedProfileIds.push(profileId);
  }
  return removedProfileIds;
}

/** Format warnings for stale per-agent OAuth profile shadows. */
export function collectStaleOAuthProfileShadowWarnings(params: {
  hits: StaleOAuthProfileShadow[];
  doctorFixCommand: string;
}): string[] {
  return params.hits.map(
    (hit) =>
      `- ${shortenHomePath(hit.authPath)} has stale OAuth auth profile ${hit.profileId}; it shadows the shared credential. Run "${params.doctorFixCommand}" to remove the local copy and use shared auth.`,
  );
}

/** Remove stale per-agent OAuth profile shadows after rechecking each locked store. */
export async function repairStaleOAuthProfileShadows(params: {
  cfg: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
}): Promise<{ changes: string[]; warnings: string[] }> {
  const env = params.env ?? process.env;
  const now = Date.now();
  const { hits, warnings } = await scanStaleOAuthProfileShadows({ ...params, env, now });
  const changes: string[] = [];
  const byAgentDir = new Map<string, Set<string>>();
  for (const hit of hits) {
    const profileIds = byAgentDir.get(hit.agentDir) ?? new Set<string>();
    profileIds.add(hit.profileId);
    byAgentDir.set(hit.agentDir, profileIds);
  }
  for (const [agentDir, profileIds] of byAgentDir) {
    const mainStore = loadPersistedSharedAuthProfileStore(env);
    if (!mainStore) {
      continue;
    }
    try {
      const rawStore = await loadLegacyAuthProfileStore(agentDir);
      const removableIds = new Set(
        [...profileIds].filter((profileId) => !hasLegacyOAuthSidecarRef(rawStore, profileId)),
      );
      if (removableIds.size === 0 || !loadPersistedAuthProfileStore(agentDir)) {
        continue;
      }
      let removedProfileIds: string[] = [];
      await updateAuthProfileStoreWithLock({
        agentDir,
        updater: (store) => {
          removedProfileIds = removeStaleProfilesFromStore({
            cfg: params.cfg,
            store,
            mainStore,
            profileIds: removableIds,
            now,
          });
          return removedProfileIds.length > 0;
        },
      });
      if (removedProfileIds.length > 0) {
        changes.push(
          `Removed stale OAuth auth profile shadow ${removedProfileIds.length === 1 ? removedProfileIds[0] : `${removedProfileIds.length} profiles`} from ${shortenHomePath(resolveAuthProfileDatabasePath(agentDir))}; this agent now uses shared auth.`,
        );
      }
    } catch (error) {
      warnings.push(
        `Failed to remove stale OAuth auth profile shadow from ${shortenHomePath(
          resolveAuthProfileDatabasePath(agentDir),
        )}: ${String(error)}`,
      );
    }
  }
  return { changes, warnings };
}
