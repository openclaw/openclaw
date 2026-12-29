import { resolveMergedModelProviderConfig } from "../../config/model-provider-config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveProviderModelRouteAuthRequirement } from "../provider-model-route-auth.js";
import { resolveProviderModelAuthRoutes } from "../provider-model-route-fence.js";
import {
  resolveAuthProfileEligibility,
  resolveAuthProfileOrder,
  resolveAuthProfileOrderWithMetadata,
} from "./order.js";
import {
  createQuotaReserveError,
  hasQuotaReserves,
  isQuotaReserveRefreshDue,
  listQuotaReserveProfileIds,
  readQuotaReserveState,
  recordQuotaReserveReading,
} from "./quota-reserve.js";
import { ensureAuthProfileStoreAsync } from "./store-runtime.js";
import type { AuthProfileCredential, AuthProfileStore } from "./types.js";
import { isWhamOAuthProfile, requestWhamUsage } from "./usage-wham-request.js";
import { readWhamQuota } from "./usage-wham.js";

const log = createSubsystemLogger("agent/embedded");
const refreshesInFlight = new Map<string, Promise<void>>();

type RefreshParams = {
  cfg?: OpenClawConfig;
  store: AuthProfileStore;
  agentDir?: string;
};

async function refreshReading(
  params: RefreshParams,
  profileId: string,
  credential: AuthProfileCredential,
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
      const response = await requestWhamUsage(current);
      reading =
        response.kind === "usage" && response.identityConfirmed
          ? readWhamQuota(response.usage, Date.now())
          : undefined;
    }
  } catch (error) {
    log.debug("Quota reserve usage check failed", { error: formatErrorMessage(error) });
  }
  recordQuotaReserveReading({
    profileId,
    credential: current ?? credential,
    reading,
    now: Date.now(),
  });
}

/** What the model request will accept, so no other credential is sent to the usage endpoint. */
export type QuotaProbeRoute = {
  modelId?: string;
  modelApi?: string;
  modelBaseUrl?: string;
  /** Set once the route is selected. Otherwise every route the model can take is admitted. */
  allowsCredential?: (credential: AuthProfileCredential) => boolean;
  excludedProfileIds?: ReadonlySet<string>;
};

type RouteParams = RefreshParams & {
  providers: readonly string[];
  attachedProfileId?: string;
  route?: QuotaProbeRoute;
};

function createCredentialAdmission(cfg: OpenClawConfig | undefined, route: QuotaProbeRoute = {}) {
  return (provider: string, credential: AuthProfileCredential): boolean => {
    // Usage is only ever read with a subscription credential.
    const configured = resolveMergedModelProviderConfig(cfg, provider)?.auth;
    if (configured === "api-key" || configured === "aws-sdk") {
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
  const { cfg, store, providers, attachedProfileId, route } = params;
  const admits = createCredentialAdmission(cfg, route);
  return providers.flatMap((provider) => {
    const lookup = { cfg, store, provider, includePendingOAuthRefresh: true };
    const candidates = !attachedProfileId
      ? resolveAuthProfileOrder({ ...lookup, forModel: route?.modelId })
      : resolveAuthProfileEligibility({ ...lookup, profileId: attachedProfileId }).eligible
        ? [attachedProfileId]
        : [];
    return candidates.filter((profileId) => {
      const credential = store.profiles[profileId];
      return (
        credential && !route?.excludedProfileIds?.has(profileId) && admits(provider, credential)
      );
    });
  });
}

export async function refreshAuthProfileQuotaReserves(params: RouteParams): Promise<void> {
  if (!hasQuotaReserves(params.cfg)) {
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
      if (!refresh) {
        refresh = refreshReading(params, profileId, credential).finally(() => {
          refreshesInFlight.delete(key);
        });
        refreshesInFlight.set(key, refresh);
      }
      await refresh;
    }),
  );
}

export async function resolveAutomaticAuthProfileId(params: {
  cfg?: OpenClawConfig;
  store?: AuthProfileStore;
  agentDir?: string;
  provider: string;
  preferredProfile?: string;
  keepPreferredProfile?: boolean;
  /** Model the profile will serve, so only credentials its route accepts are checked. */
  modelId?: string;
}): Promise<string | undefined> {
  const store =
    params.store ??
    (await ensureAuthProfileStoreAsync(params.agentDir, {
      allowKeychainPrompt: false,
      config: params.cfg,
      profileId: params.preferredProfile,
      externalCliProviderIds: [params.provider],
    }));
  const attached = params.keepPreferredProfile ? params.preferredProfile : undefined;
  await refreshAuthProfileQuotaReserves({
    cfg: params.cfg,
    store,
    agentDir: params.agentDir,
    providers: [params.provider],
    attachedProfileId: attached,
    route: { modelId: params.modelId },
  });
  if (attached) {
    const state = readQuotaReserveState({ cfg: params.cfg, store, profileId: attached });
    if (state && state.status !== "available") {
      throw createQuotaReserveError({ ...params, store, profileIds: [attached] });
    }
    return attached;
  }
  const order = resolveAuthProfileOrderWithMetadata({
    ...params,
    store,
    enforceQuotaReserve: true,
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
