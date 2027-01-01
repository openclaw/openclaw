import {
  MAX_TIMER_TIMEOUT_MS,
  positiveSecondsToSafeMilliseconds,
  resolveExpiresAtMsFromDurationMs,
} from "openclaw/plugin-sdk/number-runtime";
import type { ProviderAuthContext } from "openclaw/plugin-sdk/plugin-entry";
import { ProviderAuthFailure, type OAuthCredential } from "openclaw/plugin-sdk/provider-auth";
import { readProviderJsonObjectResponse } from "openclaw/plugin-sdk/provider-http";
import {
  createOAuthRefreshError,
  createOAuthRefreshResponseError,
  type OAuthCredentials,
  throwIfOAuthLoginAborted,
} from "openclaw/plugin-sdk/provider-oauth-runtime";
import { isTransientNetworkError } from "openclaw/plugin-sdk/retry-runtime";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import { asFiniteNumberInRange } from "openclaw/plugin-sdk/string-coerce-runtime";
import { sleep } from "openclaw/plugin-sdk/text-utility-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";

const OAUTH_BASE_URL = "https://auth.stencil.so/oauth";
// Public client id Stencil issued for OpenClaw, limited to the scopes below.
const CLIENT_ID = "openclaw";
const SCOPE = "openid profile offline_access inference";
const ACCOUNT_LOOKUP_WINDOW_MS = 60_000;

class StencilOAuthError extends Error {
  readonly code: string | undefined;

  constructor(code: unknown, status: number) {
    super(`omp pass sign-in request failed (HTTP ${status}). Retry sign-in or use an API key.`);
    this.code = typeof code === "string" ? code : undefined;
  }
}

async function requestOAuthJson(
  endpoint: "device_authorization" | "token" | "userinfo",
  request: { form: Record<string, string> } | { accessToken: string },
  signal?: AbortSignal,
  beforeRequest?: () => void,
): Promise<Record<string, unknown>> {
  const form = "form" in request ? request.form : undefined;
  const { response, release } = await fetchWithSsrFGuard({
    url: `${OAUTH_BASE_URL}/${endpoint}`,
    init:
      "form" in request
        ? {
            method: "POST",
            headers: {
              Accept: "application/json",
              "Content-Type": "application/x-www-form-urlencoded",
            },
            body: new URLSearchParams({ client_id: CLIENT_ID, ...request.form }),
          }
        : {
            headers: {
              Accept: "application/json",
              Authorization: `Bearer ${request.accessToken}`,
            },
          },
    signal,
    beforeRequest,
    timeoutMs: resolveTimeoutMs("plugin.stencil.oauth-request", 30_000),
    requireHttps: true,
    policy: { hostnameAllowlist: ["auth.stencil.so"] },
    auditContext: `stencil.oauth.${endpoint}`,
  });
  try {
    const payload = await readProviderJsonObjectResponse(response, "omp pass sign-in", {
      maxBytes: 64 * 1024,
      requestHeaders: {},
    });
    if (!response.ok || payload.error !== undefined) {
      if (form?.grant_type === "refresh_token") {
        throw createOAuthRefreshResponseError("omp pass token refresh", response.status, payload);
      }
      throw new StencilOAuthError(payload.error, response.status);
    }
    return payload;
  } finally {
    await release();
  }
}

function parseToken(payload: Record<string, unknown>, previousRefresh?: string): OAuthCredentials {
  const lifetimeMs = positiveSecondsToSafeMilliseconds(payload.expires_in);
  const expires =
    lifetimeMs === undefined
      ? undefined
      : resolveExpiresAtMsFromDurationMs(lifetimeMs, {
          bufferMs: Math.min(60_000, Math.floor(lifetimeMs / 2)),
        });
  const refresh = payload.refresh_token ?? previousRefresh;
  if (
    typeof payload.access_token !== "string" ||
    !payload.access_token.trim() ||
    typeof refresh !== "string" ||
    !refresh.trim() ||
    expires === undefined
  ) {
    throw new Error("omp pass sign-in returned invalid credentials. Retry sign-in.");
  }
  return { access: payload.access_token, refresh, expires };
}

function readVerificationUrl(value: unknown): string | undefined {
  const url = typeof value === "string" ? URL.parse(value) : null;
  return url?.protocol === "https:" &&
    (url.hostname === "stencil.so" || url.hostname.endsWith(".stencil.so")) &&
    !url.username &&
    !url.password
    ? url.href
    : undefined;
}

type StencilLogin = OAuthCredentials & { accountId: string; displayName?: string };

