import { resolveMergedModelProviderConfig } from "../../config/model-provider-config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { listRegisteredAgentHarnesses } from "../harness/registry.js";
import { resolveSharedNativeLoginRoute } from "../harness/support.js";
import { resolveProviderModelRouteAuthRequirement } from "../provider-model-route-auth.js";
import { resolveProviderModelAuthRoutes } from "../provider-model-route-fence.js";
import { resolveAuthProfileOrder, resolveAuthProfileOrderWithMetadata } from "./order.js";
import {
  createQuotaReserveError,
  hasQuotaReserves,
  isQuotaReserveRefreshDue,
  listQuotaReserveProfileIds,
  recordQuotaReserveReading,
} from "./quota-reserve.js";
import { ensureAuthProfileStoreAsync } from "./store-runtime.js";
import type { AuthProfileCredential, AuthProfileStore } from "./types.js";
import { isWhamOAuthProfile, requestWhamUsage } from "./usage-wham-request.js";
import { readWhamQuota } from "./usage-wham.js";

const log = createSubsystemLogger("agent/embedded");
const DEFAULT_USAGE_TIMEOUT_MS = 3_000;
type Refresh = { promise: Promise<void>; controller: AbortController; waiters: number };
const refreshesInFlight = new Map<string, Refresh>();

export function usesSharedNativeLogin(params: {
  cfg?: OpenClawConfig;
  provider: string;
  modelId?: string;
  agentId?: string;
}): boolean {
  const { cfg: config, ...route } = params;
  return (
    Boolean(route.modelId) &&
    listRegisteredAgentHarnesses().some(
      ({ harness }) => resolveSharedNativeLoginRoute({ ...route, config, harness }) !== undefined,
    )
  );
}

type RefreshParams = {
  cfg?: OpenClawConfig;
  store: AuthProfileStore;
  agentDir?: string;
};

async function refreshReading(
  params: RefreshParams,
  profileId: string,
  credential: AuthProfileCredential,
  signal: AbortSignal,
): Promise<void> {
  let current: AuthProfileCredential | undefined = credential;
  let reading: ReturnType<typeof readWhamQuota>;
  try {
    if (credential.type === "oauth" && !(credential.expires > Date.now())) {
      const { resolveApiKeyForProfile } = await import("./oauth.js");
      const resolved = await resolveApiKeyForProfile({
        store: params.store,
        profileId,
        agentDir: params.agentDir,
        cfg: params.cfg,
        allowProfileFallback: false,
      });
      current = resolved?.credential;
    }
    if (isWhamOAuthProfile(current)) {
      const seconds = resolveMergedModelProviderConfig(
        params.cfg,
        current.provider,
      )?.timeoutSeconds;
      const response = await requestWhamUsage(current, {
        timeoutMs: seconds ? seconds * 1000 : DEFAULT_USAGE_TIMEOUT_MS,
        signal,
      });
      reading =
        response.kind === "usage" && response.identityConfirmed
          ? readWhamQuota(response.usage, Date.now())
          : undefined;
    }
  } catch (error) {
    log.debug("Quota reserve usage check failed", { error: formatErrorMessage(error) });
  }
  if (signal.aborted) {
    return;
  }
  recordQuotaReserveReading({
    profileId,
    credential: current ?? credential,
    reading,
    now: Date.now(),
  });
}

export type QuotaProbeRoute = {
  modelId?: string;
  modelApi?: string;
  modelBaseUrl?: string;
  agentId?: string;
  signal?: AbortSignal;
  allowsCredential?: (credential: AuthProfileCredential) => boolean;
  excludedProfileIds?: ReadonlySet<string>;
};

type RouteParams = RefreshParams & {
  providers: readonly string[];
  route?: QuotaProbeRoute;
};

function createCredentialAdmission(cfg: OpenClawConfig | undefined, route: QuotaProbeRoute = {}) {
  return (provider: string, credential: AuthProfileCredential): boolean => {
    const configured = resolveMergedModelProviderConfig(cfg, provider)?.auth;
    if (configured === "api-key" || configured === "aws-sdk" || configured === "native-command") {
      return false;
    }
    if (route.allowsCredential) {
      return route.allowsCredential(credential);
    }
    if (!route.modelId) {
      return true;
    }
    const resolution = resolveProviderModelAuthRoutes({
      provider,
      modelId: route.modelId,
      api: route.modelApi,
      baseUrl: route.modelBaseUrl,
      config: cfg,
      env: process.env,
    });
    if (resolution?.kind !== "routes") {
      return resolution?.kind !== "incompatible";
    }
    const requirement = resolveProviderModelRouteAuthRequirement(credential.type);
    return resolution.routes.some(
      (candidate) => !candidate.authRequirement || candidate.authRequirement === requirement,
    );
  };
}

