import { renderQrTerminal } from "openclaw/plugin-sdk/media-runtime";
import { finiteSecondsToTimerSafeMilliseconds } from "openclaw/plugin-sdk/number-runtime";
import { readProviderJsonResponse } from "openclaw/plugin-sdk/provider-http";
import { sleepWithAbort } from "openclaw/plugin-sdk/runtime-env";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import type { FeishuDomain, FeishuTimeoutConfig } from "./types.js";

const FEISHU_ACCOUNTS_URL = "https://accounts.feishu.cn";
const LARK_ACCOUNTS_URL = "https://accounts.larksuite.com";

const REGISTRATION_PATH = "/oauth/v1/app/registration";

const DEFAULT_REGISTRATION_POLL_INTERVAL_SECONDS = 5;
const DEFAULT_REGISTRATION_EXPIRE_SECONDS = 600;

export interface AppRegistrationResult {
  appId: string;
  appSecret: string;
  domain: FeishuDomain;
  openId?: string;
}

interface PollResponse {
  client_id?: string;
  client_secret?: string;
  user_info?: {
    open_id?: string;
    tenant_brand?: "feishu" | "lark";
  };
  error?: string;
  error_description?: string;
}

type PollOutcome =
  | { status: "success"; result: AppRegistrationResult }
  | { status: "access_denied" }
  | { status: "expired" }
  | { status: "timeout" }
  | { status: "error"; message: string };

function accountsBaseUrl(domain: FeishuDomain): string {
  return domain === "lark" ? LARK_ACCOUNTS_URL : FEISHU_ACCOUNTS_URL;
}

async function postRegistration<T>(
  baseUrl: string,
  body: Record<string, string>,
  cfg?: FeishuTimeoutConfig,
  limits?: { deadline: number; signal?: AbortSignal },
): Promise<T> {
  return fetchFeishuJson<T>({
    cfg,
    limits,
    url: `${baseUrl}${REGISTRATION_PATH}`,
    init: {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body).toString(),
    },
    auditContext: "feishu.app-registration.post",
  });
}

async function fetchFeishuJson<T>(params: {
  url: string;
  init: RequestInit;
  auditContext: string;
  cfg?: FeishuTimeoutConfig;
  limits?: { deadline: number; signal?: AbortSignal };
}): Promise<T> {
  const budgetMs = resolveTimeoutMs("plugin.feishu.app-registration", 10_000, params.cfg);
  const { response, release } = await fetchWithSsrFGuard({
    url: params.url,
    init: params.init,
    timeoutMs: params.limits
      ? Math.min(budgetMs, Math.max(1, Math.ceil(params.limits.deadline - performance.now())))
      : budgetMs,
    signal: params.limits?.signal,
    policy: { allowedHostnames: [new URL(params.url).hostname] },
    auditContext: params.auditContext,
  });
  try {
    return await readProviderJsonResponse<T>(response, "feishu.api");
  } finally {
    await release();
  }
}

export async function initAppRegistration(
  domain: FeishuDomain = "feishu",
  cfg?: FeishuTimeoutConfig,
): Promise<void> {
  const baseUrl = accountsBaseUrl(domain);
  const res = await postRegistration<{
    supported_auth_methods: string[];
  }>(baseUrl, { action: "init" }, cfg);

  if (!res.supported_auth_methods?.includes("client_secret")) {
    throw new Error("Current environment does not support client_secret auth method");
  }
}

export async function beginAppRegistration(
  domain: FeishuDomain = "feishu",
  cfg?: FeishuTimeoutConfig,
) {
  const baseUrl = accountsBaseUrl(domain);
  const res = await postRegistration<{
    device_code: string;
    verification_uri_complete: string;
    interval: number;
    expire_in: number;
  }>(
    baseUrl,
    {
      action: "begin",
      archetype: "PersonalAgent",
      auth_method: "client_secret",
      request_user_info: "open_id",
    },
    cfg,
  );

  const qrUrl = new URL(res.verification_uri_complete);
  qrUrl.searchParams.set("from", "oc_onboard");
  qrUrl.searchParams.set("tp", "ob_cli_app");

  return {
    deviceCode: res.device_code,
    qrUrl: qrUrl.toString(),
    interval:
      finiteSecondsToTimerSafeMilliseconds(res.interval) === undefined
        ? DEFAULT_REGISTRATION_POLL_INTERVAL_SECONDS
        : res.interval,
    expireIn:
      finiteSecondsToTimerSafeMilliseconds(res.expire_in) === undefined
        ? DEFAULT_REGISTRATION_EXPIRE_SECONDS
        : res.expire_in,
  };
}

