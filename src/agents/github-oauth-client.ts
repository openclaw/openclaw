import { createHash } from "node:crypto";
import { resolveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readResponseWithLimit } from "../infra/http-body.js";
import { createStaleWhileRevalidateCache } from "../infra/stale-while-revalidate-cache.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import {
  createOAuthRefreshError,
  createOAuthRefreshResponseError,
} from "../shared/oauth-refresh-outcome.js";
import { resolveConfiguredGitHubApiBaseUrl } from "./github-host.js";
import { clearNativeGitHubTokenCache } from "./github-read-identity.js";
import type { GitHubToolAccount } from "./github-tool-account.js";

const GITHUB_OAUTH_CLIENT_ID = "Ov23liUjOXHi28w2fDlH";
const GITHUB_OAUTH_DEVICE_CODE_URL = "https://github.com/login/device/code";
const GITHUB_OAUTH_ACCESS_TOKEN_URL = "https://github.com/login/oauth/access_token";
const GITHUB_OAUTH_VERIFICATION_URL = "https://github.com/login/device";

// Request repository/workflow publication and the existing device-flow scopes.
const GITHUB_OAUTH_SCOPE = "repo workflow read:org gist offline_access";
const GITHUB_OAUTH_REQUEST_TIMEOUT_MS = 30_000;
const GITHUB_OAUTH_RESPONSE_MAX_BYTES = 16 * 1024;
const GITHUB_OAUTH_STRING_MAX_CHARS = 2 * 1024;
const GITHUB_OAUTH_SCOPE_MAX_CHARS = 4 * 1024;
const GITHUB_OAUTH_SCOPE_MAX_COUNT = 32;
const GITHUB_OAUTH_SCOPE_MAX_LENGTH = 64;
const GITHUB_OAUTH_MAX_DURATION_SECONDS = 366 * 24 * 60 * 60;
const GITHUB_OAUTH_MAX_INTERVAL_SECONDS = 60 * 60;

// Writes wait for expired verification. Display reads may reuse account facts while
// the bounded probe refreshes; token rotation and profile retirement stay live.
const GITHUB_CREDENTIAL_VERIFICATION_TTL_MS = 60_000;
const GITHUB_CREDENTIAL_VERIFICATION_MAX_ENTRIES = 32;
type GitHubCredentialVerificationResult =
  | { status: "available"; account: GitHubToolAccount; scopes: string[]; stale?: true }
  | { status: "unavailable" | "rate_limited" | "unverified" };
const verifiedCredentials = createStaleWhileRevalidateCache<GitHubCredentialVerificationResult>({
  maxEntries: GITHUB_CREDENTIAL_VERIFICATION_MAX_ENTRIES,
  ttlMs: GITHUB_CREDENTIAL_VERIFICATION_TTL_MS,
  cacheable: (result) => result.status === "available",
});

export function clearGitHubCredentialVerificationCache(): void {
  clearNativeGitHubTokenCache();
  verifiedCredentials.clear();
}

type GitHubOAuthRequestOptions = {
  signal?: AbortSignal;
  timeoutMs?: number;
  apiBaseUrl?: string;
  assertCurrent?: () => void | Promise<void>;
};

/** GitHub App device authorization uses permissions from the app, not OAuth scopes. */
export type GitHubAppDeviceClient = { clientId: string };

export type GitHubOAuthTokenPair = {
  accessToken: string;
  tokenType: "bearer";
  scopes: string[];
  expiresInSeconds: number;
  refreshToken: string;
  refreshTokenExpiresInSeconds: number;
};

const GITHUB_OAUTH_ERROR_CODES = [
  "authorization_pending",
  "slow_down",
  "expired_token",
  "unsupported_grant_type",
  "incorrect_client_credentials",
  "incorrect_device_code",
  "bad_verification_code",
  "access_denied",
  "device_flow_disabled",
  "unverified_user_email",
  "bad_refresh_token",
] as const;
type GitHubOAuthErrorCode = (typeof GITHUB_OAUTH_ERROR_CODES)[number];
const GITHUB_OAUTH_ERROR_CODE_SET: ReadonlySet<string> = new Set(GITHUB_OAUTH_ERROR_CODES);

function githubOAuthProtocolError(surface: string): Error {
  return new Error(`GitHub OAuth ${surface} response was invalid`);
}

function readBoundedString(
  value: unknown,
  surface: string,
  maxChars = GITHUB_OAUTH_STRING_MAX_CHARS,
): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maxChars ||
    value.trim() !== value
  ) {
    throw githubOAuthProtocolError(surface);
  }
  return value;
}

function readPositiveInteger(value: unknown, surface: string, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 || value > max) {
    throw githubOAuthProtocolError(surface);
  }
  return value;
}