function listAdmittedProfileIds(params: RouteParams) {
  const { cfg, store, providers, route } = params;
  const admits = createCredentialAdmission(cfg, route);
  return providers.flatMap((provider) => {
    const lookup = { cfg, store, provider, includePendingOAuthRefresh: true };
    const candidates = resolveAuthProfileOrder({ ...lookup, forModel: route?.modelId });
    return candidates.filter((profileId) => {
      const credential = store.profiles[profileId];
      return (
        credential && !route?.excludedProfileIds?.has(profileId) && admits(provider, credential)
      );
    });
  });
}

async function waitForRefresh(refresh: Refresh, signal?: AbortSignal): Promise<void> {
  refresh.waiters += 1;
  if (!signal) {
    return refresh.promise;
  }
  const cancelled = Promise.withResolvers<never>();
  const cancel = () => {
    refresh.waiters -= 1;
    if (refresh.waiters === 0) {
      refresh.controller.abort(signal.reason);
    }
    cancelled.reject(signal.reason);
  };
  if (signal.aborted) {
    cancel();
  } else {
    signal.addEventListener("abort", cancel, { once: true });
  }
  try {
    await Promise.race([refresh.promise, cancelled.promise]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

export async function refreshAuthProfileQuotaReserves(params: RouteParams): Promise<void> {
  const { route } = params;
  route?.signal?.throwIfAborted();
  if (!hasQuotaReserves(params.cfg)) {
    return;
  }
  if (
    !route?.allowsCredential &&
    params.providers.some((provider) =>
      usesSharedNativeLogin({
        cfg: params.cfg,
        provider,
        modelId: route?.modelId,
        agentId: route?.agentId,
      }),
    )
  ) {
    return;
  }
  const admitted = new Set(listAdmittedProfileIds(params));
  await Promise.all(
    listQuotaReserveProfileIds(params.cfg, params.store).map(async (profileId) => {
      const credential = params.store.profiles[profileId];
      if (
        !admitted.has(profileId) ||
        !credential ||
        !isQuotaReserveRefreshDue(profileId, credential, Date.now())
      ) {
        return;
      }
      const key = JSON.stringify([params.agentDir ?? null, profileId]);
      let refresh = refreshesInFlight.get(key);
      if (!refresh || refresh.controller.signal.aborted) {
        const controller = new AbortController();
        const started: Refresh = {
          controller,
          waiters: 0,
          promise: refreshReading(params, profileId, credential, controller.signal).finally(() => {
            if (refreshesInFlight.get(key) === started) {
              refreshesInFlight.delete(key);
            }
          }),
        };
        refresh = started;
        refreshesInFlight.set(key, refresh);
      }
      await waitForRefresh(refresh, route?.signal);
    }),
  );
}

export async function resolveAutomaticAuthProfileId(params: {
  cfg?: OpenClawConfig;
  store?: AuthProfileStore;
  agentDir?: string;
  provider: string;
  preferredProfile?: string;
  modelId?: string;
  signal?: AbortSignal;
}): Promise<string | undefined> {
  const store =
    params.store ??
    (await ensureAuthProfileStoreAsync(params.agentDir, {
      allowKeychainPrompt: false,
      config: params.cfg,
      profileId: params.preferredProfile,
      externalCliProviderIds: [params.provider],
    }));
  await refreshAuthProfileQuotaReserves({
    cfg: params.cfg,
    store,
    agentDir: params.agentDir,
    providers: [params.provider],
    route: { modelId: params.modelId, signal: params.signal },
  });
  const order = resolveAuthProfileOrderWithMetadata({
    ...params,
    forModel: params.modelId,
    store,
    enforceQuotaReserve: !usesSharedNativeLogin(params),
  });
  const profileId = order.profileIds[0]?.trim();
  if (!profileId && order.quotaReserveProfileIds) {
    throw createQuotaReserveError({
      ...params,
      store,
      profileIds: order.quotaReserveProfileIds,
    });
  }
  return profileId;
}
