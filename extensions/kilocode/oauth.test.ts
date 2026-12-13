import { createHash } from "node:crypto";
import type {
  ProviderAuthContext,
  ProviderPrepareRuntimeAuthContextV2,
} from "openclaw/plugin-sdk/plugin-entry";
import { registerSingleProviderPlugin } from "openclaw/plugin-sdk/plugin-test-runtime";
import { ProviderAuthFailure, type OAuthCredential } from "openclaw/plugin-sdk/provider-auth";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "./index.js";
import {
  formatKilocodeAccountId,
  loginKilocodeOAuth,
  parseKilocodeAccountId,
  prepareKilocodeRuntimeAuth,
  refreshKilocodeOAuthCredential,
  revokeKilocodeOAuth,
} from "./oauth.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import { buildKilocodeProvider } from "./provider-catalog.js";
import { KILOCODE_DEFAULT_MODEL_ID } from "./provider-models.js";

const { guardedFetch } = vi.hoisted(() => ({ guardedFetch: vi.fn() }));
vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>()),
  fetchWithSsrFGuard: guardedFetch,
}));

const CLIENT_ID = "https://uts.kiloapps.io/oauth/clients/openclaw";
const ISSUER = "https://uts.kiloapps.io";
const REFRESH_1 = "a".repeat(43);
const REFRESH_2 = "b".repeat(43);
const REFRESH_3 = "c".repeat(43);
const FENCE_REFRESH = `openclaw-oauth-refresh-fence:v1:${"0".repeat(32)}:failed:refresh:${"d".repeat(64)}`;
const FENCE_ACCESS = `openclaw-oauth-refresh-fence:v1:${"0".repeat(32)}:failed:access:${"e".repeat(64)}`;
const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature";
const CATALOG_MODEL_ROW = buildKilocodeProvider().models[0]!;
const DEVICE_PAYLOAD = {
  device_code: "d".repeat(43),
  user_code: "ABCD-EFGH",
  verification_uri: "https://uts.kiloapps.io/device",
  verification_uri_complete: "https://uts.kiloapps.io/device#user_code=ABCD-EFGH",
  expires_in: 600,
  interval: 0.1,
};

