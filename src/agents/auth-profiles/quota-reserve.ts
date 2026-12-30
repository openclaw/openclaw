import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { pruneMapToMaxSize } from "../../infra/map-size.js";
import {
  resolveCodexChatgptUserId,
  resolveOpenAICodexAuthIdentity,
} from "../../plugin-sdk/provider-openai-chatgpt-auth.js";
import { resolveGlobalMap } from "../../shared/global-singleton.js";
import { FailoverError } from "../failover/error.js";
import { resolveProviderModelAuthPolicy } from "../model-auth-policy.js";
import type { AuthProfileCredential, AuthProfileStore } from "./types.js";
import type { QuotaReading } from "./usage-wham.js";

const QUOTA_RESERVE_REFRESH_MS = 2 * 60_000;
const QUOTA_RESERVE_MAX_AGE_MS = 10 * 60_000;
const QUOTA_RESERVE_RETRY_MS = 30_000;
export const QUOTA_RESERVE_ERROR_CODE = "auth_profile_quota_reserve";
const MAX_READINGS = 256;

type ReadingEntry = {
  reading?: QuotaReading & { observedAt: number };
  nextRefreshAt: number;
};

export type QuotaReserveState = {
  profileId: string;
  reservePercent: number;
  status: "available" | "held" | "unknown";
  checked: boolean;
};

const readings = resolveGlobalMap<string, ReadingEntry>(
  Symbol.for("openclaw.authProfileQuotaReserveReadings"),
  "close-and-restart",
);

export function hasQuotaReserves(cfg: OpenClawConfig | undefined): boolean {
  return Object.values(cfg?.auth?.profiles ?? {}).some((profile) => profile.quotaReservePercent);
}

function readingKey(profileId: string, credential: AuthProfileCredential): string {
  const access =
    credential.type === "oauth"
      ? credential.access
      : credential.type === "token"
        ? credential.token
        : undefined;
  const accountId = credential.type === "oauth" ? credential.accountId : undefined;
  const identity = access ? resolveOpenAICodexAuthIdentity({ access, accountId }) : undefined;
  const userId = access ? resolveCodexChatgptUserId(access) : undefined;
  return JSON.stringify([
    profileId,
    identity?.accountId ?? accountId ?? null,
    userId ?? (access ? sha256Hex(access) : null),
  ]);
}

function reservePercentFor(
  cfg: OpenClawConfig | undefined,
  credential: AuthProfileCredential | undefined,
  profileId: string,
): number | undefined {
  const reserve = cfg?.auth?.profiles?.[profileId]?.quotaReservePercent;
  return reserve &&
    credential &&
    credential.type !== "api_key" &&
    normalizeProviderId(credential.provider) === "openai" &&
    // Token-sharing sign-ins report no subscription usage, so a reserve would hold them forever.
    (credential.type !== "oauth" ||
      resolveProviderModelAuthPolicy({
        provider: credential.provider,
        mode: credential.type,
        authFlow: credential.authFlow,
      }).authRequirement === "subscription")
    ? reserve
    : undefined;
}

export function listQuotaReserveProfileIds(
  cfg: OpenClawConfig | undefined,
  store: AuthProfileStore,
): string[] {
  return Object.keys(cfg?.auth?.profiles ?? {}).filter(
    (profileId) => reservePercentFor(cfg, store.profiles[profileId], profileId) !== undefined,
  );
}

export function readQuotaReserveState(params: {
  cfg?: OpenClawConfig;
  store: AuthProfileStore;
  profileId: string;
  now?: number;
}): QuotaReserveState | undefined {
  const credential = params.store.profiles[params.profileId];
  const reservePercent = reservePercentFor(params.cfg, credential, params.profileId);
  if (!credential || reservePercent === undefined) {
    return undefined;
  }
  const base = { profileId: params.profileId, reservePercent };
  const entry = readings.get(readingKey(params.profileId, credential));
  const reading = entry?.reading;
  if (!reading || (params.now ?? Date.now()) - reading.observedAt > QUOTA_RESERVE_MAX_AGE_MS) {
    return { ...base, status: "unknown", checked: entry !== undefined };
  }
  return {
    ...base,
    status: reading.remainingPercent <= reservePercent ? "held" : "available",
    checked: true,
  };
}

export function isQuotaReserveRefreshDue(
  profileId: string,
  credential: AuthProfileCredential,
  now: number,
): boolean {
  return now >= (readings.get(readingKey(profileId, credential))?.nextRefreshAt ?? 0);
}

export function recordQuotaReserveReading(params: {
  profileId: string;
  credential: AuthProfileCredential;
  reading: QuotaReading | undefined;
  now: number;
}): void {
  const { reading, now } = params;
  const key = readingKey(params.profileId, params.credential);
  const previous = readings.get(key)?.reading;
  const retryAt = now + QUOTA_RESERVE_RETRY_MS;
  readings.delete(key);
  readings.set(
    key,
    reading
      ? {
          reading: { ...reading, observedAt: now },
          nextRefreshAt: Math.max(
            retryAt,
            Math.min(now + QUOTA_RESERVE_REFRESH_MS, reading.nextResetAt ?? Infinity),
          ),
        }
      : { ...(previous ? { reading: previous } : {}), nextRefreshAt: retryAt },
  );
  pruneMapToMaxSize(readings, MAX_READINGS);
}

export function describeQuotaReserveState(state: QuotaReserveState): string {
  return state.status === "held"
    ? `${state.reservePercent}% quota reserve reached`
    : `${state.reservePercent}% quota reserve, usage unknown`;
}

export function createQuotaReserveError(params: {
  cfg?: OpenClawConfig;
  store: AuthProfileStore;
  provider: string;
  modelId?: string;
  profileIds: readonly string[];
}): FailoverError {
  const states = params.profileIds.flatMap(
    (profileId) => readQuotaReserveState({ ...params, profileId }) ?? [],
  );
  const details = states
    .map((state) => `"${state.profileId}" (${describeQuotaReserveState(state)})`)
    .join(", ");
  const unknown = states.some((state) => state.status === "unknown");
  return new FailoverError(
    `No ${params.provider} account can be selected automatically without using its quota reserve: ${details}.`,
    {
      reason: "route_unavailable",
      code: QUOTA_RESERVE_ERROR_CODE,
      provider: params.provider,
      model: params.modelId,
      profileId: params.profileIds[0],
      userMessage: `⚠️ OpenClaw is keeping your quota reserve. ${
        unknown
          ? "Current usage could not be confirmed for every protected account"
          : "Every available account has reached its reserve"
      }. Wait for the quota to reset, choose an account with /model, or change auth.profiles.*.quotaReservePercent.`,
    },
  );
}
