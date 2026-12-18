/**
 * Shared OpenCode Console browser sign-in (device authorization) helper for the
 * `opencode` and `opencode-go` providers.
 *
 * OpenClaw signs in as its own Console client, `openclaw`, so it never shares or impersonates
 * the OpenCode Console CLI's sign-in. Console refresh tokens are single-use: reusing one revokes
 * the whole sign-in, so each provider/credential owns its own profile and refresh chain.
 */
import {
  MAX_TIMER_TIMEOUT_MS,
  asFiniteNumberInRange,
  positiveSecondsToSafeMilliseconds,
  resolveExpiresAtMsFromDurationMs,
} from "../../packages/normalization-core/src/number-coercion.js";
import type { OAuthCredential } from "../agents/auth-profiles/types.js";
import { readProviderJsonObjectResponse } from "../agents/provider-http-errors.js";
import { fetchWithSsrFGuard } from "../infra/net/fetch-guard.js";
import type { OAuthCredentials } from "../llm/utils/oauth/types.js";
import type { ProviderAuthContext, ProviderAuthResult } from "../plugins/types.js";
import {
  createOAuthRefreshError,
  createOAuthRefreshResponseError,
} from "../shared/oauth-refresh-outcome.js";
import { sleep } from "../utils/sleep.js";
import { buildOauthProviderAuthResult } from "./provider-auth-result.js";

const CONSOLE_ORIGIN = "https://opencode.ai";
const CONSOLE_URL = `${CONSOLE_ORIGIN}/console`;
const CLIENT_ID = "openclaw";
const REQUEST_TIMEOUT_MS = 30_000;

export type OpencodeConsoleOAuthOptions = {
  /** Audit context prefix used for guarded Console HTTP requests (e.g. `"opencode"` or `"opencode-go"`). */
  auditContextPrefix?: string;
};

export type OpencodeConsoleSignInOptions = {
  /** Provider id that owns the resulting OAuth profile (`"opencode"` or `"opencode-go"`). */
  providerId: string;
  /** Optional audit context prefix; defaults to `providerId`. */
  auditContextPrefix?: string;
  /** Post-sign-in guidance notes returned with the auth result. */
  notes: string[];
  /** Resolves the workspace's default starter model after sign-in when not in credential-only mode. */
  resolveDefaultModel: (params: {
    apiKey: string;
    signal?: AbortSignal;
  }) => Promise<string | null | undefined>;
};

class OpencodeConsoleOAuthError extends Error {
  readonly code: string | undefined;

  constructor(code: unknown, status: number) {
    super(`OpenCode Console sign-in request failed (HTTP ${status}). Retry sign-in.`);
    this.code =
      typeof code === "string" &&
      ["authorization_pending", "slow_down", "access_denied", "expired_token"].includes(code)
        ? code
        : undefined;
  }
}

async function postConsoleJson(
  endpoint: "code" | "token",
  fields: Record<string, string | boolean>,
  auditContextPrefix: string,
  signal?: AbortSignal,
  beforeRequest?: () => void,
): Promise<Record<string, unknown>> {
  const { response, release } = await fetchWithSsrFGuard({
    url: `${CONSOLE_URL}/auth/device/${endpoint}`,
    init: {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: CLIENT_ID, ...fields }),
    },
    signal,
    beforeRequest,
    timeoutMs: REQUEST_TIMEOUT_MS,
    requireHttps: true,
    policy: { hostnameAllowlist: ["opencode.ai"] },
    auditContext: `${auditContextPrefix}.console-oauth.${endpoint}`,
  });
  try {
    const payload = await readProviderJsonObjectResponse(response, "OpenCode Console sign-in", {
      maxBytes: 64 * 1024,
      requestHeaders: {},
    });
    if (!response.ok || payload.error !== undefined) {
      if (fields.grant_type === "refresh_token") {
        throw createOAuthRefreshResponseError(
          "OpenCode Console sign-in refresh",
          response.status,
          payload,
        );
      }
      throw new OpencodeConsoleOAuthError(payload.error, response.status);
    }
    return payload;
  } finally {
    await release();
  }
}

function parseToken(payload: Record<string, unknown>): OAuthCredentials {
  const lifetimeMs = positiveSecondsToSafeMilliseconds(payload.expires_in);
  const expires =
    lifetimeMs === undefined
      ? undefined
      : resolveExpiresAtMsFromDurationMs(lifetimeMs, {
          bufferMs: Math.min(5 * 60_000, Math.floor(lifetimeMs / 2)),
        });
  if (
    typeof payload.access_token !== "string" ||
    !payload.access_token.trim() ||
    typeof payload.refresh_token !== "string" ||
    !payload.refresh_token.trim() ||
    expires === undefined
  ) {
    throw new Error("OpenCode Console returned invalid credentials. Retry sign-in.");
  }
  return { access: payload.access_token, refresh: payload.refresh_token, expires };
}