function jwtAccessToken(claims: Record<string, unknown>) {
  const encode = (value: Record<string, unknown>) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "HS256", typ: "JWT" })}.${encode(claims)}.signature`;
}

const release = vi.fn(async () => {});
const requestAt = (index: number) => guardedFetch.mock.calls[index]![0];
const formAt = (index: number) =>
  Object.fromEntries(new URLSearchParams(String(requestAt(index).init.body)));
const headersAt = (index: number) => requestAt(index).init.headers as Record<string, string>;

function reply(payload: unknown, status = 200, headers?: Record<string, string>) {
  guardedFetch.mockResolvedValueOnce({
    response: new Response(payload === null ? null : JSON.stringify(payload), {
      status,
      headers: { "Content-Type": "application/json", ...headers },
    }),
    release,
  });
}

function issuedTokens(overrides: Record<string, unknown> = {}) {
  return {
    access_token: "top-level-access-must-not-win",
    token_type: "Bearer",
    expires_in: 9999,
    scope: "kilo-gateway:inference",
    issued_tokens: [
      {
        access_token: "inference-access",
        token_type: "Bearer",
        expires_in: 600,
        audience: "kilo-gateway",
        scope: "kilo-gateway:inference",
      },
      {
        access_token: "profile-access",
        token_type: "Bearer",
        expires_in: 600,
        audience: "kilo-gateway",
        scope: "kilo-gateway:profile.read",
      },
    ],
    refresh_token: REFRESH_1,
    refresh_token_expires_in: 2_592_000,
    ...overrides,
  };
}

function profilePayload(overrides: Record<string, unknown> = {}) {
  return {
    account: { id: "account-123", name: "Ada Lovelace", email: "ada@example.com" },
    organization: { id: "org-456", name: "Acme" },
    balance: { credits: 12.5, isDepleted: false },
    ...overrides,
  };
}

function storedCredential(overrides: Partial<OAuthCredential> = {}): OAuthCredential {
  return {
    type: "oauth",
    provider: "kilocode",
    access: "stale-access",
    refresh: REFRESH_1,
    expires: 1,
    clientId: CLIENT_ID,
    issuer: ISSUER,
    tokenEndpoint: "https://uts.kiloapps.io/token",
    deviceAuthorizationEndpoint: "https://uts.kiloapps.io/device_authorization",
    authorizationScope: "kilo-gateway:inference kilo-gateway:profile.read",
    grantedScope: "kilo-gateway:inference kilo-gateway:profile.read",
    accountId: formatKilocodeAccountId("account-123", "org-456"),
    email: "ada@example.com",
    displayName: "Ada Lovelace (Acme)",
    ...overrides,
  };
}

const DOCUMENTED_OAUTH_CREDENTIAL_KEYS: Record<string, true> = {
  type: true,
  provider: true,
  access: true,
  refresh: true,
  expires: true,
  clientId: true,
  issuer: true,
  tokenEndpoint: true,
  deviceAuthorizationEndpoint: true,
  authorizationScope: true,
  grantedScope: true,
  accountId: true,
  email: true,
  displayName: true,
  refreshExpiresAt: true,
};

function expectDocumentedOAuthCredential(credential: object) {
  expect(credential).not.toHaveProperty("organizationId");
  for (const key of Object.keys(credential)) {
    expect(DOCUMENTED_OAUTH_CREDENTIAL_KEYS[key]).toBe(true);
  }
  expect(credential).toMatchObject({
    type: "oauth",
    provider: "kilocode",
    clientId: CLIENT_ID,
    issuer: ISSUER,
    tokenEndpoint: "https://uts.kiloapps.io/token",
    deviceAuthorizationEndpoint: "https://uts.kiloapps.io/device_authorization",
    authorizationScope: "kilo-gateway:inference kilo-gateway:profile.read",
    grantedScope: "kilo-gateway:inference kilo-gateway:profile.read",
    access: expect.any(String),
    refresh: expect.any(String),
    expires: expect.any(Number),
  });
}

function authContext(overrides: Partial<ProviderAuthContext> = {}) {
  const progress = { update: vi.fn(), stop: vi.fn() };
  const ctx: ProviderAuthContext = {
    config: {},
    resolveConfiguredModel: (provider, id) =>
      overrides.config?.models?.providers?.[provider]?.models?.find((model) => model.id === id),
    runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
    prompter: {
      intro: vi.fn(async () => {}),
      outro: vi.fn(async () => {}),
      note: vi.fn(async () => {}),
      select: vi.fn(async () => {
        throw new Error("must not prompt for selection");
      }),
      multiselect: vi.fn(async () => {
        throw new Error("must not prompt for selection");
      }),
      text: vi.fn(async () => {
        throw new Error("must not prompt for text");
      }),
      confirm: vi.fn(async () => false),
      progress: vi.fn(() => progress),
    },
    isRemote: false,
    openUrl: vi.fn(async () => {}),
    oauth: {
      createVpsAwareHandlers: () => {
        throw new Error("must not use VPS-aware handlers");
      },
    },
    ...overrides,
  };
  return { ctx, progress };
}

beforeEach(() => {
  const cooldowns = (globalThis as Record<PropertyKey, unknown>)[
    Symbol.for("openclaw.kilocode.refreshCooldowns")
  ];
  if (cooldowns instanceof Map) {
    cooldowns.clear();
  }
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-12T12:00:00Z"));
  guardedFetch.mockReset();
  release.mockClear();
  vi.restoreAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-12T12:00:00Z"));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("manifest", () => {
  it("keeps the API-key choice and appends the OAuth choice", () => {
    const choices = manifest.providerAuthChoices;
    expect(choices[0]).toMatchObject({
      provider: "kilocode",
      method: "api-key",
      choiceId: "kilocode-api-key",
      cliFlag: "--kilocode-api-key",
      groupHint: "Sign in or use an API key",
    });
    expect(choices[1]).toEqual({
      provider: "kilocode",
      method: "oauth",
      choiceId: "kilocode-oauth",
      choiceLabel: "Sign in to Kilo Gateway",
      choiceHint: "One-time code in your browser",
      groupId: "kilocode",
      groupLabel: "Kilo Gateway",
      groupHint: "Sign in or use an API key",
      appGuidedAuth: "device-code",
      credentialOnly: true,
      channelLogin: {},
      docsUrl: "https://kilo.ai/docs/gateway/oauth",
    });
  });
});

describe("device code login identity", () => {
  async function loginViaDevice(ctx: ProviderAuthContext) {
    const pending = loginKilocodeOAuth(ctx);
    void pending.catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(100);
    return await pending;
  }

  it("exchanges the device code for the inference bearer and derives identity from the profile", async () => {
    reply(DEVICE_PAYLOAD);
    reply(issuedTokens());
    reply(profilePayload());
    const { ctx, progress } = authContext();
    const login = await loginViaDevice(ctx);

    expect(requestAt(0)).toMatchObject({
      url: "https://uts.kiloapps.io/device_authorization",
      requireHttps: true,
      maxRedirects: 0,
      capture: false,
      policy: { hostnameAllowlist: ["uts.kiloapps.io"] },
    });
    expect(formAt(0)).toMatchObject({
      client_id: CLIENT_ID,
      scope: "kilo-gateway:inference kilo-gateway:profile.read",
    });
    const note = vi.mocked(ctx.prompter.note).mock.calls[0]![0] as string;
    expect(note).toContain("https://uts.kiloapps.io/device");
    expect(note).toContain("ABCD-EFGH");
    expect(note).not.toContain("#user_code");
    expect(ctx.openUrl).toHaveBeenCalledWith("https://uts.kiloapps.io/device");

    expect(guardedFetch).toHaveBeenCalledTimes(3);
    expect(requestAt(1)).toMatchObject({
      url: "https://uts.kiloapps.io/token",
      requireHttps: true,
      maxRedirects: 0,
      capture: false,
      policy: { hostnameAllowlist: ["uts.kiloapps.io"] },
    });
    expect(formAt(1)).toMatchObject({
      client_id: CLIENT_ID,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: "d".repeat(43),
    });
    expect(formAt(1)).not.toHaveProperty("client_secret");
    expect(formAt(1)).not.toHaveProperty("access_token");
    expect(headersAt(1)).not.toHaveProperty("Authorization");
    expect(headersAt(1)).not.toHaveProperty("DPoP");
    expect(requestAt(2).url).toBe("https://ai-gateway.kilo.ai/api/v1/profile");
    expect(headersAt(2).Authorization).toBe("Bearer profile-access");
    expect(headersAt(2)).not.toHaveProperty("X-KiloCode-OrganizationId");

    expect(login.access).toBe("inference-access");
    expect(login.refresh).toBe(REFRESH_1);
    expect(login.expires).toBe(Date.now() + 540_000);
    expect(login.grantedScope).toBe("kilo-gateway:inference kilo-gateway:profile.read");
    expect(login.displayName).toBe("Ada Lovelace (Acme)");
    expect(login.email).toBe("ada@example.com");
    expect(login.accountId).toBe(formatKilocodeAccountId("account-123", "org-456"));
    expect(login).not.toHaveProperty("organizationId");
    expect(login.profileName).toMatch(/^[a-f0-9]{32}$/u);
    expect(login).not.toHaveProperty("profileId");
    expect(login).not.toHaveProperty("profileAccess");
    expect(progress.stop).toHaveBeenCalledWith("Kilo Gateway authorization received");
    expect(release).toHaveBeenCalledTimes(3);
  });

  it("keeps the inference sign-in when the profile read fails transiently", async () => {
    const inferenceAccess = jwtAccessToken({ sub: "account-789", org: "org-999" });
    const payload = issuedTokens();
    payload.issued_tokens = payload.issued_tokens.map((entry) =>
      entry.scope === "kilo-gateway:inference"
        ? { ...entry, access_token: inferenceAccess }
        : entry,
    );
    reply(DEVICE_PAYLOAD);
    reply(payload);
    reply({ error: "temporarily_unavailable" }, 503);
    const { ctx } = authContext();
    const login = await loginViaDevice(ctx);
    const digest = createHash("sha256").update("account-789\norg-999").digest("hex").slice(0, 32);
    expect(login.access).toBe(inferenceAccess);
    expect(login.profileName).toBe(digest);
    expect(login.profileName).not.toBe("default");
    expect(login).not.toHaveProperty("profileId");
    expect(login.accountId).toBe(formatKilocodeAccountId("account-789", "org-999"));
    expect(login).not.toHaveProperty("organizationId");
    expect(login).not.toHaveProperty("profileAccess");
  });

  it("derives the same profileId and accountId from profile success and JWT fallback", async () => {
    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    const inferenceAccess = jwtAccessToken({ sub: "account-789", org: "org-999" });
    const payload = issuedTokens();
    payload.issued_tokens = payload.issued_tokens.map((entry) =>
      entry.scope === "kilo-gateway:inference"
        ? { ...entry, access_token: inferenceAccess }
        : entry,
    );
    reply(DEVICE_PAYLOAD);
    reply(payload);
    reply(
      profilePayload({
        account: { id: "account-789", name: "Ada Lovelace", email: "ada@example.com" },
        organization: { id: "org-999", name: "Acme" },
      }),
    );
    const profilePending = method.run(authContext({ credentialOnly: true }).ctx);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(100);
    const profileResult = await profilePending;

    reply(DEVICE_PAYLOAD);
    reply(payload);
    reply({ error: "temporarily_unavailable" }, 503);
    const jwtPending = method.run(authContext({ credentialOnly: true }).ctx);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(100);
    const jwtResult = await jwtPending;

    expect(jwtResult.profiles[0]!.profileId).toBe(profileResult.profiles[0]!.profileId);
    expect(jwtResult.profiles[0]!.credential.accountId).toBe(
      profileResult.profiles[0]!.credential.accountId,
    );
    expect(jwtResult.profiles[0]!.credential.accountId).toBe(
      formatKilocodeAccountId("account-789", "org-999"),
    );
    expectDocumentedOAuthCredential(jwtResult.profiles[0]!.credential);
    expectDocumentedOAuthCredential(profileResult.profiles[0]!.credential);
  });

  it("rejects sign-in when the profile read fails and the access token is opaque", async () => {
    reply(DEVICE_PAYLOAD);
    reply(issuedTokens());
    reply({ error: "temporarily_unavailable" }, 503);
    const { ctx } = authContext();
    await expect(loginViaDevice(ctx)).rejects.toThrow(
      /did not return a readable account identity/u,
    );
  });

  it("uses Personal and a fallback label when profile name and email are null", async () => {
    reply(DEVICE_PAYLOAD);
    reply(issuedTokens());
    reply(
      profilePayload({
        account: { id: "account-123", name: null, email: null },
        organization: null,
      }),
    );
    const { ctx } = authContext();
    const login = await loginViaDevice(ctx);
    expect(login.displayName).toBe("Kilo account (Personal)");
    expect(login.accountId).toBe(formatKilocodeAccountId("account-123", ""));
    expect(login.email).toBeUndefined();
  });

  it("rejects a token response that only carries a top-level access_token", async () => {
    reply(DEVICE_PAYLOAD);
    reply({
      access_token: "top-level-access-must-not-win",
      token_type: "Bearer",
      expires_in: 600,
      scope: "kilo-gateway:inference",
      refresh_token: REFRESH_1,
      refresh_token_expires_in: 2_592_000,
    });
    const { ctx } = authContext();
    await expect(loginViaDevice(ctx)).rejects.toThrow(/invalid credentials/u);
  });

  it("rejects issued tokens for a foreign audience", async () => {
    const payload = issuedTokens();
    payload.issued_tokens = payload.issued_tokens.map((entry) => ({
      ...entry,
      audience: "other-service",
    }));
    reply(DEVICE_PAYLOAD);
    reply(payload);
    const { ctx } = authContext();
    await expect(loginViaDevice(ctx)).rejects.toThrow(/invalid credentials/u);
  });
});

describe("device code login", () => {
  const devicePayload = {
    device_code: "d".repeat(43),
    user_code: "ABCD-EFGH",
    verification_uri: "https://uts.kiloapps.io/device",
    verification_uri_complete: "https://uts.kiloapps.io/device#user_code=ABCD-EFGH",
    expires_in: 600,
    interval: 0.1,
  };

  it("shows the bare device URL and code, waits interval first, and slows after slow_down", async () => {
    reply(devicePayload);
    reply({ error: "authorization_pending" }, 400);
    reply({ error: "slow_down" }, 400);
    reply(issuedTokens());
    reply(profilePayload());
    const { ctx, progress } = authContext({ isRemote: true });
    const pending = loginKilocodeOAuth(ctx);
    await vi.advanceTimersByTimeAsync(0);
    const note = vi.mocked(ctx.prompter.note).mock.calls[0]![0] as string;
    expect(note).toContain("https://uts.kiloapps.io/device");
    expect(note).toContain("ABCD-EFGH");
    expect(note).not.toContain("#user_code");
    for (const [elapsed, calls] of [
      [99, 1],
      [1, 2],
      [100, 3],
      [5_099, 3],
    ] as const) {
      await vi.advanceTimersByTimeAsync(elapsed);
      expect(guardedFetch).toHaveBeenCalledTimes(calls);
    }
    await vi.advanceTimersByTimeAsync(1);
    const login = await pending;
    expect(login.access).toBe("inference-access");
    expect(formAt(1)).toMatchObject({
      client_id: CLIENT_ID,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: "d".repeat(43),
    });
    expect(progress.stop).toHaveBeenCalledWith("Kilo Gateway authorization received");
  });

  it("opens the bare device URL before publishing the code in the hosted flow", async () => {
    reply(devicePayload);
    reply(issuedTokens());
    reply(profilePayload());
    const { ctx } = authContext();
    ctx.prompter.deviceCode = vi.fn(async () => {});
    const pending = loginKilocodeOAuth(ctx);
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.openUrl).toHaveBeenCalledTimes(1);
    expect(ctx.openUrl).toHaveBeenCalledWith("https://uts.kiloapps.io/device");
    expect(ctx.openUrl).not.toHaveBeenCalledWith(expect.stringContaining("user_code"));
    expect(ctx.openUrl).not.toHaveBeenCalledWith(expect.stringContaining("#user_code"));
    const openOrder = vi.mocked(ctx.openUrl).mock.invocationCallOrder[0]!;
    const publishOrder = vi.mocked(ctx.prompter.deviceCode!).mock.invocationCallOrder[0]!;
    expect(openOrder).toBeLessThan(publishOrder);
    expect(ctx.prompter.deviceCode).toHaveBeenCalledWith(
      expect.objectContaining({
        code: "ABCD-EFGH",
        message: expect.stringContaining("https://uts.kiloapps.io/device"),
      }),
    );
    await vi.advanceTimersByTimeAsync(100);
    const login = await pending;
    expect(login.access).toBe("inference-access");
  });

  it("rejects a device response whose verification URI is not the bare device page as provider_unavailable", async () => {
    reply({
      ...devicePayload,
      verification_uri: "https://uts.kiloapps.io/device#user_code=ABCD-EFGH",
    });
    const { ctx } = authContext({ isRemote: true });
    const error = await loginKilocodeOAuth(ctx).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderAuthFailure);
    expect(error).toMatchObject({ reason: "provider_unavailable", recovery: "wait" });
    expect(ctx.prompter.note).not.toHaveBeenCalled();
  });

  it("maps a 503 from /device_authorization to provider_unavailable", async () => {
    reply({ error: "server_error" }, 503);
    const { ctx } = authContext({ isRemote: true });
    const error = await loginKilocodeOAuth(ctx).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderAuthFailure);
    expect(error).toMatchObject({ reason: "provider_unavailable", recovery: "wait" });
    expect(ctx.prompter.note).not.toHaveBeenCalled();
  });

  it("maps invalid_client from /device_authorization to client_misconfigured", async () => {
    reply({ error: "invalid_client" }, 400);
    const { ctx } = authContext({ isRemote: true });
    const error = await loginKilocodeOAuth(ctx).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderAuthFailure);
    expect(error).toMatchObject({ reason: "client_misconfigured", recovery: "admin" });
    expect(ctx.prompter.note).not.toHaveBeenCalled();
  });

  it("maps a network failure from /device_authorization to typed retryable network failure", async () => {
    guardedFetch.mockRejectedValueOnce(new Error("connect ECONNREFUSED"));
    const { ctx } = authContext({ isRemote: true });
    const error = await loginKilocodeOAuth(ctx).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderAuthFailure);
    expect(error).toMatchObject({ reason: "network", recovery: "restart" });
    expect(ctx.prompter.note).not.toHaveBeenCalled();
  });

  it("stops on denial and on a lost poll response without replaying the device code", async () => {
    reply(devicePayload);
    reply({ error: "access_denied" }, 400);
    const denied = authContext({ isRemote: true });
    const denial = expect(loginKilocodeOAuth(denied.ctx)).rejects.toThrow(/denied/u);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(100);
    await denial;
    expect(guardedFetch).toHaveBeenCalledTimes(2);

    reply(devicePayload);
    guardedFetch.mockRejectedValueOnce(new Error("socket reset"));
    const lost = authContext({ isRemote: true });
    const loss = expect(loginKilocodeOAuth(lost.ctx)).rejects.toThrow(/response was lost/u);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(100);
    await loss;
    expect(guardedFetch).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(guardedFetch).toHaveBeenCalledTimes(4);
  });

  it("maps a 503 poll failure to provider_unavailable without replaying the device code", async () => {
    reply(devicePayload);
    reply({ error: "server_error" }, 503);
    const { ctx } = authContext({ isRemote: true });
    const pending = loginKilocodeOAuth(ctx).catch((caught: unknown) => caught);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(100);
    const error = await pending;
    expect(error).toMatchObject({ reason: "provider_unavailable" });
    expect(guardedFetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(guardedFetch).toHaveBeenCalledTimes(2);
  });

  it("maps a 429 poll failure to rate_limited preserving Retry-After without replaying the device code", async () => {
    reply(devicePayload);
    reply({ error: "temporarily_unavailable" }, 429, { "Retry-After": "12" });
    const { ctx } = authContext({ isRemote: true });
    const pending = loginKilocodeOAuth(ctx).catch((caught: unknown) => caught);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(100);
    const error = await pending;
    expect(error).toMatchObject({ reason: "rate_limited", retryAfterMs: 12_000 });
    expect(guardedFetch).toHaveBeenCalledTimes(2);
  });

  it("reports HTTP 429 from /device_authorization with Retry-After as typed rate_limited", async () => {
    reply({ error: "temporarily_unavailable" }, 429, { "Retry-After": "90" });
    const { ctx } = authContext({ isRemote: true });
    const pending = loginKilocodeOAuth(ctx).catch((caught: unknown) => caught);
    await vi.advanceTimersByTimeAsync(0);
    const error = await pending;
    expect(error).toBeInstanceOf(ProviderAuthFailure);
    expect(error).toMatchObject({
      reason: "rate_limited",
      recovery: "wait",
      retryAfterMs: 90_000,
    });
    expect((error as Error).message).toMatch(
      /rate limited \(HTTP 429\)\. Wait 90 seconds, then request a fresh code/u,
    );
    expect(ctx.prompter.note).not.toHaveBeenCalled();
    expect(guardedFetch).toHaveBeenCalledTimes(1);
  });

  it("reports HTTP 429 from /device_authorization without Retry-After as typed rate_limited", async () => {
    reply({ error: "temporarily_unavailable" }, 429);
    const { ctx } = authContext({ isRemote: true });
    const pending = loginKilocodeOAuth(ctx).catch((caught: unknown) => caught);
    await vi.advanceTimersByTimeAsync(0);
    const error = await pending;
    expect(error).toBeInstanceOf(ProviderAuthFailure);
    expect(error).toMatchObject({ reason: "rate_limited", recovery: "wait" });
    expect((error as ProviderAuthFailure).retryAfterMs).toBeUndefined();
    expect((error as Error).message).toMatch(
      /rate limited \(HTTP 429\)\. Wait a moment, then request a fresh code/u,
    );
    expect(ctx.prompter.note).not.toHaveBeenCalled();
    expect(guardedFetch).toHaveBeenCalledTimes(1);
  });
});

describe("refresh", () => {
  it("rotates the refresh token and preserves identity without fetching the profile", async () => {
    reply(issuedTokens({ refresh_token: REFRESH_2 }));
    const credential = storedCredential();
    const refreshed = await refreshKilocodeOAuthCredential(credential);
    expect(refreshed).toMatchObject({
      ...credential,
      access: "inference-access",
      refresh: REFRESH_2,
      expires: Date.now() + 540_000,
      accountId: formatKilocodeAccountId("account-123", "org-456"),
      email: "ada@example.com",
      displayName: "Ada Lovelace (Acme)",
    });
    expect(refreshed).not.toHaveProperty("organizationId");
    expectDocumentedOAuthCredential(refreshed);
    expect(guardedFetch).toHaveBeenCalledTimes(1);
    expect(formAt(0)).toEqual({
      client_id: CLIENT_ID,
      grant_type: "refresh_token",
      refresh_token: REFRESH_1,
    });
    expect(headersAt(0)).not.toHaveProperty("Authorization");
    expect(headersAt(0)).not.toHaveProperty("DPoP");
  });

  it("classifies invalid_grant as a rejected refresh", async () => {
    reply({ error: "invalid_grant" }, 400);
    const error = await refreshKilocodeOAuthCredential(storedCredential()).catch(
      (caught: unknown) => caught,
    );
    expect(error).toMatchObject({
      oauthRefreshOutcome: {
        phase: "token-response",
        outcome: "rejected",
        reason: "invalid_grant",
      },
    });
  });

  it("classifies a 503 refresh as unknown without reuse evidence", async () => {
    reply({ error: "server_error" }, 503);
    const error = await refreshKilocodeOAuthCredential(storedCredential()).catch(
      (caught: unknown) => caught,
    );
    expect(error).toMatchObject({
      oauthRefreshOutcome: { phase: "token-response", outcome: "unknown", status: 503 },
    });
    const outcome =
      error && typeof error === "object" && "oauthRefreshOutcome" in error
        ? error.oauthRefreshOutcome
        : undefined;
    expect(outcome).toEqual(expect.not.objectContaining({ recovery: expect.anything() }));
  });

  it("classifies malformed success and an unrotated refresh token as unknown", async () => {
    reply({ issued_tokens: [], refresh_token: REFRESH_2 });
    const malformed = await refreshKilocodeOAuthCredential(storedCredential()).catch(
      (c: unknown) => c,
    );
    expect(malformed).toMatchObject({
      oauthRefreshOutcome: { phase: "after-token-response", outcome: "unknown" },
    });

    reply(issuedTokens({ refresh_token: REFRESH_1 }));
    const unrotated = await refreshKilocodeOAuthCredential(storedCredential()).catch(
      (c: unknown) => c,
    );
    expect(unrotated).toMatchObject({
      oauthRefreshOutcome: { phase: "after-token-response", outcome: "unknown" },
    });
  });

  it("does not retry early when a numeric Retry-After exceeds the refresh budget", async () => {
    reply({ error: "temporarily_unavailable" }, 429, { "Retry-After": "90" });
    const error = await refreshKilocodeOAuthCredential(storedCredential()).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/rate limited\. Wait 90 seconds/u);
    expect(error).toMatchObject({
      oauthRefreshOutcome: { phase: "token-response", outcome: "unchanged", status: 429 },
    });
    expect(guardedFetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(guardedFetch).toHaveBeenCalledTimes(1);
  });

  it("does not retry early when an HTTP-date Retry-After exceeds the refresh budget", async () => {
    const retryAt = new Date(Date.now() + 120_000).toUTCString();
    reply({ error: "temporarily_unavailable" }, 429, { "Retry-After": retryAt });
    const error = await refreshKilocodeOAuthCredential(storedCredential()).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/rate limited\. Wait 120 seconds/u);
    expect(error).toMatchObject({
      oauthRefreshOutcome: { phase: "token-response", outcome: "unchanged", status: 429 },
    });
    expect(guardedFetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(guardedFetch).toHaveBeenCalledTimes(1);
  });

  it("enforces Kilo's refresh cooldown across separately admitted requests without blocking other profiles", async () => {
    const cooledRefresh = "f".repeat(43);
    const siblingRefresh = "g".repeat(43);
    reply({ error: "temporarily_unavailable" }, 429, { "Retry-After": "120" });
    const firstError = await refreshKilocodeOAuthCredential(
      storedCredential({ refresh: cooledRefresh }),
    ).catch((caught: unknown) => caught);
    expect(firstError).toMatchObject({
      oauthRefreshOutcome: { phase: "token-response", outcome: "unchanged", status: 429 },
    });
    expect(guardedFetch).toHaveBeenCalledTimes(1);

    // A separately admitted refresh for the same profile 30s later must not hit /token.
    await vi.advanceTimersByTimeAsync(30_000);
    const secondError = await refreshKilocodeOAuthCredential(
      storedCredential({ refresh: cooledRefresh }),
    ).catch((caught: unknown) => caught);
    expect(secondError).toBeInstanceOf(Error);
    expect((secondError as Error).message).toMatch(/rate limited\. Wait 90 seconds/u);
    expect(secondError).toMatchObject({
      oauthRefreshOutcome: {
        phase: "before-dispatch",
        outcome: "not-attempted",
        recovery: { kind: "later", evidence: "dispatch-not-started" },
        status: 429,
      },
    });
    expect(guardedFetch).toHaveBeenCalledTimes(1);

    // A distinct profile's refresh token is unaffected by the first profile's cooldown.
    reply(issuedTokens({ refresh_token: REFRESH_2 }));
    await expect(
      refreshKilocodeOAuthCredential(storedCredential({ refresh: siblingRefresh })),
    ).resolves.toMatchObject({ refresh: REFRESH_2 });
    expect(guardedFetch).toHaveBeenCalledTimes(2);

    // Once the 120s deadline passes, a new admission dispatches and rotates cleanly.
    await vi.advanceTimersByTimeAsync(90_000);
    const rotated = "h".repeat(43);
    reply(issuedTokens({ refresh_token: rotated }));
    await expect(
      refreshKilocodeOAuthCredential(storedCredential({ refresh: cooledRefresh })),
    ).resolves.toMatchObject({ refresh: rotated });
    expect(guardedFetch).toHaveBeenCalledTimes(3);
  });

  it("honors Retry-After once and reports a second structured 429 as unchanged", async () => {
    reply({ error: "temporarily_unavailable" }, 429, { "Retry-After": "0" });
    reply(issuedTokens({ refresh_token: REFRESH_2 }));
    const pending = refreshKilocodeOAuthCredential(storedCredential());
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(pending).resolves.toMatchObject({ refresh: REFRESH_2 });
    expect(guardedFetch).toHaveBeenCalledTimes(2);

    reply({ error: "temporarily_unavailable" }, 429, { "Retry-After": "0" });
    reply({ error: "temporarily_unavailable" }, 429, { "Retry-After": "0" });
    const blocked = refreshKilocodeOAuthCredential(storedCredential());
    const assertion = expect(blocked).rejects.toMatchObject({
      oauthRefreshOutcome: {
        phase: "token-response",
        outcome: "unchanged",
        recovery: { kind: "later", evidence: "documented-nonconsuming-rejection" },
      },
    });
    await vi.advanceTimersByTimeAsync(20_000);
    await assertion;
    expect(guardedFetch).toHaveBeenCalledTimes(4);
  });

  it("rejects a refreshed JWT for a different subject or organization", async () => {
    const foreign = jwtAccessToken({ sub: "account-123", org: "org-999" });
    const payload = issuedTokens({ refresh_token: REFRESH_2 });
    payload.issued_tokens = payload.issued_tokens.map((entry) =>
      entry.scope === "kilo-gateway:inference" ? { ...entry, access_token: foreign } : entry,
    );
    reply(payload);
    const error = await refreshKilocodeOAuthCredential(storedCredential()).catch(
      (caught: unknown) => caught,
    );
    expect(error).toMatchObject({
      oauthRefreshOutcome: { phase: "after-token-response", outcome: "unknown" },
    });
  });

  it("rejects an unencoded accountId on refresh", async () => {
    const own = jwtAccessToken({ sub: "account-123", org: "org-456" });
    const jwtPayload = issuedTokens({ refresh_token: REFRESH_2 });
    jwtPayload.issued_tokens = jwtPayload.issued_tokens.map((entry) =>
      entry.scope === "kilo-gateway:inference" ? { ...entry, access_token: own } : entry,
    );
    reply(jwtPayload);
    const jwtError = await refreshKilocodeOAuthCredential(
      storedCredential({ accountId: "account-123" }),
    ).catch((caught: unknown) => caught);
    expect(jwtError).toMatchObject({
      oauthRefreshOutcome: { phase: "after-token-response", outcome: "unknown" },
    });

    reply(issuedTokens({ refresh_token: REFRESH_2 }));
    const opaqueError = await refreshKilocodeOAuthCredential(
      storedCredential({ accountId: "account-123" }),
    ).catch((caught: unknown) => caught);
    expect(opaqueError).toMatchObject({
      oauthRefreshOutcome: { phase: "after-token-response", outcome: "unknown" },
    });
  });

  it("refuses to dispatch for a foreign stored client registration", async () => {
    const error = await refreshKilocodeOAuthCredential(
      storedCredential({ clientId: "https://uts.kiloapps.io/oauth/clients/other" }),
    ).catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      oauthRefreshOutcome: { outcome: "rejected", reason: "invalid_client" },
    });
    expect(guardedFetch).not.toHaveBeenCalled();
  });
});

describe("revoke", () => {
  const revokeContext = (credential: OAuthCredential) => ({
    profileId: "kilocode:oauth",
    credential,
    config: {},
    signal: new AbortController().signal,
  });

  it("posts the refresh token to /revoke and succeeds only on HTTP 200", async () => {
    guardedFetch.mockResolvedValueOnce({ response: new Response(null, { status: 200 }), release });
    await expect(
      revokeKilocodeOAuth(revokeContext(storedCredential({ access: JWT }))),
    ).resolves.toBeUndefined();
    expect(requestAt(0).url).toBe("https://uts.kiloapps.io/revoke");
    expect(formAt(0)).toEqual({ token: REFRESH_1, client_id: CLIENT_ID });
    expect(headersAt(0)).not.toHaveProperty("Authorization");
  });

  it("fails when /revoke does not answer 200", async () => {
    reply({ error: "server_error" }, 503);
    await expect(revokeKilocodeOAuth(revokeContext(storedCredential()))).rejects.toThrow(
      /uts\.kiloapps\.io\/signin\/apps/u,
    );
  });

  it.each([
    ["fence marker", storedCredential({ refresh: FENCE_REFRESH, access: FENCE_ACCESS })],
    ["JWT refresh token", storedCredential({ refresh: JWT })],
  ])("never sends a %s to /revoke", async (_label, credential) => {
    await expect(revokeKilocodeOAuth(revokeContext(credential))).rejects.toThrow(
      /uts\.kiloapps\.io\/signin\/apps/u,
    );
    expect(guardedFetch).not.toHaveBeenCalled();
  });
});

describe("gateway guard", () => {
  it("allows only approved HTTPS gateway bases on the OAuth path", async () => {
    const base = { apiKey: "inference-access" };
    const bearerRequest = { auth: { mode: "authorization-bearer", token: "inference-access" } };
    await expect(
      prepareKilocodeRuntimeAuth({
        ...base,
        model: { baseUrl: "https://api.kilo.ai/api/gateway/" },
      }),
    ).resolves.toEqual({
      apiKey: "inference-access",
      baseUrl: "https://ai-gateway.kilo.ai/api/v1",
      request: bearerRequest,
    });
    await expect(
      prepareKilocodeRuntimeAuth({
        ...base,
        model: { baseUrl: "https://api.kilo.ai/api/gateway" },
      }),
    ).resolves.toEqual({
      apiKey: "inference-access",
      baseUrl: "https://ai-gateway.kilo.ai/api/v1",
      request: bearerRequest,
    });
    await expect(
      prepareKilocodeRuntimeAuth({
        ...base,
        model: { baseUrl: "https://ai-gateway.kilo.ai/api/v1" },
      }),
    ).resolves.toEqual({ apiKey: "inference-access", request: bearerRequest });
    const orgHeaderError = await prepareKilocodeRuntimeAuth({
      ...base,
      model: {
        baseUrl: "https://api.kilo.ai/api/gateway",
        headers: { "X-KiloCode-OrganizationId": "org-123" },
      },
    }).catch((caught: unknown) => caught);
    expect(orgHeaderError).toBeInstanceOf(Error);
    expect((orgHeaderError as Error).message).toMatch(/OrganizationId/u);
    expect((orgHeaderError as Error).message).toMatch(
      /Remove the X-KiloCode-OrganizationId header \(Kilo OAuth binds the organization during sign-in\)/u,
    );
    expect((orgHeaderError as Error).message).toMatch(/kilocode-api-key/u);
    const missingBaseError = await prepareKilocodeRuntimeAuth({ ...base, model: {} }).catch(
      (caught: unknown) => caught,
    );
    expect(missingBaseError).toBeInstanceOf(Error);
    expect((missingBaseError as Error).message).toMatch(/approved Kilo Gateway/u);
    expect((missingBaseError as Error).message).toMatch(/Remove the custom baseUrl override/u);
    expect((missingBaseError as Error).message).toMatch(/kilocode-api-key/u);
    const customBaseError = await prepareKilocodeRuntimeAuth({
      ...base,
      model: { baseUrl: "https://evil.example/api/v1" },
    }).catch((caught: unknown) => caught);
    expect(customBaseError).toBeInstanceOf(Error);
    expect((customBaseError as Error).message).toMatch(/approved Kilo Gateway/u);
    expect((customBaseError as Error).message).toMatch(
      /Remove the custom baseUrl override \(or use https:\/\/ai-gateway\.kilo\.ai\/api\/v1\)/u,
    );
    expect((customBaseError as Error).message).toMatch(/kilocode-api-key/u);
    await expect(
      prepareKilocodeRuntimeAuth({
        ...base,
        model: { baseUrl: "http://ai-gateway.kilo.ai/api/v1" },
      }),
    ).rejects.toThrow(/approved Kilo Gateway/u);
    await expect(
      prepareKilocodeRuntimeAuth({
        ...base,
        model: {
          baseUrl: "https://ai-gateway.kilo.ai/api/v1",
          headers: { "x-kilocode-organizationid": "org-123" },
        },
      }),
    ).rejects.toThrow(/OrganizationId/u);
  });

  it("accepts the host's versionless Kilo base only for Messages", async () => {
    const baseUrl = "https://ai-gateway.kilo.ai/api";
    const apiKey = "inference-access";
    await expect(
      prepareKilocodeRuntimeAuth({ apiKey, model: { api: "anthropic-messages", baseUrl } }),
    ).resolves.toEqual({
      apiKey,
      request: { auth: { mode: "authorization-bearer", token: apiKey } },
    });
    await expect(
      prepareKilocodeRuntimeAuth({ apiKey, model: { api: "openai-completions", baseUrl } }),
    ).rejects.toThrow(/approved Kilo Gateway/u);
  });

  it("sends Bearer auth for every OAuth model API", async () => {
    const bearerRequest = { auth: { mode: "authorization-bearer", token: "inference-access" } };
    await expect(
      prepareKilocodeRuntimeAuth({
        apiKey: "inference-access",
        model: { api: "anthropic-messages", baseUrl: "https://ai-gateway.kilo.ai/api/v1" },
      }),
    ).resolves.toEqual({ apiKey: "inference-access", request: bearerRequest });
    await expect(
      prepareKilocodeRuntimeAuth({
        apiKey: "inference-access",
        model: { api: "anthropic-messages", baseUrl: "https://api.kilo.ai/api/gateway" },
      }),
    ).resolves.toEqual({
      apiKey: "inference-access",
      baseUrl: "https://ai-gateway.kilo.ai/api/v1",
      request: bearerRequest,
    });
    await expect(
      prepareKilocodeRuntimeAuth({
        apiKey: "inference-access",
        model: { api: "openai-completions", baseUrl: "https://ai-gateway.kilo.ai/api/v1" },
      }),
    ).resolves.toEqual({ apiKey: "inference-access", request: bearerRequest });
    await expect(
      prepareKilocodeRuntimeAuth({
        apiKey: "inference-access",
        model: { api: "openai-responses", baseUrl: "https://ai-gateway.kilo.ai/api/v1" },
      }),
    ).resolves.toEqual({ apiKey: "inference-access", request: bearerRequest });
  });
});

describe("plugin wiring", () => {
  it("registers the OAuth method, refresh, guard, and revoke hooks", async () => {
    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    expect(method.kind).toBe("oauth");
    expect(method.accountManagementUrl).toBe("https://uts.kiloapps.io/signin/apps");
    expect(method.wizard).toMatchObject({
      choiceId: "kilocode-oauth",
      choiceLabel: "Sign in to Kilo Gateway",
      groupHint: "Sign in or use an API key",
    });
    expect(provider.refreshOAuth).toBeTypeOf("function");
    expect(provider.prepareRuntimeAuthV2).toBeTypeOf("function");

    reply(issuedTokens({ refresh_token: REFRESH_3 }));
    await expect(provider.refreshOAuth!(storedCredential(), {})).resolves.toMatchObject({
      refresh: REFRESH_3,
      accountId: formatKilocodeAccountId("account-123", "org-456"),
    });

    guardedFetch.mockResolvedValueOnce({ response: new Response(null, { status: 200 }), release });
    await expect(
      method.revoke!({
        profileId: "kilocode:oauth",
        credential: storedCredential({ access: JWT }),
        config: {},
        signal: new AbortController().signal,
      }),
    ).resolves.toBeUndefined();
    expect(formAt(1)).toEqual({ token: REFRESH_1, client_id: CLIENT_ID });

    const runtimeCtx: ProviderPrepareRuntimeAuthContextV2 = {
      capability: "chat",
      env: {},
      provider: "kilocode",
      modelId: "kilo-auto/balanced",
      model: {
        id: "kilo-auto/balanced",
        provider: "kilocode",
        baseUrl: "https://evil.example/api/v1",
      },
      apiKey: "inference-access",
      authMode: "oauth",
    };
    await expect(provider.prepareRuntimeAuthV2!(runtimeCtx)).rejects.toThrow(
      /approved Kilo Gateway/u,
    );
  });

  it("runs login through the registered method and persists registration metadata", async () => {
    reply(DEVICE_PAYLOAD);
    reply(issuedTokens());
    reply(profilePayload());
    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    const { ctx } = authContext({ credentialOnly: true });
    const pending = method.run(ctx);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(100);
    const result = await pending;
    expect(result.profiles).toHaveLength(1);
    expect(result.profiles[0]).toMatchObject({
      credential: {
        type: "oauth",
        provider: "kilocode",
        access: "inference-access",
        refresh: REFRESH_1,
        clientId: CLIENT_ID,
        issuer: ISSUER,
        tokenEndpoint: "https://uts.kiloapps.io/token",
        accountId: formatKilocodeAccountId("account-123", "org-456"),
        displayName: "Ada Lovelace (Acme)",
      },
    });
    expect(result.profiles[0]!.credential).not.toHaveProperty("organizationId");
    expectDocumentedOAuthCredential(result.profiles[0]!.credential);
    expect(result.profiles[0]!.credential).not.toHaveProperty("profileAccess");
    expect(result.configPatch).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain("profile-access");
  });

  it("rejects replace-mode onboarding without authored Kilo models before consent", async () => {
    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    const { ctx } = authContext({ config: { models: { mode: "replace" } } });
    const error = await method.run(ctx).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderAuthFailure);
    expect(error).toMatchObject({ reason: "client_misconfigured", recovery: "admin" });
    expect((error as ProviderAuthFailure).providerDetail).toMatch(
      /at least one explicit Kilo model when models\.mode is "replace".*set models\.mode to "merge"/u,
    );
    expect(guardedFetch).not.toHaveBeenCalled();
  });

  it("preserves an authored Kilo endpoint during full OAuth onboarding", async () => {
    reply(DEVICE_PAYLOAD);
    reply(issuedTokens());
    reply(profilePayload());
    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    const { ctx } = authContext({
      config: {
        models: {
          mode: "replace",
          providers: {
            kilocode: {
              api: "openai-responses",
              baseUrl: "https://ai-gateway.kilo.ai/api/v1",
              models: [{ ...CATALOG_MODEL_ROW, id: "custom-model" }],
            },
          },
        },
      },
    });
    const pending = method.run(ctx);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(100);
    const result = await pending;
    expect(result.profiles).toHaveLength(1);
    expect(result.configPatch?.models?.providers?.kilocode).toMatchObject({
      api: "openai-responses",
      baseUrl: "https://ai-gateway.kilo.ai/api/v1",
    });
    expect(
      result.configPatch?.models?.providers?.kilocode?.models?.map((entry) => entry.id),
    ).toEqual(["custom-model"]);
    expect(result.defaultModel).toBe("kilocode/custom-model");
    expect(result.configPatch?.agents?.defaults?.models?.["kilocode/custom-model"]).toEqual({
      alias: "Kilo Gateway",
    });
    expect(
      result.configPatch?.agents?.defaults?.models?.[`kilocode/${KILOCODE_DEFAULT_MODEL_ID}`],
    ).toBeUndefined();
  });

  it("preserves an authored Kilo endpoint under a mixed-case provider key", async () => {
    reply(DEVICE_PAYLOAD);
    reply(issuedTokens());
    reply(profilePayload());
    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    const { ctx } = authContext({
      config: {
        models: {
          mode: "replace",
          providers: {
            KiloCode: {
              api: "openai-responses",
              baseUrl: "https://ai-gateway.kilo.ai/api/v1",
              models: [{ ...CATALOG_MODEL_ROW, id: "custom-model" }],
            },
          },
        },
      },
    });
    const pending = method.run(ctx);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(100);
    const result = await pending;
    expect(result.profiles).toHaveLength(1);
    expect(result.configPatch?.models?.providers?.kilocode).toMatchObject({
      api: "openai-responses",
      baseUrl: "https://ai-gateway.kilo.ai/api/v1",
    });
    expect(
      result.configPatch?.models?.providers?.kilocode?.models?.map((entry) => entry.id),
    ).toEqual(["custom-model"]);
  });

  it("rejects full OAuth onboarding with an unapproved Kilo baseUrl before consent", async () => {
    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    const { ctx } = authContext({
      config: {
        models: {
          providers: {
            kilocode: { baseUrl: "https://custom.example/v1" },
          },
        },
      },
    });
    const error = await method.run(ctx).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderAuthFailure);
    expect(error).toMatchObject({ reason: "client_misconfigured", recovery: "admin" });
    expect((error as ProviderAuthFailure).providerDetail).toMatch(
      /custom baseUrl.*open Models and choose Kilo Gateway API key/u,
    );
    expect(guardedFetch).not.toHaveBeenCalled();
  });

  it("rejects full OAuth onboarding with an organization header before consent", async () => {
    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    const { ctx } = authContext({
      config: {
        models: {
          providers: {
            kilocode: { headers: { "X-KiloCode-OrganizationId": "org-123" } },
          },
        },
      },
    });
    const error = await method.run(ctx).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderAuthFailure);
    expect(error).toMatchObject({ reason: "client_misconfigured", recovery: "admin" });
    expect((error as ProviderAuthFailure).providerDetail).toMatch(
      /OrganizationId.*open Models and choose Kilo Gateway API key/u,
    );
    expect(guardedFetch).not.toHaveBeenCalled();
  });

  it("rejects a nested request organization header before consent", async () => {
    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    const { ctx } = authContext({
      config: {
        models: {
          providers: {
            kilocode: { request: { headers: { "X-KiloCode-OrganizationId": "org-123" } } },
          },
        },
      },
    });
    const error = await method.run(ctx).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderAuthFailure);
    expect(error).toMatchObject({ reason: "client_misconfigured", recovery: "admin" });
    expect((error as ProviderAuthFailure).providerDetail).toMatch(
      /OrganizationId.*open Models and choose Kilo Gateway API key/u,
    );
    expect(guardedFetch).not.toHaveBeenCalled();
  });

  it("rejects an exact kilocode row over a mixed-case row before consent", async () => {
    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    const { ctx } = authContext({
      config: {
        models: {
          providers: {
            KiloCode: { baseUrl: "https://ai-gateway.kilo.ai/api/v1" },
            kilocode: { baseUrl: "https://custom.example/v1" },
          },
        },
      },
    });
    const error = await method.run(ctx).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderAuthFailure);
    expect(error).toMatchObject({ reason: "client_misconfigured", recovery: "admin" });
    expect((error as ProviderAuthFailure).providerDetail).toMatch(
      /custom baseUrl.*open Models and choose Kilo Gateway API key/u,
    );
    expect(guardedFetch).not.toHaveBeenCalled();
  });

  it("rejects a request auth organization header before consent", async () => {
    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    const { ctx } = authContext({
      config: {
        models: {
          providers: {
            kilocode: {
              request: {
                auth: {
                  mode: "header",
                  headerName: "X-KiloCode-OrganizationId",
                  value: "org-123",
                },
              },
            },
          },
        },
      },
    });
    const error = await method.run(ctx).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderAuthFailure);
    expect(error).toMatchObject({ reason: "client_misconfigured", recovery: "admin" });
    expect((error as ProviderAuthFailure).providerDetail).toMatch(
      /OrganizationId.*open Models and choose Kilo Gateway API key/u,
    );
    expect(guardedFetch).not.toHaveBeenCalled();
  });

  it("rejects a default model organization header before consent", async () => {
    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    const { ctx } = authContext({
      config: {
        models: {
          providers: {
            kilocode: {
              models: [
                {
                  ...CATALOG_MODEL_ROW,
                  id: KILOCODE_DEFAULT_MODEL_ID,
                  headers: { "X-KiloCode-OrganizationId": "org-123" },
                },
              ],
            },
          },
        },
      },
    });
    const error = await method.run(ctx).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderAuthFailure);
    expect(error).toMatchObject({ reason: "client_misconfigured", recovery: "admin" });
    expect((error as ProviderAuthFailure).providerDetail).toMatch(
      /default Kilo model.*OrganizationId.*open Models/u,
    );
    expect(guardedFetch).not.toHaveBeenCalled();
  });

  it("rejects a primary-selected model organization header before consent", async () => {
    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    const { ctx } = authContext({
      config: {
        agents: { defaults: { model: { primary: "kilocode/custom-model" } } },
        models: {
          providers: {
            kilocode: {
              models: [
                { ...CATALOG_MODEL_ROW, id: KILOCODE_DEFAULT_MODEL_ID, headers: {} },
                {
                  ...CATALOG_MODEL_ROW,
                  id: "custom-model",
                  headers: { "X-KiloCode-OrganizationId": "org-123" },
                },
              ],
            },
          },
        },
      },
    });
    const error = await method.run(ctx).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderAuthFailure);
    expect(error).toMatchObject({ reason: "client_misconfigured", recovery: "admin" });
    expect((error as ProviderAuthFailure).providerDetail).toMatch(
      /selected model.*OrganizationId.*open Models/u,
    );
    expect(guardedFetch).not.toHaveBeenCalled();
  });

  it("allows an organization header on a non-selected model during onboarding", async () => {
    reply(DEVICE_PAYLOAD);
    reply(issuedTokens());
    reply(profilePayload());
    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    const { ctx } = authContext({
      config: {
        agents: {
          defaults: { model: { primary: `kilocode/${KILOCODE_DEFAULT_MODEL_ID}` } },
        },
        models: {
          providers: {
            kilocode: {
              models: [
                { ...CATALOG_MODEL_ROW, id: KILOCODE_DEFAULT_MODEL_ID, headers: {} },
                {
                  ...CATALOG_MODEL_ROW,
                  id: "other-model",
                  headers: { "X-KiloCode-OrganizationId": "org-123" },
                },
              ],
            },
          },
        },
      },
    });
    const pending = method.run(ctx);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(100);
    const result = await pending;
    expect(result.profiles).toHaveLength(1);
    expect(
      result.configPatch?.models?.providers?.kilocode?.models?.map((entry) => entry.id),
    ).toEqual([KILOCODE_DEFAULT_MODEL_ID, "other-model"]);
  });

  it("rejects an alias-selected model organization header before consent", async () => {
    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    const { ctx } = authContext({
      config: {
        agents: {
          defaults: {
            model: { primary: "my alias" },
            models: { "kilocode/custom-model": { alias: "My Alias" } },
          },
        },
        models: {
          providers: {
            kilocode: {
              models: [
                {
                  ...CATALOG_MODEL_ROW,
                  id: "custom-model",
                  headers: { "X-KiloCode-OrganizationId": "org-123" },
                },
              ],
            },
          },
        },
      },
    });
    const error = await method.run(ctx).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderAuthFailure);
    expect(error).toMatchObject({ reason: "client_misconfigured", recovery: "admin" });
    expect((error as ProviderAuthFailure).providerDetail).toMatch(
      /selected model.*OrganizationId.*open Models/u,
    );
    expect(guardedFetch).not.toHaveBeenCalled();
  });

  it("rejects a selected model with a custom baseUrl before consent", async () => {
    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    const { ctx } = authContext({
      config: {
        agents: { defaults: { model: { primary: "kilocode/custom-model" } } },
        models: {
          providers: {
            kilocode: {
              models: [
                {
                  ...CATALOG_MODEL_ROW,
                  id: "custom-model",
                  baseUrl: "https://custom.example/v1",
                },
              ],
            },
          },
        },
      },
    });
    const error = await method.run(ctx).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderAuthFailure);
    expect(error).toMatchObject({ reason: "client_misconfigured", recovery: "admin" });
    expect((error as ProviderAuthFailure).providerDetail).toMatch(
      /selected model.*custom baseUrl.*open Models/u,
    );
    expect(guardedFetch).not.toHaveBeenCalled();
  });

  it("rejects the replace-mode starter model organization header before consent", async () => {
    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    const { ctx } = authContext({
      config: {
        models: {
          mode: "replace",
          providers: {
            kilocode: {
              models: [
                {
                  ...CATALOG_MODEL_ROW,
                  id: "custom-model",
                  headers: { "X-KiloCode-OrganizationId": "org-123" },
                },
              ],
            },
          },
        },
      },
    });
    const error = await method.run(ctx).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderAuthFailure);
    expect(error).toMatchObject({ reason: "client_misconfigured", recovery: "admin" });
    expect((error as ProviderAuthFailure).providerDetail).toMatch(
      /default Kilo model.*OrganizationId.*open Models/u,
    );
    expect(guardedFetch).not.toHaveBeenCalled();
  });

  it("rejects a profile-qualified alias primary organization header before consent", async () => {
    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    const { ctx } = authContext({
      config: {
        agents: {
          defaults: {
            model: { primary: "TeamKilo@kilocode:manual" },
            models: { "kilocode/custom-model": { alias: "TeamKilo" } },
          },
        },
        models: {
          providers: {
            kilocode: {
              models: [
                {
                  ...CATALOG_MODEL_ROW,
                  id: "custom-model",
                  headers: { "X-KiloCode-OrganizationId": "org-123" },
                },
              ],
            },
          },
        },
      },
    });
    const error = await method.run(ctx).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderAuthFailure);
    expect(error).toMatchObject({ reason: "client_misconfigured", recovery: "admin" });
    expect((error as ProviderAuthFailure).providerDetail).toMatch(
      /selected model.*OrganizationId.*open Models/u,
    );
    expect(guardedFetch).not.toHaveBeenCalled();
  });

  it("preserves an authored starter alias during replace-mode onboarding", async () => {
    reply(DEVICE_PAYLOAD);
    reply(issuedTokens());
    reply(profilePayload());
    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    const { ctx } = authContext({
      config: {
        agents: {
          defaults: { models: { "kilocode/custom-model": { alias: "TeamKilo" } } },
        },
        models: {
          mode: "replace",
          providers: {
            kilocode: {
              api: "openai-responses",
              baseUrl: "https://ai-gateway.kilo.ai/api/v1",
              models: [{ ...CATALOG_MODEL_ROW, id: "custom-model" }],
            },
          },
        },
      },
    });
    const pending = method.run(ctx);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(100);
    const result = await pending;
    expect(result.profiles).toHaveLength(1);
    expect(result.defaultModel).toBe("kilocode/custom-model");
    expect(result.configPatch?.agents?.defaults?.models?.["kilocode/custom-model"]).toMatchObject({
      alias: "TeamKilo",
    });
    expect(
      result.configPatch?.agents?.defaults?.models?.[`kilocode/${KILOCODE_DEFAULT_MODEL_ID}`],
    ).toBeUndefined();
  });

  it("rejects a version-suffixed selected model organization header before consent", async () => {
    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    const { ctx } = authContext({
      config: {
        agents: { defaults: { model: { primary: "kilocode/team-model@20261210" } } },
        models: {
          providers: {
            kilocode: {
              models: [
                {
                  ...CATALOG_MODEL_ROW,
                  id: "team-model@20261210",
                  headers: { "X-KiloCode-OrganizationId": "org-123" },
                },
              ],
            },
          },
        },
      },
    });
    const error = await method.run(ctx).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderAuthFailure);
    expect(error).toMatchObject({ reason: "client_misconfigured", recovery: "admin" });
    expect((error as ProviderAuthFailure).providerDetail).toMatch(
      /selected model.*OrganizationId.*open Models/u,
    );
    expect(guardedFetch).not.toHaveBeenCalled();
  });

  it("rejects a provider-qualified alias organization header before consent", async () => {
    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    const { ctx } = authContext({
      config: {
        agents: {
          defaults: {
            model: { primary: "kilocode/TeamKilo" },
            models: { "kilocode/team-model": { alias: "TeamKilo" } },
          },
        },
        models: {
          providers: {
            kilocode: {
              models: [
                {
                  ...CATALOG_MODEL_ROW,
                  id: "team-model",
                  headers: { "X-KiloCode-OrganizationId": "org-123" },
                },
              ],
            },
          },
        },
      },
    });
    const error = await method.run(ctx).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderAuthFailure);
    expect(error).toMatchObject({ reason: "client_misconfigured", recovery: "admin" });
    expect((error as ProviderAuthFailure).providerDetail).toMatch(
      /selected model.*OrganizationId.*open Models/u,
    );
    expect(guardedFetch).not.toHaveBeenCalled();
  });

  it.each([
    { setDefault: true, blocked: "starter", rejected: true },
    { setDefault: true, blocked: "team", rejected: false },
    { setDefault: false, blocked: "kilocode/team", rejected: false },
    { setDefault: false, blocked: "team", rejected: true },
  ])("preflights the effective row: %o", async ({ setDefault, blocked, rejected }) => {
    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    const row = (id: string) => ({
      ...CATALOG_MODEL_ROW,
      id,
      ...(id === blocked ? { headers: { "X-KiloCode-OrganizationId": "org-123" } } : {}),
    });
    const models = setDefault ? [row("starter"), row("team")] : [row("kilocode/team"), row("team")];
    const { ctx } = authContext({
      opts: setDefault ? { setDefault } : undefined,
      config: {
        agents: { defaults: { model: { primary: "kilocode/team" } } },
        models: { mode: "replace", providers: { kilocode: { models } } },
      },
    });
    if (rejected) {
      await expect(method.run(ctx)).rejects.toMatchObject({
        reason: "client_misconfigured",
        providerDetail: expect.stringContaining("X-KiloCode-OrganizationId"),
      });
      expect(guardedFetch).not.toHaveBeenCalled();
      return;
    }
    reply(DEVICE_PAYLOAD);
    reply(issuedTokens());
    reply(profilePayload());
    const [result] = await Promise.all([method.run(ctx), vi.advanceTimersByTimeAsync(100)]);
    expect(result.profiles[0]?.credential.type).toBe("oauth");
    if (setDefault) {
      expect(result.defaultModel).toBe("kilocode/starter");
    }
  });

  it("uses the host's effective model headers instead of the first matching row", async () => {
    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    const first = { ...CATALOG_MODEL_ROW, id: "team" };
    const effective = { ...first, headers: { "X-KiloCode-OrganizationId": "fixture" } };
    const { ctx } = authContext({
      config: {
        agents: { defaults: { model: "kilocode/team" } },
        models: { providers: { kilocode: { models: [first, effective] } } },
      },
      resolveConfiguredModel: (id, model) =>
        id === "kilocode" && model === "team" ? effective : undefined,
    });
    await expect(method.run(ctx)).rejects.toMatchObject({
      reason: "client_misconfigured",
      providerDetail: expect.stringContaining("OrganizationId"),
    });
    expect(guardedFetch).not.toHaveBeenCalled();
  });

  it.each(["openai/primary", "kilocode/legacy@kilocode:manual"])(
    "keeps %s and permits a secondary OAuth route despite an incompatible starter",
    async (primary) => {
      const provider = await registerSingleProviderPlugin(plugin);
      const method = provider.auth!.find((entry) => entry.id === "oauth")!;
      const { ctx } = authContext({
        existingProfiles: [
          {
            profileId: "kilocode:manual",
            credential: { type: "api_key", provider: "kilocode", key: "fixture" },
          },
        ],
        config: {
          agents: { defaults: { model: { primary } } },
          models: {
            providers: {
              kilocode: {
                models: [
                  {
                    ...CATALOG_MODEL_ROW,
                    id: KILOCODE_DEFAULT_MODEL_ID,
                    headers: { "X-KiloCode-OrganizationId": "fixture" },
                  },
                  { ...CATALOG_MODEL_ROW, id: "secondary" },
                ],
              },
            },
          },
        },
      });
      reply(DEVICE_PAYLOAD);
      reply(issuedTokens());
      reply(profilePayload());
      const [result] = await Promise.all([method.run(ctx), vi.advanceTimersByTimeAsync(100)]);
      expect(result.profiles[0]?.credential.type).toBe("oauth");
      expect(result.configPatch?.agents?.defaults?.model).toEqual({ primary });
    },
  );

  it("allows an incompatible starter when plain login retains a compatible Kilo primary", async () => {
    reply(DEVICE_PAYLOAD);
    reply(issuedTokens());
    reply(profilePayload());

    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    const { ctx } = authContext({
      config: {
        agents: { defaults: { model: { primary: "kilocode/compatible-model" } } },
        models: {
          mode: "replace",
          providers: {
            kilocode: {
              models: [
                {
                  ...CATALOG_MODEL_ROW,
                  id: "team-starter",
                  headers: { "X-KiloCode-OrganizationId": "org-123" },
                },
                { ...CATALOG_MODEL_ROW, id: "compatible-model", headers: {} },
              ],
            },
          },
        },
      },
    });
    const pending = method.run(ctx);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(100);
    const result = await pending;
    expect(result.profiles).toHaveLength(1);
    expect(guardedFetch).toHaveBeenCalled();
  });

  it("allows an incompatible starter on credential-only login with a Kilo primary", async () => {
    reply(DEVICE_PAYLOAD);
    reply(issuedTokens());
    reply(profilePayload());
    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    const { ctx } = authContext({
      credentialOnly: true,
      config: {
        agents: { defaults: { model: { primary: "kilocode/compatible-model" } } },
        models: {
          mode: "replace",
          providers: {
            kilocode: {
              models: [
                {
                  ...CATALOG_MODEL_ROW,
                  id: "team-starter",
                  headers: { "X-KiloCode-OrganizationId": "org-123" },
                },
                { ...CATALOG_MODEL_ROW, id: "compatible-model", headers: {} },
              ],
            },
          },
        },
      },
    });
    const pending = method.run(ctx);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(100);
    const result = await pending;
    expect(result.profiles).toHaveLength(1);
  });

  it("rejects a profile-pinned OAuth primary model header on credential-only login", async () => {
    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    const { ctx } = authContext({
      credentialOnly: true,
      existingProfiles: [{ profileId: "kilocode:manual", credential: storedCredential() }],
      config: {
        agents: { defaults: { model: { primary: "kilocode/team-legacy@kilocode:manual" } } },
        models: {
          providers: {
            kilocode: {
              models: [
                {
                  ...CATALOG_MODEL_ROW,
                  id: "team-legacy",
                  headers: { "X-KiloCode-OrganizationId": "org-123" },
                },
              ],
            },
          },
        },
      },
    });
    const error = await method.run(ctx).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderAuthFailure);
    expect(error).toMatchObject({ reason: "client_misconfigured", recovery: "admin" });
    expect((error as ProviderAuthFailure).providerDetail).toMatch(
      /selected model.*OrganizationId.*open Models/u,
    );
    expect(guardedFetch).not.toHaveBeenCalled();
  });

  it("allows a profile-pinned API-key primary model header on credential-only login", async () => {
    reply(DEVICE_PAYLOAD);
    reply(issuedTokens());
    reply(profilePayload());
    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    const { ctx } = authContext({
      credentialOnly: true,
      existingProfiles: [
        {
          profileId: "kilocode:manual",
          credential: { type: "api_key", provider: "kilocode", key: "legacy-key" },
        },
      ],
      config: {
        agents: { defaults: { model: { primary: "kilocode/team-legacy@kilocode:manual" } } },
        models: {
          providers: {
            kilocode: {
              models: [
                {
                  ...CATALOG_MODEL_ROW,
                  id: "team-legacy",
                  headers: { "X-KiloCode-OrganizationId": "org-123" },
                },
              ],
            },
          },
        },
      },
    });
    const pending = method.run(ctx);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(100);
    const result = await pending;
    expect(result.profiles).toHaveLength(1);
  });

  it("uses the provider's Messages API when checking a versionless model endpoint", async () => {
    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    const { ctx } = authContext({
      config: {
        agents: { defaults: { model: "kilocode/team" } },
        models: {
          providers: {
            kilocode: {
              api: "anthropic-messages",
              models: [
                {
                  ...CATALOG_MODEL_ROW,
                  id: "team",
                  api: undefined,
                  baseUrl: "https://ai-gateway.kilo.ai/api",
                },
              ],
            },
          },
        },
      },
    });
    reply(DEVICE_PAYLOAD);
    reply(issuedTokens());
    reply(profilePayload());
    const [result] = await Promise.all([method.run(ctx), vi.advanceTimersByTimeAsync(100)]);
    expect(result.profiles[0]?.credential.type).toBe("oauth");
  });

  it("allows a custom provider baseUrl when the primary model overrides it", async () => {
    reply(DEVICE_PAYLOAD);
    reply(issuedTokens());
    reply(profilePayload());
    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    const { ctx } = authContext({
      credentialOnly: true,
      config: {
        agents: { defaults: { model: { primary: "kilocode/oauth-model" } } },
        models: {
          providers: {
            kilocode: {
              baseUrl: "https://custom.example/v1",
              models: [
                {
                  ...CATALOG_MODEL_ROW,
                  id: "oauth-model",
                  baseUrl: "https://ai-gateway.kilo.ai/api/v1",
                },
              ],
            },
          },
        },
      },
    });
    const pending = method.run(ctx);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(100);
    const result = await pending;
    expect(result.profiles).toHaveLength(1);
  });

  it("rejects a custom provider baseUrl when the only model override is unusable", async () => {
    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    const { ctx } = authContext({
      credentialOnly: true,
      config: {
        agents: { defaults: { model: { primary: "openai/gpt-5" } } },
        models: {
          providers: {
            kilocode: {
              baseUrl: "https://custom.example/v1",
              models: [
                {
                  ...CATALOG_MODEL_ROW,
                  id: "oauth-model",
                  baseUrl: "https://ai-gateway.kilo.ai/api/v1",
                  headers: { "X-KiloCode-OrganizationId": "org-123" },
                },
              ],
            },
          },
        },
      },
    });
    const error = await method.run(ctx).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderAuthFailure);
    expect(error).toMatchObject({ reason: "client_misconfigured", recovery: "admin" });
    expect((error as ProviderAuthFailure).providerDetail).toMatch(/custom baseUrl.*open Models/u);
    expect(guardedFetch).not.toHaveBeenCalled();
  });

  it("does not match an Organization credential to a Personal credential with the same subject", async () => {
    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    const personal = storedCredential({ accountId: formatKilocodeAccountId("account-123", "") });
    const organization = storedCredential();
    expect(method.matchesPersonalAccount!(personal, organization)).toBe(false);
    expect(method.matchesPersonalAccount!(organization, personal)).toBe(false);
    expect(method.matchesPersonalAccount!(organization, storedCredential())).toBe(true);
    expect(
      method.matchesPersonalAccount!(
        personal,
        storedCredential({ accountId: formatKilocodeAccountId("account-123", "") }),
      ),
    ).toBe(true);
  });
});

describe("org-scoped accountId persistence", () => {
  it("encodes (subject, organizationId) collision-free and parses it back", () => {
    expect(parseKilocodeAccountId(formatKilocodeAccountId("account-123", "org-456"))).toEqual({
      subject: "account-123",
      organizationId: "org-456",
      encoded: true,
    });
    expect(parseKilocodeAccountId(formatKilocodeAccountId("account-123", ""))).toEqual({
      subject: "account-123",
      organizationId: "",
      encoded: true,
    });
    expect(formatKilocodeAccountId("a&org=org-456", "")).not.toBe(
      formatKilocodeAccountId("a", "org-456"),
    );
    expect(parseKilocodeAccountId("account-123")).toEqual({
      subject: "account-123",
      organizationId: "",
      encoded: false,
    });
  });

  it("emits documented keys only and keeps Personal vs Organization distinct after JSON round-trip", async () => {
    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    const loginCredential = async (organization: unknown) => {
      reply(DEVICE_PAYLOAD);
      reply(issuedTokens());
      reply(profilePayload({ organization }));
      const { ctx } = authContext({ credentialOnly: true });
      const pending = method.run(ctx);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(100);
      const result = await pending;
      return result.profiles[0]!.credential;
    };
    const organizationCredential = await loginCredential({ id: "org-456", name: "Acme" });
    const personalCredential = await loginCredential(null);
    expectDocumentedOAuthCredential(organizationCredential);
    expectDocumentedOAuthCredential(personalCredential);
    expect(organizationCredential).toMatchObject({
      accountId: formatKilocodeAccountId("account-123", "org-456"),
    });
    expect(personalCredential).toMatchObject({
      accountId: formatKilocodeAccountId("account-123", ""),
    });

    const roundTrippedOrganization = structuredClone(organizationCredential);
    const roundTrippedPersonal = structuredClone(personalCredential);
    expectDocumentedOAuthCredential(roundTrippedOrganization);
    expectDocumentedOAuthCredential(roundTrippedPersonal);
    expect(method.matchesPersonalAccount!(personalCredential, roundTrippedOrganization)).toBe(
      false,
    );
    expect(method.matchesPersonalAccount!(organizationCredential, roundTrippedPersonal)).toBe(
      false,
    );
    expect(method.matchesPersonalAccount!(personalCredential, roundTrippedPersonal)).toBe(true);
    expect(method.matchesPersonalAccount!(organizationCredential, roundTrippedOrganization)).toBe(
      true,
    );
  });
});
