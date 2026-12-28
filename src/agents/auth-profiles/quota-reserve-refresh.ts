import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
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

type RouteParams = RefreshParams & {
  providers: readonly string[];
  attachedProfileId?: string;
};

function listAdmittedProfileIds({ cfg, store, providers, attachedProfileId }: RouteParams) {
  return providers.flatMap((provider) => {
    const lookup = { cfg, store, provider, includePendingOAuthRefresh: true };
    if (!attachedProfileId) {
      return resolveAuthProfileOrder(lookup);
    }
    return resolveAuthProfileEligibility({ ...lookup, profileId: attachedProfileId }).eligible
      ? [attachedProfileId]
      : [];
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
