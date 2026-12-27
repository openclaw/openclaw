import type { messagingApi } from "@line/bot-sdk";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import {
  assertOkOrThrowHttpError,
  createProviderOperationDeadline,
  createProviderOperationTimeoutResolver,
  fetchWithTimeout,
  readProviderJsonResponse,
} from "openclaw/plugin-sdk/provider-http";
import { fetchWithRuntimeDispatcherOrMockedGlobal } from "openclaw/plugin-sdk/runtime-fetch";
import { asSafeIntegerInRange, isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { runChannelProbe } from "openclaw/plugin-sdk/text-utility-runtime";
import { resolveLineAccount } from "./accounts.js";
import { resolveLineChannelAccessToken } from "./channel-access-token.js";
import type { LineMessageQuota, LineProbeResult, LineProbeWebhookState } from "./types.js";

const LINE_QUOTA_TIMEOUT_MS = 2_000;
const LINE_JSON_MAX_BYTES = 16 * 1024;

function createLineApiReader(channelAccessToken: string, timeoutMs: number) {
  const remaining = createProviderOperationTimeoutResolver({
    deadline: createProviderOperationDeadline({ timeoutMs, label: "LINE API" }),
    defaultTimeoutMs: timeoutMs,
  });
  const headers = { Authorization: `Bearer ${channelAccessToken}` };
  return async <T>(endpoint: string): Promise<T> => {
    const response = await fetchWithTimeout(
      `https://api.line.me/v2/bot/${endpoint}`,
      { headers },
      remaining(),
      fetchWithRuntimeDispatcherOrMockedGlobal,
    );
    await assertOkOrThrowHttpError(response, "LINE API", {
      bodyTimeoutMs: remaining,
      requestHeaders: headers,
    });
    return await readProviderJsonResponse<T>(response, "LINE API", {
      maxBytes: LINE_JSON_MAX_BYTES,
      timeoutMs: remaining,
      requestHeaders: headers,
    });
  };
}

async function readLineMessageQuota(
  channelAccessToken: string,
  budgetMs: number,
): Promise<LineMessageQuota | undefined> {
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) {
    return undefined;
  }
  try {
    const read = createLineApiReader(channelAccessToken, budgetMs);
    const quota = await read<messagingApi.MessageQuotaResponse>("message/quota");
    if (quota.type === "none") {
      return { kind: "unlimited" };
    }
    const limit = asSafeIntegerInRange(quota.value, { min: 0 });
    if (quota.type !== "limited" || limit === undefined) {
      return undefined;
    }
    const { totalUsage } = await read<messagingApi.QuotaConsumptionResponse>(
      "message/quota/consumption",
    );
    const used = asSafeIntegerInRange(totalUsage, { min: 0 });
    return used === undefined ? undefined : { kind: "limited", limit, used };
  } catch {
    return undefined;
  }
}

async function readLineWebhookState(
  channelAccessToken: string,
  budgetMs: number,
): Promise<LineProbeWebhookState | undefined> {
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) {
    return undefined;
  }
  try {
    const read = createLineApiReader(channelAccessToken, budgetMs);
    const registered = await read<messagingApi.GetWebhookEndpointResponse>(
      "channel/webhook/endpoint",
    );
    return typeof registered.active === "boolean"
      ? { status: registered.active ? "active" : "disabled" }
      : undefined;
  } catch (error) {
    return isRecord(error) && error.status === 404 ? { status: "unset" } : undefined;
  }
}

export async function readLineAccountMessageQuota(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
}): Promise<LineMessageQuota | undefined> {
  try {
    const account = resolveLineAccount({
      cfg: params.cfg,
      accountId: params.accountId ?? undefined,
    });
    return await readLineMessageQuota(
      resolveLineChannelAccessToken(undefined, account),
      resolveTimeoutMs("plugin.line.quota", LINE_QUOTA_TIMEOUT_MS, params.cfg),
    );
  } catch {
    return undefined;
  }
}

export async function probeLineBot(
  channelAccessToken: string,
  timeoutMs = resolveTimeoutMs("plugin.line.probe", 5_000),
): Promise<LineProbeResult> {
  if (!channelAccessToken?.trim()) {
    return { ok: false, error: "Channel access token not configured" };
  }
  const token = channelAccessToken.trim();
  return await runChannelProbe(
    timeoutMs,
    async ({ elapsedMs }) => {
      const profile = await createLineApiReader(
        token,
        timeoutMs,
      )<messagingApi.BotInfoResponse>("info");
      const optionalBudgetMs = () => Math.floor(Math.max(timeoutMs - elapsedMs(), 0) / 2);
      const quota = await readLineMessageQuota(token, optionalBudgetMs());
      const webhook = await readLineWebhookState(token, optionalBudgetMs());
      return {
        ok: true,
        bot: {
          displayName: profile.displayName,
          userId: profile.userId,
          basicId: profile.basicId,
          pictureUrl: profile.pictureUrl,
        },
        ...(webhook ? { webhook } : {}),
        ...(quota ? { quota } : {}),
      };
    },
    (error) => ({ ok: false, error: formatErrorMessage(error) }),
  );
}