export async function loginStencilOAuth(ctx: ProviderAuthContext): Promise<StencilLogin> {
  const assertCurrent = () => {
    throwIfOAuthLoginAborted(ctx.signal);
    ctx.assertCurrent?.();
  };
  assertCurrent();
  const payload = await requestOAuthJson(
    "device_authorization",
    { form: { scope: SCOPE } },
    ctx.signal,
    assertCurrent,
  );
  assertCurrent();
  const { device_code: deviceCode, user_code: userCode } = payload;
  const verificationUrl = readVerificationUrl(payload.verification_uri);
  // The complete URL carries the code, so approval is one click in the browser.
  const openUrl = readVerificationUrl(payload.verification_uri_complete) ?? verificationUrl;
  const lifetimeMs = positiveSecondsToSafeMilliseconds(payload.expires_in);
  const expiresAt =
    lifetimeMs === undefined ? undefined : resolveExpiresAtMsFromDurationMs(lifetimeMs);
  const intervalSeconds = asFiniteNumberInRange(payload.interval ?? 5, {
    min: Number.MIN_VALUE,
    max: MAX_TIMER_TIMEOUT_MS / 1000,
  });
  if (
    typeof deviceCode !== "string" ||
    !deviceCode.trim() ||
    typeof userCode !== "string" ||
    !userCode.trim() ||
    !verificationUrl ||
    !openUrl ||
    expiresAt === undefined ||
    intervalSeconds === undefined
  ) {
    throw new Error("omp pass sign-in returned an invalid device authorization response.");
  }
  if (ctx.prompter.deviceCode) {
    await ctx.openUrl(openUrl);
    await ctx.prompter.deviceCode({
      title: "omp pass sign-in",
      code: userCode,
      expiresInMinutes: Math.ceil((expiresAt - Date.now()) / 60_000),
      message: "Approve this one-time code to connect your omp pass.",
    });
  } else {
    await ctx.prompter.note(
      `Open ${verificationUrl} and enter code ${userCode} to connect your omp pass.`,
      "omp pass sign-in",
    );
  }
  assertCurrent();
  if (!ctx.isRemote && !ctx.prompter.deviceCode) {
    try {
      await ctx.openUrl(openUrl);
    } catch {
      // The note above already shows the URL and code.
    }
    assertCurrent();
  }
  const progress = ctx.prompter.progress("Waiting for omp pass approval…");
  let completed = false;
  // The code is spent once Stencil issues tokens, so keep them across retries.
  let credentials: OAuthCredentials | undefined;
  try {
    let intervalMs = Math.ceil(intervalSeconds * 1000);
    let deadline = expiresAt;
    while (Date.now() < deadline) {
      await sleep(Math.min(intervalMs, deadline - Date.now()), ctx.signal);
      assertCurrent();
      if (Date.now() >= deadline) {
        break;
      }
      try {
        if (!credentials) {
          credentials = parseToken(
            await requestOAuthJson(
              "token",
              {
                form: {
                  grant_type: "urn:ietf:params:oauth:grant-type:device_code",
                  device_code: deviceCode,
                },
              },
              ctx.signal,
              assertCurrent,
            ),
          );
          // The spent code's expiry must not cut off the account lookup.
          deadline = Math.max(expiresAt, Date.now() + ACCOUNT_LOOKUP_WINDOW_MS);
        }
        assertCurrent();
        // Stencil rotates refresh tokens, so core needs a stable account id to
        // accept a refreshed credential as the same account.
        const account = await requestOAuthJson(
          "userinfo",
          { accessToken: credentials.access },
          ctx.signal,
          assertCurrent,
        );
        assertCurrent();
        if (typeof account.sub !== "string" || !account.sub.trim()) {
          throw new Error("omp pass sign-in returned no account id. Retry sign-in.");
        }
        completed = true;
        return {
          ...credentials,
          accountId: account.sub,
          ...(typeof account.preferred_username === "string"
            ? { displayName: account.preferred_username }
            : {}),
        };
      } catch (error) {
        assertCurrent();
        const code = error instanceof StencilOAuthError ? error.code : undefined;
        if (
          code === "slow_down" ||
          code === "temporarily_unavailable" ||
          isTransientNetworkError(error)
        ) {
          intervalMs = Math.min(intervalMs + 5_000, MAX_TIMER_TIMEOUT_MS);
        } else if (code === "access_denied") {
          throw new ProviderAuthFailure("device_code_denied", { cause: error });
        } else if (code === "expired_token") {
          throw new ProviderAuthFailure("device_code_expired", { cause: error });
        } else if (code !== "authorization_pending") {
          throw error;
        }
      }
    }
    if (credentials) {
      throw new Error("omp pass sign-in could not load your account. Retry sign-in.");
    }
    throw new ProviderAuthFailure("device_code_expired");
  } finally {
    progress.stop(completed ? "omp pass connected" : "omp pass sign-in stopped");
  }
}

export async function refreshStencilOAuthCredential(
  credential: OAuthCredential,
): Promise<OAuthCredential> {
  if (!credential.refresh.trim()) {
    throw new Error("omp pass refresh token is missing. Sign in again.");
  }
  const payload = await requestOAuthJson("token", {
    form: { grant_type: "refresh_token", refresh_token: credential.refresh },
  });
  try {
    return { ...credential, ...parseToken(payload, credential.refresh) };
  } catch (cause) {
    throw createOAuthRefreshError(
      "omp pass token refresh returned invalid credentials. Sign in again.",
      { version: 1, phase: "after-token-response", outcome: "unknown" },
      { cause },
    );
  }
}
