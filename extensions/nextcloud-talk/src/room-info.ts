import { pruneMapToMaxSize } from "openclaw/plugin-sdk/collection-runtime";
import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import { parseStrictPositiveInteger } from "openclaw/plugin-sdk/number-runtime";
import { readProviderJsonResponse } from "openclaw/plugin-sdk/provider-http";
import { SsrFBlockedError } from "openclaw/plugin-sdk/ssrf-runtime";
import { fetchWithSsrFGuard, type RuntimeEnv } from "../runtime-api.js";
import type { ResolvedNextcloudTalkAccount } from "./accounts.js";
import { resolveNextcloudTalkApiCredentials } from "./api-credentials.js";
import { buildNextcloudTalkOcsOptions } from "./guarded-response.js";

const INVALID_ROOM_METADATA = "Invalid Talk room metadata";
const ROOM_CACHE_TTL_MS = 5 * 60 * 1000;
const ROOM_CACHE_ERROR_TTL_MS = 30 * 1000;
const ROOM_CACHE_MAX_ENTRIES = 1000;
const NEXTCLOUD_TALK_ROOM_INFO_TIMEOUT_MS = 30_000;

type NextcloudTalkRoomKind = "direct" | "group";
const roomCache = new Map<string, { kind: NextcloudTalkRoomKind | undefined; expiresAt: number }>();

function cacheRoomInfo(
  key: string,
  kind: NextcloudTalkRoomKind | undefined,
  ttlMs: number,
): NextcloudTalkRoomKind | undefined {
  roomCache.set(key, { kind, expiresAt: performance.now() + ttlMs });
  pruneMapToMaxSize(roomCache, ROOM_CACHE_MAX_ENTRIES);
  return kind;
}

function resolveRoomKindFromType(type: number | undefined): NextcloudTalkRoomKind | undefined {
  if (!type) {
    return undefined;
  }
  if (type === 1 || type === 5 || type === 6) {
    return "direct";
  }
  return "group";
}

export async function resolveNextcloudTalkRoomKind(params: {
  account: ResolvedNextcloudTalkAccount;
  roomToken: string;
  runtime?: RuntimeEnv;
  timeoutMs?: number;
  verifyGroup?: boolean;
}): Promise<NextcloudTalkRoomKind | undefined> {
  const { account, roomToken, runtime } = params;
  const apiCredentials = resolveNextcloudTalkApiCredentials({
    apiUser: account.config.apiUser,
    apiPassword: account.config.apiPassword,
    apiPasswordFile: account.config.apiPasswordFile,
  });
  const baseUrl = account.baseUrl?.trim();
  if (!apiCredentials || !baseUrl) {
    return undefined;
  }
  const key = params.verifyGroup
    ? undefined
    : JSON.stringify([
        account.accountId,
        baseUrl,
        roomToken,
        apiCredentials.apiUser,
        sha256Hex(apiCredentials.apiPassword),
        account.config.network?.dangerouslyAllowPrivateNetwork === true,
      ]);
  if (key !== undefined) {
    const cached = roomCache.get(key);
    if (cached && performance.now() < cached.expiresAt) {
      return cached.kind;
    }
    roomCache.delete(key);
  }
  const remember = (kind: NextcloudTalkRoomKind | undefined, ttl: number) =>
    key === undefined ? kind : cacheRoomInfo(key, kind, ttl);

  const fallback = (error: unknown) => {
    runtime?.error?.(`nextcloud-talk: room lookup error: ${String(error)}`);
    return remember(undefined, ROOM_CACHE_ERROR_TTL_MS);
  };
  const parsedBaseUrl = URL.parse(baseUrl);
  if (!parsedBaseUrl || !["http:", "https:"].includes(parsedBaseUrl.protocol)) {
    return fallback(new Error("Nextcloud Talk room lookup requires an HTTP(S) base URL"));
  }

  const auth = Buffer.from(
    `${apiCredentials.apiUser}:${apiCredentials.apiPassword}`,
    "utf-8",
  ).toString("base64");
  let guarded: Awaited<ReturnType<typeof fetchWithSsrFGuard>>;
  try {
    guarded = await fetchWithSsrFGuard({
      url: `${baseUrl}/ocs/v2.php/apps/spreed/api/v4/room/${roomToken}`,
      ...buildNextcloudTalkOcsOptions(auth, account.config.network?.dangerouslyAllowPrivateNetwork),
      auditContext: "nextcloud-talk.room-info",
      timeoutMs: params.timeoutMs ?? NEXTCLOUD_TALK_ROOM_INFO_TIMEOUT_MS,
    });
  } catch (error) {
    if (error instanceof SsrFBlockedError) {
      return fallback(error);
    }
    // The durable ingress drain owns retries. Do not cache transport failures or
    // turn them into the webhook's non-authoritative group placeholder.
    throw error;
  }

  const { response, release } = guarded;
  try {
    if (!response.ok) {
      const status = response.status;
      if (status === 408 || status === 429 || (status >= 500 && status <= 599)) {
        throw new Error(`Nextcloud Talk room lookup failed (${status})`);
      }
      runtime?.log?.(`nextcloud-talk: room lookup failed (${status}) token=${roomToken}`);
      return remember(undefined, ROOM_CACHE_ERROR_TTL_MS);
    }
    try {
      const payload = await readProviderJsonResponse<{
        ocs?: { data?: { type?: number | string; token?: string }; meta?: { status?: string } };
      }>(
        response,
        "Nextcloud Talk room info failed",
        params.verifyGroup
          ? {
              malformedResponseError: INVALID_ROOM_METADATA,
              onOverflow: () => new Error(INVALID_ROOM_METADATA),
            }
          : undefined,
      );
      const type = parseStrictPositiveInteger(payload?.ocs?.data?.type);
      if (params.verifyGroup) {
        return payload?.ocs?.meta?.status === "ok" &&
          payload.ocs.data?.token === roomToken &&
          (type === 2 || type === 3)
          ? "group"
          : undefined;
      }
      const kind = resolveRoomKindFromType(type);
      return kind ? remember(kind, ROOM_CACHE_TTL_MS) : undefined;
    } catch (error) {
      if (
        params.verifyGroup &&
        !(error instanceof Error && error.message === INVALID_ROOM_METADATA)
      ) {
        throw error;
      }
      return fallback(error);
    }
  } finally {
    await release();
  }
}