export async function pollAppRegistration(params: {
  cfg?: FeishuTimeoutConfig;
  deviceCode: string;
  interval: number;
  expireIn: number;
  initialDomain?: FeishuDomain;
  abortSignal?: AbortSignal;
  tp?: string;
}): Promise<PollOutcome> {
  const { deviceCode, expireIn, initialDomain = "feishu", abortSignal, tp } = params;
  let currentInterval = params.interval;
  let domain: FeishuDomain = initialDomain;
  let domainSwitched = false;

  const expireInMs =
    finiteSecondsToTimerSafeMilliseconds(expireIn) ?? DEFAULT_REGISTRATION_EXPIRE_SECONDS * 1_000;
  const deadline = performance.now() + expireInMs;

  while (performance.now() < deadline) {
    if (abortSignal?.aborted) {
      return { status: "timeout" };
    }

    const baseUrl = accountsBaseUrl(domain);

    let pollRes: PollResponse;
    try {
      pollRes = await postRegistration<PollResponse>(
        baseUrl,
        {
          action: "poll",
          device_code: deviceCode,
          ...(tp ? { tp } : {}),
        },
        params.cfg,
        { deadline, signal: abortSignal },
      );
      if (abortSignal?.aborted || performance.now() >= deadline) {
        return { status: "timeout" };
      }
    } catch {
      await sleepRegistrationPollInterval(currentInterval, deadline, abortSignal);
      continue;
    }

    if (!domainSwitched && pollRes.user_info?.tenant_brand === "lark") {
      domain = "lark";
      domainSwitched = true;
      continue;
    }

    if (pollRes.client_id && pollRes.client_secret) {
      return {
        status: "success",
        result: {
          appId: pollRes.client_id,
          appSecret: pollRes.client_secret,
          domain,
          openId: pollRes.user_info?.open_id,
        },
      };
    }

    if (pollRes.error && pollRes.error !== "authorization_pending") {
      if (pollRes.error === "slow_down") {
        currentInterval += 5;
      } else if (pollRes.error === "access_denied") {
        return { status: "access_denied" };
      } else if (pollRes.error === "expired_token") {
        return { status: "expired" };
      } else {
        return {
          status: "error",
          message: `${pollRes.error}: ${pollRes.error_description ?? "unknown"}`,
        };
      }
    }

    await sleepRegistrationPollInterval(currentInterval, deadline, abortSignal);
  }

  return { status: "timeout" };
}

export async function printQrCode(url: string): Promise<void> {
  const output = await renderQrTerminal(url, { small: true });
  process.stdout.write(output.endsWith("\n") ? output : `${output}\n`);
}

export async function getAppOwnerOpenId(params: {
  cfg?: FeishuTimeoutConfig;
  appId: string;
  appSecret: string;
  domain?: FeishuDomain;
}): Promise<string | undefined> {
  const baseUrl =
    params.domain === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn";

  try {
    const tokenData = await fetchFeishuJson<{
      code?: number;
      tenant_access_token?: string;
    }>({
      cfg: params.cfg,
      url: `${baseUrl}/open-apis/auth/v3/tenant_access_token/internal`,
      init: {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ app_id: params.appId, app_secret: params.appSecret }),
      },
      auditContext: "feishu.app-registration.owner-token",
    });
    if (!tokenData.tenant_access_token) {
      return undefined;
    }

    const appData = await fetchFeishuJson<{
      code?: number;
      data?: {
        app?: {
          owner?: { owner_id?: string; owner_type?: number; type?: number };
          creator_id?: string;
        };
      };
    }>({
      cfg: params.cfg,
      url: `${baseUrl}/open-apis/application/v6/applications/${params.appId}?user_id_type=open_id`,
      init: {
        method: "GET",
        headers: {
          Authorization: `Bearer ${tokenData.tenant_access_token}`,
          "Content-Type": "application/json",
        },
      },
      auditContext: "feishu.app-registration.owner-app",
    });
    if (appData.code !== 0) {
      return undefined;
    }

    const app = appData.data?.app;
    const owner = app?.owner;
    const ownerType = owner?.owner_type ?? owner?.type;
    return ownerType === 2 && owner?.owner_id
      ? owner.owner_id
      : (app?.creator_id ?? owner?.owner_id);
  } catch {
    return undefined;
  }
}

async function sleepRegistrationPollInterval(
  intervalSeconds: number,
  deadline: number,
  abortSignal?: AbortSignal,
): Promise<void> {
  const intervalMs =
    finiteSecondsToTimerSafeMilliseconds(intervalSeconds) ??
    DEFAULT_REGISTRATION_POLL_INTERVAL_SECONDS * 1_000;
  const remainingMs = Math.ceil(deadline - performance.now());
  if (remainingMs > 0) {
    await sleepWithAbort(Math.min(intervalMs, remainingMs), abortSignal).catch(() => {});
  }
}
