import { createHash } from "node:crypto";
import { pruneMapToMaxSize } from "openclaw/plugin-sdk/collection-runtime";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { raceWithTimeoutAndAbort } from "./async.js";
import { createFeishuClient, type FeishuClientCredentials } from "./client.js";
import type { FeishuProbeResult } from "./types.js";

const probeCache = new Map<string, { result: FeishuProbeResult; expiresAt: number }>();
const PROBE_SUCCESS_TTL_MS = 10 * 60 * 1000;
const PROBE_ERROR_TTL_MS = 60 * 1000;
const MAX_PROBE_CACHE_SIZE = 64;
type ProbeFeishuOptions = {
  timeoutMs?: number;
  abortSignal?: AbortSignal;
};

type FeishuBotInfoResponse = {
  code: number;
  msg?: string;
  bot?: { app_name?: string; open_id?: string };
  data?: { bot?: { app_name?: string; open_id?: string } };
};

type FeishuAiAgentRegistrationResponse = {
  code: number;
};

type FeishuAiAgentRegistrationResult =
  | { ok: true }
  | {
      ok: false;
      reason: "missing-credentials" | "aborted" | "timeout" | "api-error" | "request-error";
    };

function buildProbeCacheKey(creds: FeishuClientCredentials): string {
  const identity = [creds.accountId ?? null, creds.appId, creds.appSecret, creds.domain ?? null];
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

function setCachedProbeResult(
  cacheKey: string,
  result: FeishuProbeResult,
  ttlMs: number,
): FeishuProbeResult {
  probeCache.set(cacheKey, { result, expiresAt: performance.now() + ttlMs });
  pruneMapToMaxSize(probeCache, MAX_PROBE_CACHE_SIZE);
  return result;
}

export async function probeFeishu(
  creds?: FeishuClientCredentials,
  options: ProbeFeishuOptions = {},
): Promise<FeishuProbeResult> {
  if (!creds?.appId || !creds?.appSecret) {
    return {
      ok: false,
      error: "missing credentials (appId, appSecret)",
    };
  }
  if (options.abortSignal?.aborted) {
    return {
      ok: false,
      appId: creds.appId,
      error: "check aborted",
    };
  }

  const timeoutMs =
    options.timeoutMs ?? resolveTimeoutMs("plugin.feishu.probe", 10_000, creds.timeoutConfig);

  const cacheKey = buildProbeCacheKey(creds);
  const cacheError = (error: string) =>
    setCachedProbeResult(cacheKey, { ok: false, appId: creds.appId, error }, PROBE_ERROR_TTL_MS);
  const cached = probeCache.get(cacheKey);
  if (cached) {
    if (cached.expiresAt > performance.now()) {
      return cached.result;
    }
    probeCache.delete(cacheKey);
  }

  try {
    const client = createFeishuClient(creds, timeoutMs);
    const responseResult = await raceWithTimeoutAndAbort(
      client.request<FeishuBotInfoResponse>({
        method: "GET",
        url: "/open-apis/bot/v3/info",
        timeout: timeoutMs,
      }),
      {
        timeoutMs,
        abortSignal: options.abortSignal,
      },
    );

    if (responseResult.status === "aborted") {
      return {
        ok: false,
        appId: creds.appId,
        error: "check aborted",
      };
    }
    if (responseResult.status === "timeout") {
      return cacheError(`check timed out after ${timeoutMs}ms`);
    }

    const response = responseResult.value;
    if (options.abortSignal?.aborted) {
      return {
        ok: false,
        appId: creds.appId,
        error: "check aborted",
      };
    }

    if (response.code !== 0) {
      return cacheError(`API error: ${response.msg || `code ${response.code}`}`);
    }

    const botInfo = response.bot ?? response.data?.bot;
    if (!botInfo?.open_id) {
      return cacheError("API response missing bot open_id");
    }
    return setCachedProbeResult(
      cacheKey,
      {
        ok: true,
        appId: creds.appId,
        botName: botInfo.app_name,
        botOpenId: botInfo.open_id,
      },
      PROBE_SUCCESS_TTL_MS,
    );
  } catch (err) {
    return cacheError(formatErrorMessage(err));
  }
}

export async function registerFeishuAiAgent(
  creds?: FeishuClientCredentials,
  options: Pick<ProbeFeishuOptions, "abortSignal"> = {},
): Promise<FeishuAiAgentRegistrationResult> {
  if (!creds?.appId || !creds?.appSecret) {
    return { ok: false, reason: "missing-credentials" };
  }
  if (options.abortSignal?.aborted) {
    return { ok: false, reason: "aborted" };
  }

  const timeoutMs = resolveTimeoutMs(
    "plugin.feishu.ai-agent-registration",
    10_000,
    creds.timeoutConfig,
  );
  try {
    const client = createFeishuClient(creds, timeoutMs);
    const responseResult = await raceWithTimeoutAndAbort(
      client.request<FeishuAiAgentRegistrationResponse>({
        method: "POST",
        url: "/open-apis/bot/v1/openclaw_bot/ping",
        data: { needBotInfo: true },
        timeout: timeoutMs,
      }),
      { timeoutMs, abortSignal: options.abortSignal },
    );
    if (responseResult.status === "aborted" || options.abortSignal?.aborted) {
      return { ok: false, reason: "aborted" };
    }
    if (responseResult.status === "timeout") {
      return { ok: false, reason: "timeout" };
    }
    return responseResult.value.code === 0 ? { ok: true } : { ok: false, reason: "api-error" };
  } catch {
    return { ok: false, reason: "request-error" };
  }
}
