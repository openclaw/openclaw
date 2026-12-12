import { createHash } from "node:crypto";
import {
  MAX_TIMER_TIMEOUT_MS,
  positiveSecondsToSafeMilliseconds,
  resolveExpiresAtMsFromDurationMs,
} from "openclaw/plugin-sdk/number-runtime";
import type { ProviderAuthContext } from "openclaw/plugin-sdk/plugin-entry";
import {
  ProviderAuthFailure,
  providerAuthFailureFromOAuthError,
  type OAuthCredential,
} from "openclaw/plugin-sdk/provider-auth";
import { startProviderOAuthLoopbackCallbackServer } from "openclaw/plugin-sdk/provider-auth-runtime";
import { readResponseTextLimited } from "openclaw/plugin-sdk/provider-http";
import {
  createOAuthRefreshError,
  createOAuthRefreshResponseError,
  generateOAuthState,
  generatePKCE,
  oauthErrorHtml,
  throwIfOAuthLoginAborted,
} from "openclaw/plugin-sdk/provider-oauth-runtime";
import { parseRetryAfterHeaderSeconds } from "openclaw/plugin-sdk/retry-runtime";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import {
  asFiniteNumberInRange,
  asOptionalRecord,
  readNonBlankString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { sleep } from "openclaw/plugin-sdk/text-utility-runtime";
import {
  KILOCODE_OAUTH_CLIENT_ID,
  KILOCODE_OAUTH_DEVICE_URL,
  KILOCODE_OAUTH_ISSUER,
  KILOCODE_OAUTH_SCOPE,
  KILOCODE_OAUTH_TOKEN_URL,
} from "./oauth-registration.js";

export { KILOCODE_OAUTH_CLIENT_ID, KILOCODE_OAUTH_ISSUER };

const REVOKE_URL = "https://uts.kiloapps.io/revoke";
const AUTHORIZE_URL = "https://uts.kiloapps.io/authorize";
const DEVICE_VERIFICATION_URL = "https://uts.kiloapps.io/device";
const PROFILE_URL = "https://ai-gateway.kilo.ai/api/v1/profile";
const ACCOUNT_MANAGEMENT_URL = "https://uts.kiloapps.io/signin/apps";
const INFERENCE_SCOPE = "kilo-gateway:inference";
const PROFILE_SCOPE = "kilo-gateway:profile.read";
const GATEWAY_AUDIENCE = "kilo-gateway";
const RESOURCE = "https://ai-gateway.kilo.ai";
const REQUEST_TIMEOUT_MS = 10_000;
const LOOPBACK_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_BODY_BYTES = 64 * 1024;
const ALLOWED_HOSTS: Record<string, true> = {
  "uts.kiloapps.io": true,
  "ai-gateway.kilo.ai": true,
};
const APPROVED_GATEWAY_BASES: Record<string, true> = {
  "https://api.kilo.ai/api/gateway": true,
  "https://ai-gateway.kilo.ai/api/v1": true,
};
const LEGACY_GATEWAY_BASE_URL = "https://api.kilo.ai/api/gateway";
const OAUTH_GATEWAY_BASE_URL = "https://ai-gateway.kilo.ai/api/v1";
const ORG_HEADER = "x-kilocode-organizationid";
// UTS third-party refresh tokens are 32 random bytes, base64url without padding.
const UTS_REFRESH_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u;
const RETRY_WAIT_CAP_MS = 40_000;
const DEFAULT_RETRY_WAIT_MS = 5_000;

type AssertCurrent = () => void;

export type KilocodeOAuthLogin = {
  access: string;
  refresh: string;
  expires: number;
  refreshExpiresAt?: number;
  grantedScope: string;
  profileName: string;
  accountId?: string;
  email?: string;
  displayName?: string;
};

type TokenSet = {
  access: string;
  refresh: string;
  expires: number;
  refreshExpiresAt?: number;
  grantedScope: string;
  profileAccess?: string;
};

type Identity = {
  subject: string;
  organizationId: string;
  email?: string;
  displayName: string;
  profileName: string;
};

type HttpResult = {
  status: number;
  record: Record<string, unknown> | undefined;
  retryAfterMs: number;
  retryAfterSeconds?: number;
};

type LoopbackCallbackResult =
  | { type: "authorization_code"; code: string; state: string; parameters: URLSearchParams }
  | { type: "oauth_error"; error: string; errorDescription?: string };

type LoopbackServer = {
  redirectUrl: string;
  waitForCallback: () => Promise<LoopbackCallbackResult>;
  complete: (response: { body: string; contentType: string; status: number }) => Promise<void>;
  close: () => Promise<void>;
};

class LoopbackUnavailableError extends Error {}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function pendingAuthorizationHtml(message: string): string {
  const safe = escapeHtml(message);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>Authorization received</title></head><body><main><h1>Authorization received</h1><p>${safe}</p></main></body></html>`;
}

function shouldUseDeviceCode(ctx: ProviderAuthContext): boolean {
  return (
    ctx.isRemote || Boolean(ctx.prompter.deviceCode) || (!ctx.prompter.openUrl && !ctx.tryOpenUrl)
  );
}

function isUtsRefreshToken(value: string): boolean {
  return UTS_REFRESH_TOKEN_PATTERN.test(value);
}

export function formatKilocodeAccountId(subject: string, organizationId: string): string {
  return new URLSearchParams([
    ["sub", subject],
    ["org", organizationId],
  ]).toString();
}

export function parseKilocodeAccountId(
  accountId: string,
): { subject: string; organizationId: string; encoded: boolean } | undefined {
  if (!accountId.startsWith("sub=")) {
    return accountId ? { subject: accountId, organizationId: "", encoded: false } : undefined;
  }
  const params = new URLSearchParams(accountId);
  const subject = params.get("sub");
  if (!subject || params.getAll("sub").length !== 1 || params.getAll("org").length !== 1) {
    return undefined;
  }
  return { subject, organizationId: params.get("org") ?? "", encoded: true };
}

function profileDigest(subject: string, organizationId: string): string {
  return createHash("sha256").update(`${subject}\n${organizationId}`).digest("hex").slice(0, 32);
}

function decodeInferenceIdentity(
  access: string,
): { subject: string; organizationId: string } | undefined {
  const parts = access.split(".");
  if (parts.length !== 3 || !parts[1]) {
    return undefined;
  }
  try {
    const claims = asOptionalRecord(
      JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as unknown,
    );
    const subject = readNonBlankString(claims?.sub);
    if (!subject) {
      return undefined;
    }
    return { subject, organizationId: readNonBlankString(claims?.org) ?? "" };
  } catch {
    return undefined;
  }
}

function resolveRetryAfterSeconds(headers: Headers): number | undefined {
  const seconds = parseRetryAfterHeaderSeconds(headers.get("retry-after"));
  return seconds === undefined ? undefined : Math.ceil(seconds);
}

function resolveRetryAfterMs(headers: Headers): number {
  const seconds = resolveRetryAfterSeconds(headers);
  if (seconds === undefined) {
    return DEFAULT_RETRY_WAIT_MS;
  }
  return Math.min(seconds * 1000, RETRY_WAIT_CAP_MS);
}

function rateLimitedRefreshError(retryAfterSeconds: number): Error {
  return createOAuthRefreshError(
    `Kilo Gateway token refresh is rate limited. Wait ${retryAfterSeconds} seconds before retrying.`,
    {
      version: 1,
      phase: "token-response",
      outcome: "unchanged",
      recovery: { kind: "later", evidence: "documented-nonconsuming-rejection" },
      status: 429,
    },
  );
}

async function utsJsonRequest(params: {
  url: string;
  method: "GET" | "POST";
  form?: Record<string, string>;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  assertCurrent?: AssertCurrent;
  dispatched?: { value: boolean };
  auditContext: string;
}): Promise<HttpResult> {
  const url = URL.parse(params.url);
  if (!url || url.protocol !== "https:" || !ALLOWED_HOSTS[url.hostname]) {
    throw new Error("Kilo Gateway OAuth request targeted an unapproved host.");
  }
  params.assertCurrent?.();
  const { response, release } = await fetchWithSsrFGuard({
    url: url.href,
    init: {
      method: params.method,
      headers: {
        Accept: "application/json",
        ...(params.form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
        ...params.headers,
      },
      ...(params.form ? { body: new URLSearchParams(params.form) } : {}),
    },
    ...(params.signal ? { signal: params.signal } : {}),
    beforeRequest: () => {
      if (params.dispatched) {
        params.dispatched.value = true;
      }
      params.assertCurrent?.();
    },
    timeoutMs: REQUEST_TIMEOUT_MS,
    requireHttps: true,
    maxRedirects: 0,
    capture: false,
    policy: { hostnameAllowlist: [url.hostname] },
    auditContext: params.auditContext,
  });
  try {
    const text = await readResponseTextLimited(response, MAX_BODY_BYTES);
    params.assertCurrent?.();
    let payload: unknown;
    if (text.trim()) {
      try {
        payload = JSON.parse(text) as unknown;
      } catch {
        payload = undefined;
      }
    }
    const retryAfterSeconds = resolveRetryAfterSeconds(response.headers);
    return {
      status: response.status,
      record: asOptionalRecord(payload),
      retryAfterMs: resolveRetryAfterMs(response.headers),
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    };
  } finally {
    await release();
  }
}

function lifetimeExpiresAtMs(value: unknown): number | undefined {
  const lifetimeMs = positiveSecondsToSafeMilliseconds(value);
  if (lifetimeMs === undefined) {
    return undefined;
  }
  return resolveExpiresAtMsFromDurationMs(lifetimeMs, {
    bufferMs: Math.min(60_000, Math.floor(lifetimeMs / 2)),
  });
}

function selectBearer(
  record: Record<string, unknown>,
  scope: string,
): { access: string; expires: number } | undefined {
  const issued = record.issued_tokens;
  if (!Array.isArray(issued)) {
    return undefined;
  }
  const matches: Array<{ access: string; expires: number }> = [];
  for (const entry of issued) {
    const item = asOptionalRecord(entry);
    if (!item || item.scope !== scope || item.audience !== GATEWAY_AUDIENCE) {
      continue;
    }
    if (item.token_type !== "Bearer") {
      continue;
    }
    const access = readNonBlankString(item.access_token);
    const expires = lifetimeExpiresAtMs(item.expires_in);
    if (!access || expires === undefined) {
      throw new Error("Kilo Gateway OAuth returned invalid credentials. Sign in again.");
    }
    matches.push({ access, expires });
  }
  if (matches.length > 1) {
    throw new Error("Kilo Gateway OAuth returned duplicate credentials. Sign in again.");
  }
  return matches[0];
}

function parseTokenSet(record: Record<string, unknown>, previousRefresh?: string): TokenSet {
  const inference = selectBearer(record, INFERENCE_SCOPE);
  const profile = selectBearer(record, PROFILE_SCOPE);
  const refresh = readNonBlankString(record.refresh_token) ?? previousRefresh;
  if (!inference || !refresh || !isUtsRefreshToken(refresh)) {
    throw new Error("Kilo Gateway OAuth returned invalid credentials. Sign in again.");
  }
  if (previousRefresh !== undefined && refresh === previousRefresh) {
    throw new Error("Kilo Gateway OAuth did not rotate the refresh token. Sign in again.");
  }
  const refreshLifetimeMs = positiveSecondsToSafeMilliseconds(record.refresh_token_expires_in);
  const refreshExpiresAt =
    refreshLifetimeMs === undefined
      ? undefined
      : resolveExpiresAtMsFromDurationMs(refreshLifetimeMs);
  const granted = [
    ...(inference ? [INFERENCE_SCOPE] : []),
    ...(profile ? [PROFILE_SCOPE] : []),
  ].join(" ");
  return {
    access: inference.access,
    refresh,
    expires: inference.expires,
    ...(refreshExpiresAt !== undefined ? { refreshExpiresAt } : {}),
    grantedScope: granted,
    ...(profile ? { profileAccess: profile.access } : {}),
  };
}

async function fetchProfileIdentity(params: {
  profileAccess?: string;
  signal?: AbortSignal;
  assertCurrent?: AssertCurrent;
}): Promise<Identity | undefined> {
  const profileAccess = params.profileAccess;
  if (!profileAccess) {
    return undefined;
  }
  try {
    const result = await utsJsonRequest({
      url: PROFILE_URL,
      method: "GET",
      headers: { Authorization: `Bearer ${profileAccess}` },
      signal: params.signal,
      assertCurrent: params.assertCurrent,
      auditContext: "kilocode.oauth.profile",
    });
    params.assertCurrent?.();
    if (result.status < 200 || result.status >= 300 || !result.record) {
      return undefined;
    }
    const account = asOptionalRecord(result.record.account);
    const accountId = readNonBlankString(account?.id);
    if (!account || !accountId) {
      return undefined;
    }
    const name = account.name === null ? undefined : readNonBlankString(account.name);
    if (account.name !== null && account.name !== undefined && name === undefined) {
      return undefined;
    }
    const email = account.email === null ? undefined : readNonBlankString(account.email);
    if (account.email !== null && account.email !== undefined && email === undefined) {
      return undefined;
    }
    let organizationName: string | undefined;
    let organizationId = "";
    const organization = result.record.organization;
    if (organization !== null && organization !== undefined) {
      const org = asOptionalRecord(organization);
      const orgId = readNonBlankString(org?.id);
      const orgName = readNonBlankString(org?.name);
      if (!org || !orgId || !orgName) {
        return undefined;
      }
      organizationId = orgId;
      organizationName = orgName;
    }
    const label = name ?? email ?? "Kilo account";
    const digest = profileDigest(accountId, organizationId);
    return {
      subject: accountId,
      organizationId,
      ...(email ? { email } : {}),
      displayName: `${label} (${organizationName ?? "Personal"})`,
      profileName: digest,
    };
  } catch {
    params.assertCurrent?.();
    return undefined;
  }
}

async function finishLogin(
  tokens: TokenSet,
  ctx: ProviderAuthContext,
  assertCurrent: AssertCurrent,
): Promise<KilocodeOAuthLogin> {
  const identity = await fetchProfileIdentity({
    profileAccess: tokens.profileAccess,
    signal: ctx.signal,
    assertCurrent,
  });
  assertCurrent();
  const { profileAccess: _profileAccess, ...rest } = tokens;
  if (identity) {
    return {
      ...rest,
      profileName: identity.profileName,
      accountId: formatKilocodeAccountId(identity.subject, identity.organizationId),
      ...(identity.email ? { email: identity.email } : {}),
      ...(identity.displayName ? { displayName: identity.displayName } : {}),
    };
  }
  const jwtIdentity = decodeInferenceIdentity(tokens.access);
  if (jwtIdentity) {
    const profileName = profileDigest(jwtIdentity.subject, jwtIdentity.organizationId);
    return {
      ...rest,
      profileName,
      accountId: formatKilocodeAccountId(jwtIdentity.subject, jwtIdentity.organizationId),
    };
  }
  throw new Error(
    "Kilo Gateway sign-in did not return a readable account identity. Sign in again.",
  );
}

async function postTokenForm(params: {
  form: Record<string, string>;
  signal?: AbortSignal;
  assertCurrent?: AssertCurrent;
  dispatched?: { value: boolean };
}): Promise<HttpResult> {
  return await utsJsonRequest({
    url: KILOCODE_OAUTH_TOKEN_URL,
    method: "POST",
    form: { client_id: KILOCODE_OAUTH_CLIENT_ID, ...params.form },
    signal: params.signal,
    assertCurrent: params.assertCurrent,
    dispatched: params.dispatched,
    auditContext: "kilocode.oauth.token",
  });
}

async function loginLoopback(
  ctx: ProviderAuthContext,
  assertCurrent: AssertCurrent,
): Promise<KilocodeOAuthLogin> {
  assertCurrent();
  throwIfOAuthLoginAborted(ctx.signal);
  const { verifier, challenge } = await generatePKCE();
  const state = generateOAuthState();
  let server: LoopbackServer;
  try {
    server = await startProviderOAuthLoopbackCallbackServer({
      redirectUrl: "http://127.0.0.1:0/callback",
      expectedState: state,
      bindOnlyHostname: "127.0.0.1",
      timeoutMs: LOOPBACK_TIMEOUT_MS,
      signal: ctx.signal,
      deferResponse: true,
      renderSuccess: () => ({
        body: pendingAuthorizationHtml(
          "Return to OpenClaw while it finishes connecting your account.",
        ),
        contentType: "text/html; charset=utf-8",
      }),
      renderError: (message) => ({
        body: oauthErrorHtml(message),
        contentType: "text/html; charset=utf-8",
      }),
    });
  } catch (cause) {
    assertCurrent();
    throwIfOAuthLoginAborted(ctx.signal);
    throw new LoopbackUnavailableError("Kilo Gateway loopback callback listener unavailable.", {
      cause,
    });
  }
  const redirectUrl = server.redirectUrl;
  const authorize = new URL(AUTHORIZE_URL);
  for (const [key, value] of Object.entries({
    response_type: "code",
    client_id: KILOCODE_OAUTH_CLIENT_ID,
    redirect_uri: redirectUrl,
    scope: KILOCODE_OAUTH_SCOPE,
    resource: RESOURCE,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
  })) {
    authorize.searchParams.set(key, value);
  }
  const authorizeUrl = authorize.toString();
  const progress = ctx.prompter.progress("Waiting for Kilo Gateway sign-in…");
  let completed = false;
  const completeWith = async (body: string, status: number) => {
    try {
      await server.complete({ body, contentType: "text/html; charset=utf-8", status });
    } catch {
      // The browser socket may already be gone; the sign-in outcome stands.
    }
  };
  try {
    assertCurrent();
    await ctx.prompter.note(
      `Open ${authorizeUrl} to sign in to Kilo Gateway.`,
      "Kilo Gateway sign-in",
    );
    assertCurrent();
    try {
      if (!ctx.prompter.openUrl && ctx.tryOpenUrl) {
        const opened = await ctx.tryOpenUrl(authorizeUrl);
        if (!opened) {
          assertCurrent();
          throw new LoopbackUnavailableError(
            "Kilo Gateway browser could not be opened for sign-in.",
          );
        }
      } else {
        await ctx.openUrl(authorizeUrl);
      }
    } catch (cause) {
      if (cause instanceof LoopbackUnavailableError) {
        throw cause;
      }
      assertCurrent();
      if (!ctx.prompter.openUrl) {
        throw new LoopbackUnavailableError(
          "Kilo Gateway browser could not be opened for sign-in.",
          { cause },
        );
      }
      // A hosted UI owns opening the URL; the displayed URL remains usable.
    }
    assertCurrent();
    const result = await server.waitForCallback();
    assertCurrent();
    if (result.type !== "authorization_code") {
      await completeWith(oauthErrorHtml("Kilo Gateway sign-in was not completed."), 400);
      throw providerAuthFailureFromOAuthError(result.error);
    }
    const issuers = result.parameters.getAll("iss");
    if (issuers.length !== 1 || issuers[0] !== KILOCODE_OAUTH_ISSUER) {
      await completeWith(oauthErrorHtml("Kilo Gateway sign-in was not completed."), 400);
      throw new Error("Kilo Gateway sign-in callback did not match this sign-in. Sign in again.");
    }
    let tokens: TokenSet;
    try {
      const exchanged = await postTokenForm({
        form: {
          grant_type: "authorization_code",
          code: result.code,
          redirect_uri: redirectUrl,
          code_verifier: verifier,
        },
        signal: ctx.signal,
        assertCurrent,
      });
      assertCurrent();
      if (exchanged.status < 200 || exchanged.status >= 300 || !exchanged.record) {
        throw new Error("Kilo Gateway sign-in was rejected. Sign in again.");
      }
      tokens = parseTokenSet(exchanged.record);
    } catch (cause) {
      assertCurrent();
      await completeWith(oauthErrorHtml("Kilo Gateway sign-in was not completed."), 400);
      if (cause instanceof Error && cause.message.startsWith("Kilo Gateway OAuth returned")) {
        throw cause;
      }
      throw new Error("Kilo Gateway sign-in was rejected. Sign in again.", { cause });
    }
    let login: KilocodeOAuthLogin;
    try {
      login = await finishLogin(tokens, ctx, assertCurrent);
    } catch (cause) {
      assertCurrent();
      await completeWith(oauthErrorHtml("Kilo Gateway sign-in was not completed."), 400);
      throw cause;
    }
    await completeWith(
      pendingAuthorizationHtml("Return to OpenClaw to finish connecting your account."),
      200,
    );
    completed = true;
    return login;
  } finally {
    progress.stop(
      completed ? "Kilo Gateway authorization received" : "Kilo Gateway sign-in stopped",
    );
    await server.close();
  }
}

type DevicePollResult =
  | { kind: "issued"; tokens: TokenSet }
  | { kind: "pending" }
  | { kind: "slow_down" }
  | { kind: "terminal"; error: Error };

async function pollDeviceCode(params: {
  deviceCode: string;
  signal?: AbortSignal;
  assertCurrent: AssertCurrent;
}): Promise<DevicePollResult> {
  let result: HttpResult;
  try {
    result = await postTokenForm({
      form: {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: params.deviceCode,
      },
      signal: params.signal,
      assertCurrent: params.assertCurrent,
    });
  } catch (cause) {
    try {
      params.assertCurrent();
    } catch (error) {
      return { kind: "terminal", error: error instanceof Error ? error : new Error(String(error)) };
    }
    return {
      kind: "terminal",
      error: new Error("Kilo Gateway sign-in response was lost. Sign in again.", { cause }),
    };
  }
  params.assertCurrent();
  if (result.status >= 200 && result.status < 300) {
    if (!result.record) {
      return {
        kind: "terminal",
        error: new Error("Kilo Gateway OAuth returned invalid credentials. Sign in again."),
      };
    }
    try {
      return { kind: "issued", tokens: parseTokenSet(result.record) };
    } catch (error) {
      return {
        kind: "terminal",
        error: error instanceof Error ? error : new Error("Kilo Gateway sign-in failed."),
      };
    }
  }
  if (result.status === 429) {
    const providerDetail =
      result.retryAfterSeconds !== undefined
        ? `Kilo Gateway sign-in was rate limited (HTTP 429). Wait ${result.retryAfterSeconds} seconds, then sign in again.`
        : "Kilo Gateway sign-in was rate limited (HTTP 429). Wait a moment, then sign in again.";
    return {
      kind: "terminal",
      error: new ProviderAuthFailure("rate_limited", {
        providerDetail,
        ...(result.retryAfterSeconds !== undefined
          ? { retryAfterMs: result.retryAfterSeconds * 1000 }
          : {}),
      }),
    };
  }
  if (result.status >= 500 && result.status < 600) {
    return { kind: "terminal", error: new ProviderAuthFailure("provider_unavailable") };
  }
  const code = readNonBlankString(result.record?.error);
  switch (code) {
    case "authorization_pending":
      return { kind: "pending" };
    case "slow_down":
      return { kind: "slow_down" };
    case "access_denied":
      return {
        kind: "terminal",
        error: new ProviderAuthFailure("device_code_denied"),
      };
    case "expired_token":
      return {
        kind: "terminal",
        error: new ProviderAuthFailure("device_code_expired"),
      };
    case "temporarily_unavailable":
    case "server_error":
      return { kind: "terminal", error: new ProviderAuthFailure("provider_unavailable") };
    default:
      return { kind: "terminal", error: new ProviderAuthFailure("grant_rejected") };
  }
}

async function loginDeviceCode(
  ctx: ProviderAuthContext,
  assertCurrent: AssertCurrent,
): Promise<KilocodeOAuthLogin> {
  assertCurrent();
  let issued: HttpResult;
  try {
    issued = await utsJsonRequest({
      url: KILOCODE_OAUTH_DEVICE_URL,
      method: "POST",
      form: { client_id: KILOCODE_OAUTH_CLIENT_ID, scope: KILOCODE_OAUTH_SCOPE },
      signal: ctx.signal,
      assertCurrent,
      auditContext: "kilocode.oauth.device_authorization",
    });
  } catch (cause) {
    assertCurrent();
    throw new ProviderAuthFailure("network", { cause });
  }
  assertCurrent();
  if (issued.status === 429) {
    const providerDetail =
      issued.retryAfterSeconds !== undefined
        ? `Kilo Gateway sign-in was rate limited (HTTP 429). Wait ${issued.retryAfterSeconds} seconds, then request a fresh code to sign in again.`
        : "Kilo Gateway sign-in was rate limited (HTTP 429). Wait a moment, then request a fresh code to sign in again.";
    throw new ProviderAuthFailure("rate_limited", {
      providerDetail,
      ...(issued.retryAfterSeconds !== undefined
        ? { retryAfterMs: issued.retryAfterSeconds * 1000 }
        : {}),
    });
  }
  const record = issued.record;
  const lifetimeMs =
    issued.status >= 200 && issued.status < 300
      ? positiveSecondsToSafeMilliseconds(record?.expires_in)
      : undefined;
  const expiresAt = lifetimeMs === undefined ? undefined : Date.now() + lifetimeMs;
  const intervalSeconds =
    record?.interval === undefined
      ? 5
      : asFiniteNumberInRange(record.interval, {
          min: Number.MIN_VALUE,
          max: MAX_TIMER_TIMEOUT_MS / 1000,
        });
  const pollMs = intervalSeconds === undefined ? undefined : Math.ceil(intervalSeconds * 1000);
  const deviceCode = readNonBlankString(record?.device_code);
  const userCode = readNonBlankString(record?.user_code);
  const verificationUri = readNonBlankString(record?.verification_uri);
  if (
    issued.status < 200 ||
    issued.status >= 300 ||
    !record ||
    !deviceCode ||
    !userCode ||
    verificationUri !== DEVICE_VERIFICATION_URL ||
    expiresAt === undefined ||
    pollMs === undefined ||
    pollMs > MAX_TIMER_TIMEOUT_MS
  ) {
    const oauthError = readNonBlankString(record?.error);
    if (
      oauthError === "invalid_client" ||
      oauthError === "invalid_request" ||
      oauthError === "invalid_scope"
    ) {
      throw providerAuthFailureFromOAuthError(oauthError);
    }
    throw new ProviderAuthFailure("provider_unavailable");
  }
  if (ctx.prompter.deviceCode) {
    try {
      await ctx.openUrl(verificationUri);
    } catch {
      // The displayed URL remains usable when this host cannot launch a browser.
    }
    assertCurrent();
    await ctx.prompter.deviceCode({
      title: "Kilo Gateway sign-in",
      code: userCode,
      expiresInMinutes: Math.max(1, Math.ceil((expiresAt - Date.now()) / 60_000)),
      message: `Open ${verificationUri} and enter this one-time code to sign in to Kilo Gateway.`,
    });
  } else {
    await ctx.prompter.note(
      `Open ${verificationUri} and enter code ${userCode} to sign in to Kilo Gateway.`,
      "Kilo Gateway sign-in",
    );
  }
  assertCurrent();
  if (!ctx.isRemote && !ctx.prompter.deviceCode) {
    try {
      await ctx.openUrl(verificationUri);
    } catch {
      // The displayed URL remains usable when this host cannot launch a browser.
    }
    assertCurrent();
  }
  const progress = ctx.prompter.progress("Waiting for Kilo Gateway approval…");
  let completed = false;
  try {
    let intervalMs = pollMs;
    while (Date.now() < expiresAt) {
      await sleep(Math.min(intervalMs, expiresAt - Date.now()), ctx.signal);
      assertCurrent();
      if (Date.now() >= expiresAt) {
        break;
      }
      const poll = await pollDeviceCode({
        deviceCode,
        signal: ctx.signal,
        assertCurrent,
      });
      assertCurrent();
      switch (poll.kind) {
        case "issued": {
          const login = await finishLogin(poll.tokens, ctx, assertCurrent);
          completed = true;
          return login;
        }
        case "pending":
          break;
        case "slow_down":
          intervalMs = Math.min(intervalMs + 5_000, MAX_TIMER_TIMEOUT_MS);
          break;
        case "terminal":
          throw poll.error;
      }
    }
    throw new ProviderAuthFailure("device_code_expired");
  } finally {
    progress.stop(
      completed ? "Kilo Gateway authorization received" : "Kilo Gateway sign-in stopped",
    );
  }
}

export async function loginKilocodeOAuth(ctx: ProviderAuthContext): Promise<KilocodeOAuthLogin> {
  const assertCurrent: AssertCurrent = () => {
    throwIfOAuthLoginAborted(ctx.signal);
    ctx.assertCurrent?.();
  };
  assertCurrent();
  if (shouldUseDeviceCode(ctx)) {
    return await loginDeviceCode(ctx, assertCurrent);
  }
  try {
    return await loginLoopback(ctx, assertCurrent);
  } catch (error) {
    if (error instanceof LoopbackUnavailableError) {
      assertCurrent();
      return await loginDeviceCode(ctx, assertCurrent);
    }
    throw error;
  }
}

const REFRESH_COOLDOWNS_SYMBOL = Symbol.for("openclaw.kilocode.refreshCooldowns");
const MAX_REFRESH_COOLDOWNS = 64;

function getRefreshCooldowns(): Map<string, number> {
  const holder = globalThis as Record<PropertyKey, unknown>;
  let map = holder[REFRESH_COOLDOWNS_SYMBOL];
  if (!(map instanceof Map)) {
    map = new Map<string, number>();
    holder[REFRESH_COOLDOWNS_SYMBOL] = map;
  }
  return map as Map<string, number>;
}

function hashRefreshToken(refreshToken: string): string {
  return createHash("sha256").update(refreshToken).digest("hex");
}

function readActiveRefreshCooldownSeconds(tokenHash: string, now = Date.now()): number | undefined {
  const cooldowns = getRefreshCooldowns();
  const until = cooldowns.get(tokenHash);
  if (until === undefined) {
    return undefined;
  }
  if (until <= now) {
    cooldowns.delete(tokenHash);
    return undefined;
  }
  return Math.max(1, Math.ceil((until - now) / 1_000));
}

function recordRefreshCooldown(tokenHash: string, retryAfterMs: number, now = Date.now()): void {
  if (!Number.isFinite(retryAfterMs) || retryAfterMs <= 0) {
    return;
  }
  const cooldowns = getRefreshCooldowns();
  for (const [key, expiresAt] of cooldowns) {
    if (expiresAt <= now) {
      cooldowns.delete(key);
    }
  }
  cooldowns.delete(tokenHash);
  cooldowns.set(tokenHash, now + retryAfterMs);
  while (cooldowns.size > MAX_REFRESH_COOLDOWNS) {
    const oldest = cooldowns.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    cooldowns.delete(oldest);
  }
}

function assertStoredRegistration(credential: OAuthCredential): void {
  if (
    credential.clientId !== KILOCODE_OAUTH_CLIENT_ID ||
    (credential.issuer !== undefined && credential.issuer !== KILOCODE_OAUTH_ISSUER) ||
    (credential.tokenEndpoint !== undefined &&
      credential.tokenEndpoint !== KILOCODE_OAUTH_TOKEN_URL)
  ) {
    throw createOAuthRefreshError("Kilo Gateway sign-in is no longer valid. Sign in again.", {
      version: 1,
      phase: "before-dispatch",
      outcome: "rejected",
      reason: "invalid_client",
    });
  }
  if (!isUtsRefreshToken(credential.refresh)) {
    throw createOAuthRefreshError("Kilo Gateway refresh token is missing. Sign in again.", {
      version: 1,
      phase: "before-dispatch",
      outcome: "rejected",
      reason: "invalid_grant",
    });
  }
}

export async function refreshKilocodeOAuthCredential(
  credential: OAuthCredential,
): Promise<OAuthCredential> {
  assertStoredRegistration(credential);
  const tokenHash = hashRefreshToken(credential.refresh);
  const activeCooldownSeconds = readActiveRefreshCooldownSeconds(tokenHash);
  if (activeCooldownSeconds !== undefined) {
    throw createOAuthRefreshError(
      `Kilo Gateway token refresh is rate limited. Wait ${activeCooldownSeconds} seconds before retrying.`,
      {
        version: 1,
        phase: "before-dispatch",
        outcome: "not-attempted",
        recovery: { kind: "later", evidence: "dispatch-not-started" },
        status: 429,
      },
    );
  }
  const dispatch = async (dispatched: { value: boolean }): Promise<HttpResult> => {
    try {
      return await postTokenForm({
        form: { grant_type: "refresh_token", refresh_token: credential.refresh },
        dispatched,
      });
    } catch (cause) {
      if (!dispatched.value) {
        throw createOAuthRefreshError(
          "Kilo Gateway token refresh was not attempted.",
          {
            version: 1,
            phase: "before-dispatch",
            outcome: "not-attempted",
            recovery: { kind: "later", evidence: "dispatch-not-started" },
          },
          { cause },
        );
      }
      throw createOAuthRefreshError(
        "Kilo Gateway token refresh response was lost. Sign in again.",
        {
          version: 1,
          phase: "token-response",
          outcome: "unknown",
        },
        { cause },
      );
    }
  };
  const parseRefreshed = (result: HttpResult): OAuthCredential => {
    if (!result.record) {
      throw createOAuthRefreshError(
        "Kilo Gateway token refresh returned invalid credentials. Sign in again.",
        { version: 1, phase: "after-token-response", outcome: "unknown", status: result.status },
      );
    }
    try {
      const tokens = parseTokenSet(result.record, credential.refresh);
      const jwtIdentity = decodeInferenceIdentity(tokens.access);
      let accountId = credential.accountId;
      if (credential.accountId !== undefined) {
        const stored = parseKilocodeAccountId(credential.accountId);
        if (
          stored?.encoded !== true ||
          (jwtIdentity !== undefined &&
            (stored.subject !== jwtIdentity.subject ||
              stored.organizationId !== jwtIdentity.organizationId))
        ) {
          throw new Error(
            "Kilo Gateway token refresh returned a different account. Sign in again.",
          );
        }
      } else if (jwtIdentity) {
        accountId = formatKilocodeAccountId(jwtIdentity.subject, jwtIdentity.organizationId);
      }
      return {
        ...credential,
        ...(accountId !== undefined ? { accountId } : {}),
        access: tokens.access,
        refresh: tokens.refresh,
        expires: tokens.expires,
        ...(tokens.refreshExpiresAt !== undefined
          ? { refreshExpiresAt: tokens.refreshExpiresAt }
          : {}),
        grantedScope: tokens.grantedScope,
      };
    } catch (cause) {
      throw createOAuthRefreshError(
        "Kilo Gateway token refresh returned invalid credentials. Sign in again.",
        { version: 1, phase: "after-token-response", outcome: "unknown", status: result.status },
        { cause },
      );
    }
  };
  const classifyFailure = (result: HttpResult): Error => {
    if (result.status === 503) {
      return createOAuthRefreshError("Kilo Gateway token refresh failed (503). Sign in again.", {
        version: 1,
        phase: "token-response",
        outcome: "unknown",
        status: 503,
      });
    }
    return createOAuthRefreshResponseError(
      "Kilo Gateway token refresh",
      result.status,
      result.record ?? {},
    );
  };
  const firstDispatch = { value: false };
  const first = await dispatch(firstDispatch);
  if (first.status >= 200 && first.status < 300) {
    getRefreshCooldowns().delete(tokenHash);
    return parseRefreshed(first);
  }
  if (
    first.status === 429 &&
    readNonBlankString(first.record?.error) === "temporarily_unavailable"
  ) {
    if (
      first.retryAfterSeconds !== undefined &&
      first.retryAfterSeconds * 1000 > RETRY_WAIT_CAP_MS
    ) {
      recordRefreshCooldown(tokenHash, first.retryAfterSeconds * 1_000);
      throw rateLimitedRefreshError(first.retryAfterSeconds);
    }
    await sleep(first.retryAfterMs);
    const secondDispatch = { value: false };
    const second = await dispatch(secondDispatch);
    if (second.status >= 200 && second.status < 300) {
      getRefreshCooldowns().delete(tokenHash);
      return parseRefreshed(second);
    }
    if (
      second.status === 429 &&
      readNonBlankString(second.record?.error) === "temporarily_unavailable"
    ) {
      if (
        second.retryAfterSeconds !== undefined &&
        second.retryAfterSeconds * 1000 > RETRY_WAIT_CAP_MS
      ) {
        recordRefreshCooldown(tokenHash, second.retryAfterSeconds * 1_000);
        throw rateLimitedRefreshError(second.retryAfterSeconds);
      }
      await sleep(second.retryAfterMs);
      throw createOAuthRefreshError("Kilo Gateway token refresh is temporarily unavailable.", {
        version: 1,
        phase: "token-response",
        outcome: "unchanged",
        recovery: { kind: "later", evidence: "documented-nonconsuming-rejection" },
        status: 429,
      });
    }
    throw classifyFailure(second);
  }
  throw classifyFailure(first);
}

export async function revokeKilocodeOAuth(ctx: {
  profileId: string;
  credential: OAuthCredential;
  signal: AbortSignal;
}): Promise<void> {
  const refresh = ctx.credential.refresh;
  const unavailable = () =>
    new Error(
      `Kilo Gateway sign-in could not be revoked here because the saved refresh token is unavailable. Wait for sign-in refresh to settle and try again, or withdraw consent at ${ACCOUNT_MANAGEMENT_URL}.`,
    );
  if (
    !refresh ||
    JWT_SHAPE.test(refresh) ||
    !isUtsRefreshToken(refresh) ||
    ctx.credential.clientId !== KILOCODE_OAUTH_CLIENT_ID
  ) {
    throw unavailable();
  }
  if (ctx.signal.aborted) {
    throw unavailable();
  }
  let result: HttpResult;
  try {
    result = await utsJsonRequest({
      url: REVOKE_URL,
      method: "POST",
      form: { token: refresh, client_id: KILOCODE_OAUTH_CLIENT_ID },
      signal: ctx.signal,
      auditContext: "kilocode.oauth.revoke",
    });
  } catch (cause) {
    throw new Error(
      `Kilo Gateway sign-in could not be revoked. Try again, or withdraw consent at ${ACCOUNT_MANAGEMENT_URL}.`,
      { cause },
    );
  }
  if (result.status !== 200) {
    throw new Error(
      `Kilo Gateway sign-in could not be revoked (HTTP ${result.status}). Try again, or withdraw consent at ${ACCOUNT_MANAGEMENT_URL}.`,
    );
  }
}

export function assertKilocodeOAuthGatewayBase(baseUrl: string | undefined): string | undefined {
  if (baseUrl === undefined) {
    return undefined;
  }
  const url = URL.parse(baseUrl);
  if (
    !url ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.port !== "" && url.port !== "443")
  ) {
    throw new Error(
      "Kilo Gateway OAuth sign-in only allows approved Kilo Gateway base URLs. Remove the custom baseUrl override (or use https://ai-gateway.kilo.ai/api/v1), or switch back to API-key authentication (kilocode-api-key).",
    );
  }
  const normalized = `${url.protocol}//${url.hostname}${url.pathname.replace(/\/+$/u, "")}`;
  if (!APPROVED_GATEWAY_BASES[normalized]) {
    throw new Error(
      "Kilo Gateway OAuth sign-in only allows approved Kilo Gateway base URLs. Remove the custom baseUrl override (or use https://ai-gateway.kilo.ai/api/v1), or switch back to API-key authentication (kilocode-api-key).",
    );
  }
  return normalized;
}

export async function prepareKilocodeRuntimeAuth(ctx: {
  apiKey: string;
  authMode: string;
  model: { baseUrl?: string; headers?: Record<string, unknown> };
}): Promise<
  | {
      apiKey: string;
      baseUrl?: string;
      request?: { headers: Record<string, string | null> };
    }
  | undefined
> {
  if (ctx.authMode !== "oauth") {
    return undefined;
  }
  const headers = ctx.model.headers;
  if (headers && Object.keys(headers).some((name) => name.trim().toLowerCase() === ORG_HEADER)) {
    throw new Error(
      "Kilo Gateway OAuth sign-in does not allow an X-KiloCode-OrganizationId header. Remove the X-KiloCode-OrganizationId header (Kilo OAuth binds the organization during sign-in), or switch to API-key authentication (kilocode-api-key).",
    );
  }
  if (ctx.model.baseUrl === undefined) {
    throw new Error(
      "Kilo Gateway OAuth sign-in requires an approved Kilo Gateway base URL; refusing to route the OAuth bearer to an unknown base URL. Remove the custom baseUrl override (or use https://ai-gateway.kilo.ai/api/v1), or switch back to API-key authentication (kilocode-api-key).",
    );
  }
  const normalizedBaseUrl = assertKilocodeOAuthGatewayBase(ctx.model.baseUrl);
  return normalizedBaseUrl === LEGACY_GATEWAY_BASE_URL
    ? { apiKey: ctx.apiKey, baseUrl: OAUTH_GATEWAY_BASE_URL }
    : undefined;
}