/** Runs OpenCode Console device authorization sign-in for a Console-backed provider. */
export async function loginOpencodeConsole(
  ctx: ProviderAuthContext,
  options?: OpencodeConsoleOAuthOptions,
): Promise<OAuthCredentials> {
  const auditContextPrefix = options?.auditContextPrefix ?? "opencode";
  const assertCurrent = () => {
    if (ctx.signal?.aborted) {
      throw new Error("Login cancelled");
    }
    ctx.assertCurrent?.();
  };
  assertCurrent();
  const payload = await postConsoleJson(
    "code",
    { supports_org_scope: true },
    auditContextPrefix,
    ctx.signal,
    assertCurrent,
  );
  assertCurrent();
  const lifetimeMs = positiveSecondsToSafeMilliseconds(payload.expires_in);
  const expiresAt =
    lifetimeMs === undefined ? undefined : resolveExpiresAtMsFromDurationMs(lifetimeMs);
  const intervalSeconds =
    payload.interval === undefined
      ? 5
      : asFiniteNumberInRange(payload.interval, {
          min: Number.MIN_VALUE,
          max: MAX_TIMER_TIMEOUT_MS / 1000,
        });
  const pollMs = intervalSeconds === undefined ? undefined : Math.ceil(intervalSeconds * 1000);
  const link =
    typeof payload.verification_uri_complete === "string"
      ? payload.verification_uri_complete
      : payload.verification_uri;
  if (
    typeof payload.device_code !== "string" ||
    !payload.device_code.trim() ||
    typeof payload.user_code !== "string" ||
    !payload.user_code.trim() ||
    typeof link !== "string" ||
    expiresAt === undefined ||
    pollMs === undefined ||
    pollMs > MAX_TIMER_TIMEOUT_MS
  ) {
    throw new Error("OpenCode Console returned an invalid device authorization response.");
  }
  const url = URL.parse(link, `${CONSOLE_URL}/`);
  if (!url || url.origin !== CONSOLE_ORIGIN || url.username || url.password) {
    throw new Error("OpenCode Console returned an invalid verification URL.");
  }
  const { device_code: deviceCode, user_code: userCode } = payload;
  if (ctx.prompter.deviceCode) {
    await ctx.openUrl(url.href);
    await ctx.prompter.deviceCode({
      title: "OpenCode Console sign-in",
      code: userCode,
      expiresInMinutes: Math.ceil((expiresAt - Date.now()) / 60_000),
      message: "Confirm this code, then pick the workspace OpenClaw should use.",
    });
  } else {
    await ctx.prompter.note(
      `Open ${url.href}, confirm code ${userCode}, and pick a workspace.`,
      "OpenCode Console sign-in",
    );
  }
  assertCurrent();
  if (!ctx.isRemote && !ctx.prompter.deviceCode) {
    try {
      await ctx.openUrl(url.href);
    } catch {}
    assertCurrent();
  }
  const progress = ctx.prompter.progress("Waiting for OpenCode Console approval…");
  let completed = false;
  try {
    let intervalMs = pollMs;
    while (Date.now() < expiresAt) {
      await sleep(Math.min(intervalMs, expiresAt - Date.now()), ctx.signal);
      assertCurrent();
      if (Date.now() >= expiresAt) {
        break;
      }
      try {
        const token = await postConsoleJson(
          "token",
          { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: deviceCode },
          auditContextPrefix,
          ctx.signal,
          assertCurrent,
        );
        assertCurrent();
        const credentials = parseToken(token);
        completed = true;
        return credentials;
      } catch (error) {
        assertCurrent();
        if (!(error instanceof OpencodeConsoleOAuthError)) {
          throw error;
        }
        switch (error.code) {
          case "authorization_pending":
            break;
          case "slow_down":
            intervalMs = Math.min(intervalMs + 5_000, MAX_TIMER_TIMEOUT_MS);
            break;
          case "access_denied":
            throw new Error("OpenCode Console sign-in was denied. Retry sign-in when ready.", {
              cause: error,
            });
          case "expired_token":
            throw new Error("OpenCode Console sign-in code expired. Start sign-in again.", {
              cause: error,
            });
          default:
            throw error;
        }
      }
    }
    throw new Error("OpenCode Console sign-in code expired. Start sign-in again.");
  } finally {
    progress.stop(
      completed ? "OpenCode Console sign-in complete" : "OpenCode Console sign-in stopped",
    );
  }
}

/** Refreshes a single-use OpenCode Console OAuth credential and returns the rotated token pair. */
export async function refreshOpencodeConsoleCredential(
  credential: OAuthCredential,
  options?: OpencodeConsoleOAuthOptions,
): Promise<OAuthCredential> {
  if (!credential.refresh.trim()) {
    throw new Error("OpenCode Console refresh token is missing. Sign in again.");
  }
  const auditContextPrefix = options?.auditContextPrefix ?? "opencode";
  const payload = await postConsoleJson(
    "token",
    {
      grant_type: "refresh_token",
      refresh_token: credential.refresh,
    },
    auditContextPrefix,
  );
  try {
    return { ...credential, ...parseToken(payload) };
  } catch (cause) {
    throw createOAuthRefreshError(
      "OpenCode Console refresh returned invalid credentials. Sign in again.",
      { version: 1, phase: "after-token-response", outcome: "unknown" },
      { cause },
    );
  }
}

/** Runs OpenCode Console sign-in and builds an isolated per-provider OAuth auth result. */
export async function signInWithOpencodeConsole(
  ctx: ProviderAuthContext,
  options: OpencodeConsoleSignInOptions,
): Promise<ProviderAuthResult> {
  const credentials = await loginOpencodeConsole(ctx, {
    auditContextPrefix: options.auditContextPrefix ?? options.providerId,
  });
  ctx.assertCurrent?.();
  const credentialOnly: ProviderAuthResult = {
    profiles: [
      {
        profileId: `${options.providerId}:default`,
        credential: { type: "oauth" as const, provider: options.providerId, ...credentials },
      },
    ],
    notes: options.notes,
  };
  if (ctx.credentialOnly) {
    return credentialOnly;
  }
  const defaultModel = await options.resolveDefaultModel({
    apiKey: credentials.access,
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  });
  ctx.assertCurrent?.();
  if (!defaultModel) {
    return credentialOnly;
  }
  return buildOauthProviderAuthResult({
    providerId: options.providerId,
    defaultModel,
    access: credentials.access,
    refresh: credentials.refresh,
    expires: credentials.expires,
    profileName: "default",
    notes: options.notes,
  });
}