function normalizeGitHubScopes(value: unknown, surface: string): string[] {
  if (typeof value !== "string" || value.length > GITHUB_OAUTH_SCOPE_MAX_CHARS) {
    throw githubOAuthProtocolError(surface);
  }
  const scopes = value
    .split(/[\s,]+/u)
    .filter(Boolean)
    .map((scope) => {
      if (scope.length > GITHUB_OAUTH_SCOPE_MAX_LENGTH || !/^[a-z0-9:_-]+$/u.test(scope)) {
        throw githubOAuthProtocolError(surface);
      }
      return scope;
    });
  const normalized = [...new Set(scopes)].toSorted();
  if (normalized.length > GITHUB_OAUTH_SCOPE_MAX_COUNT) {
    throw githubOAuthProtocolError(surface);
  }
  return normalized;
}

function parseGitHubOAuthTokenPair(
  record: Record<string, unknown>,
  surface: string,
  app?: GitHubAppDeviceClient,
): GitHubOAuthTokenPair {
  if (record.token_type !== "bearer") {
    throw githubOAuthProtocolError(surface);
  }
  const scopes = normalizeGitHubScopes(record.scope, surface);
  const accessToken = readBoundedString(record.access_token, surface);
  const refreshToken = readBoundedString(record.refresh_token, surface);
  if (
    app
      ? scopes.length !== 0 ||
        !/^ghu_[A-Za-z0-9]+$/u.test(accessToken) ||
        !/^ghr_[A-Za-z0-9]+$/u.test(refreshToken)
      : !["repo", "workflow", "read:org", "gist"].every((scope) => scopes.includes(scope))
  ) {
    throw githubOAuthProtocolError(surface);
  }
  registerSecretValueForRedaction(accessToken);
  registerSecretValueForRedaction(refreshToken);
  return {
    accessToken,
    tokenType: "bearer",
    scopes,
    expiresInSeconds: readPositiveInteger(
      record.expires_in,
      surface,
      GITHUB_OAUTH_MAX_DURATION_SECONDS,
    ),
    refreshToken,
    refreshTokenExpiresInSeconds: readPositiveInteger(
      record.refresh_token_expires_in,
      surface,
      GITHUB_OAUTH_MAX_DURATION_SECONDS,
    ),
  };
}

function isGitHubOAuthErrorCode(value: unknown): value is GitHubOAuthErrorCode {
  return typeof value === "string" && GITHUB_OAUTH_ERROR_CODE_SET.has(value);
}

function parseGitHubOAuthError(
  record: Record<string, unknown>,
  surface: string,
): { code: GitHubOAuthErrorCode; intervalSeconds?: number } {
  const code = record.error;
  if (!isGitHubOAuthErrorCode(code)) {
    throw githubOAuthProtocolError(surface);
  }
  const intervalSeconds =
    record.interval === undefined
      ? undefined
      : readPositiveInteger(record.interval, surface, GITHUB_OAUTH_MAX_INTERVAL_SECONDS);
  return {
    code,
    ...(intervalSeconds !== undefined ? { intervalSeconds } : {}),
  };
}

function parseJsonObject(bytes: Buffer, surface: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw githubOAuthProtocolError(surface);
  }
  const record = asOptionalRecord(parsed);
  if (!record) {
    throw githubOAuthProtocolError(surface);
  }
  return record;
}

async function postGitHubOAuthForm(
  url: typeof GITHUB_OAUTH_DEVICE_CODE_URL | typeof GITHUB_OAUTH_ACCESS_TOKEN_URL,
  form: URLSearchParams,
  surface: string,
  options: GitHubOAuthRequestOptions,
): Promise<{ response: Response; body: Record<string, unknown> }> {
  const timeoutMs = resolveTimerTimeoutMs(options.timeoutMs, GITHUB_OAUTH_REQUEST_TIMEOUT_MS, 1);
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  let dispatched = false;
  let received = false;
  try {
    await options.assertCurrent?.();
    signal.throwIfAborted();
    dispatched = true;
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form,
      signal,
    });
    received = true;
    return { response, body: await readGitHubResponse(response, surface, timeoutMs) };
  } catch (error) {
    if (surface !== "token refresh") {
      throw error;
    }
    throw createOAuthRefreshError(
      "GitHub OAuth token refresh failed",
      dispatched
        ? {
            version: 1,
            phase: received ? "after-token-response" : "token-response",
            outcome: "unknown",
          }
        : {
            version: 1,
            phase: "before-dispatch",
            outcome: "not-attempted",
            recovery: { kind: "later", evidence: "dispatch-not-started" },
          },
    );
  }
}

async function readGitHubResponse(response: Response, surface: string, timeoutMs: number) {
  const bytes = await readResponseWithLimit(response, GITHUB_OAUTH_RESPONSE_MAX_BYTES, {
    chunkTimeoutMs: timeoutMs,
    timeoutMs,
    onOverflow: () => githubOAuthProtocolError(surface),
    onIdleTimeout: () => githubOAuthProtocolError(surface),
    onTimeout: () => githubOAuthProtocolError(surface),
  });
  return parseJsonObject(bytes, surface);
}

/** Public credentials use their fixed issuer; other issuers require an explicit endpoint. */
export async function verifyGitHubCredential(
  token: string,
  options: GitHubOAuthRequestOptions & { allowStale?: boolean } = {},
): Promise<GitHubCredentialVerificationResult> {
  registerSecretValueForRedaction(token);
  try {
    readBoundedString(token, "account");
    if (/\s/u.test(token)) {
      return { status: "unavailable" };
    }
    const apiBaseUrl = options.apiBaseUrl ?? resolveConfiguredGitHubApiBaseUrl();
    const key = createHash("sha256").update(`${apiBaseUrl}\0${token}`).digest("hex");
    const create = async (): Promise<GitHubCredentialVerificationResult> => {
      const timeoutMs = resolveTimerTimeoutMs(
        options.timeoutMs,
        GITHUB_OAUTH_REQUEST_TIMEOUT_MS,
        1,
      );
      const timeout = AbortSignal.timeout(timeoutMs);
      const response = await fetch(`${apiBaseUrl}/user`, {
        method: "GET",
        redirect: "error",
        headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}` },
        signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      });
      if (response.status !== 200) {
        void response.body?.cancel().catch(() => undefined);
        const rateLimited =
          response.status === 429 ||
          (response.status === 403 &&
            (response.headers.get("x-ratelimit-remaining") === "0" ||
              response.headers.has("retry-after")));
        return {
          status:
            response.status === 401 ? "unavailable" : rateLimited ? "rate_limited" : "unverified",
        };
      }
      const body = await readGitHubResponse(response, "account", timeoutMs);
      const accountId = readPositiveInteger(body.id, "account", Number.MAX_SAFE_INTEGER);
      const login = readBoundedString(body.login, "account", 100);
      const avatarUrl =
        body.avatar_url == null ? null : readBoundedString(body.avatar_url, "account");
      const scopes = normalizeGitHubScopes(response.headers.get("x-oauth-scopes") ?? "", "account");
      const result = {
        status: "available" as const,
        account: { accountId, login, avatarUrl },
        scopes,
      };
      Object.freeze(result.account);
      Object.freeze(result.scopes);
      Object.freeze(result);
      return result;
    };
    // Caller-owned deadlines cannot cancel another reader's shared verification.
    if (options.signal || options.timeoutMs !== undefined) {
      return await create();
    }
    const { value, stale } = await verifiedCredentials.read(key, create, {
      allowStale: options.allowStale === true,
    });
    return stale && value.status === "available" ? { ...value, stale: true } : value;
  } catch {
    // Network errors, response bodies, and abort reasons can contain credentials.
    return { status: "unverified" };
  }
}

function throwGitHubOAuthHttpError(response: Response, surface: string): never {
  throw new Error(`GitHub OAuth ${surface} request failed (HTTP ${response.status})`);
}

async function exchangeGitHubOAuthToken(
  form: Record<string, string>,
  surface: string,
  options: GitHubOAuthRequestOptions,
  app?: GitHubAppDeviceClient,
): Promise<
  | { tokens: GitHubOAuthTokenPair; error?: never }
  | {
      error: { code: GitHubOAuthErrorCode; intervalSeconds?: number; failure?: Error };
      tokens?: never;
    }
> {
  const { response, body } = await postGitHubOAuthForm(
    GITHUB_OAUTH_ACCESS_TOKEN_URL,
    new URLSearchParams({ client_id: app?.clientId ?? GITHUB_OAUTH_CLIENT_ID, ...form }),
    surface,
    options,
  );
  if (surface === "token refresh" && (!response.ok || body.error !== undefined)) {
    const failure = createOAuthRefreshResponseError(
      "GitHub OAuth token refresh",
      response.status,
      body,
    );
    if (body.access_token !== undefined || !isGitHubOAuthErrorCode(body.error)) {
      throw failure;
    }
    return { error: { ...parseGitHubOAuthError(body, surface), failure } };
  }
  if (body.error !== undefined && body.access_token !== undefined) {
    throw githubOAuthProtocolError(surface);
  }
  if (body.error !== undefined) {
    return { error: parseGitHubOAuthError(body, surface) };
  }
  if (!response.ok) {
    throwGitHubOAuthHttpError(response, surface);
  }
  try {
    return { tokens: parseGitHubOAuthTokenPair(body, surface, app) };
  } catch (error) {
    if (surface !== "token refresh") {
      throw error;
    }
    throw createOAuthRefreshError("GitHub OAuth token refresh response was invalid", {
      version: 1,
      phase: "after-token-response",
      outcome: "unknown",
    });
  }
}

export async function requestGitHubOAuthDeviceCode(
  options: GitHubOAuthRequestOptions = {},
  app?: GitHubAppDeviceClient,
): Promise<{
  deviceCode: string;
  userCode: string;
  verificationUri: typeof GITHUB_OAUTH_VERIFICATION_URL;
  expiresInSeconds: number;
  intervalSeconds: number;
}> {
  const { response, body } = await postGitHubOAuthForm(
    GITHUB_OAUTH_DEVICE_CODE_URL,
    new URLSearchParams({
      client_id: app?.clientId ?? GITHUB_OAUTH_CLIENT_ID,
      scope: app ? "offline_access" : GITHUB_OAUTH_SCOPE,
    }),
    "device authorization",
    options,
  );
  if (!response.ok) {
    throwGitHubOAuthHttpError(response, "device authorization");
  }
  const deviceCode = readBoundedString(body.device_code, "device authorization");
  const userCode = readBoundedString(body.user_code, "device authorization", 64);
  if (!/^[A-Za-z0-9_-]{40}$/u.test(deviceCode) || !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/u.test(userCode)) {
    throw githubOAuthProtocolError("device authorization");
  }
  if (body.verification_uri !== GITHUB_OAUTH_VERIFICATION_URL) {
    throw githubOAuthProtocolError("device authorization");
  }
  return {
    deviceCode,
    userCode,
    verificationUri: GITHUB_OAUTH_VERIFICATION_URL,
    expiresInSeconds: readPositiveInteger(
      body.expires_in,
      "device authorization",
      GITHUB_OAUTH_MAX_DURATION_SECONDS,
    ),
    intervalSeconds: readPositiveInteger(
      body.interval,
      "device authorization",
      GITHUB_OAUTH_MAX_INTERVAL_SECONDS,
    ),
  };
}

// Each call performs one poll. The lifecycle owner schedules the next attempt and
// applies GitHub's cumulative slow_down floor using the returned interval.
export async function pollGitHubOAuthDeviceToken(
  params: GitHubOAuthRequestOptions & { deviceCode: string },
  app?: GitHubAppDeviceClient,
): Promise<
  | { status: "authorized"; tokens: GitHubOAuthTokenPair }
  | { status: "authorization_pending" }
  | { status: "slow_down"; intervalSeconds?: number }
  | { status: "expired_token" }
  | { status: "access_denied" }
  | {
      status: "error";
      code: Exclude<
        GitHubOAuthErrorCode,
        "authorization_pending" | "slow_down" | "expired_token" | "access_denied"
      >;
    }
> {
  const deviceCode = readBoundedString(params.deviceCode, "device token");
  if (!/^[A-Za-z0-9_-]{40}$/u.test(deviceCode)) {
    throw githubOAuthProtocolError("device token");
  }
  const result = await exchangeGitHubOAuthToken(
    {
      device_code: deviceCode,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    },
    "device token",
    params,
    app,
  );
  if (result.error) {
    const { code, intervalSeconds } = result.error;
    switch (code) {
      case "authorization_pending":
      case "expired_token":
      case "access_denied":
        return { status: code };
      case "slow_down":
        return {
          status: code,
          ...(intervalSeconds !== undefined ? { intervalSeconds } : {}),
        };
      default:
        return { status: "error", code };
    }
  }
  return { status: "authorized", tokens: result.tokens };
}

export async function refreshGitHubOAuthToken(
  params: GitHubOAuthRequestOptions & { refreshToken: string },
  app?: GitHubAppDeviceClient,
): Promise<
  | { status: "refreshed"; tokens: GitHubOAuthTokenPair }
  | { status: "error"; code: GitHubOAuthErrorCode; failure?: Error }
> {
  const refreshToken = readBoundedString(params.refreshToken, "token refresh");
  // Device-flow refresh is a public-client exchange. Sending a bundled client
  // secret would not make it confidential and is not required by GitHub.
  const result = await exchangeGitHubOAuthToken(
    {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    },
    "token refresh",
    params,
    app,
  );
  if (result.error) {
    return { status: "error", code: result.error.code, failure: result.error.failure };
  }
  return { status: "refreshed", tokens: result.tokens };
}
