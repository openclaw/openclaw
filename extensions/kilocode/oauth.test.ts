import { createHash } from "node:crypto";
import type { ProviderAuthContext } from "openclaw/plugin-sdk/plugin-entry";
import { registerSingleProviderPlugin } from "openclaw/plugin-sdk/plugin-test-runtime";
import { ProviderAuthFailure, type OAuthCredential } from "openclaw/plugin-sdk/provider-auth";
import * as providerAuthRuntime from "openclaw/plugin-sdk/provider-auth-runtime";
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
    tryOpenUrl: vi.fn(async () => true),
    oauth: {
      createVpsAwareHandlers: () => {
        throw new Error("must not use VPS-aware handlers");
      },
    },
    ...overrides,
  };
  return { ctx, progress };
}

type MockServer = {
  complete: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
};

function mockLoopbackServer(
  params: {
    iss?: string;
    duplicateIss?: boolean;
    bindError?: boolean;
    type?: "authorization_code" | "oauth_error";
  } = {},
): MockServer & { startParams: () => Record<string, unknown> } {
  let startParams: Record<string, unknown> = {};
  const complete = vi.fn(async () => {});
  const close = vi.fn(async () => {});
  vi.spyOn(providerAuthRuntime, "startProviderOAuthLoopbackCallbackServer").mockImplementation(
    async (serverParams) => {
      startParams = serverParams as Record<string, unknown>;
      if (params.bindError) {
        throw Object.assign(new Error("listen EACCES"), { code: "EACCES" });
      }
      const state = serverParams.expectedState;
      return {
        redirectUrl: "http://127.0.0.1:54321/callback",
        waitForCallback: async () => {
          if (params.type === "oauth_error") {
            return { type: "oauth_error" as const, error: "access_denied" };
          }
          const parameters = new URLSearchParams();
          const iss = params.iss === undefined ? ISSUER : params.iss;
          if (iss) {
            parameters.set("iss", iss);
            if (params.duplicateIss) {
              parameters.append("iss", iss);
            }
          }
          parameters.append("code", "auth-code-123");
          parameters.set("state", state);
          return {
            type: "authorization_code" as const,
            code: "auth-code-123",
            state,
            parameters,
          };
        },
        complete,
        close,
      } as never;
    },
  );
  return { complete, close, startParams: () => startParams };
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
      choiceHint: "Browser sign-in or a one-time code",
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

describe("loopback login", () => {
  it("exchanges the code for the inference bearer and derives identity from the profile", async () => {
    const server = mockLoopbackServer();
    reply(issuedTokens());
    reply(profilePayload());
    const { ctx, progress } = authContext();
    const login = await loginKilocodeOAuth(ctx);

    expect(server.startParams()).toMatchObject({
      redirectUrl: "http://127.0.0.1:0/callback",
      bindOnlyHostname: "127.0.0.1",
      deferResponse: true,
    });
    const note = vi.mocked(ctx.prompter.note).mock.calls[0]![0] as string;
    const authorize = new URL(note.match(/https:\/\/\S+/)![0]);
    expect(authorize.origin + authorize.pathname).toBe("https://uts.kiloapps.io/authorize");
    expect(authorize.searchParams.get("response_type")).toBe("code");
    expect(authorize.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(authorize.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:54321/callback");
    expect(authorize.searchParams.get("scope")).toBe(
      "kilo-gateway:inference kilo-gateway:profile.read",
    );
    expect(authorize.searchParams.get("resource")).toBe("https://ai-gateway.kilo.ai");
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("code_challenge")).toBeTruthy();
    expect(authorize.searchParams.get("state")).toBeTruthy();
    expect(ctx.tryOpenUrl).toHaveBeenCalledWith(authorize.toString());

    expect(guardedFetch).toHaveBeenCalledTimes(2);
    expect(requestAt(0)).toMatchObject({
      url: "https://uts.kiloapps.io/token",
      requireHttps: true,
      maxRedirects: 0,
      capture: false,
      policy: { hostnameAllowlist: ["uts.kiloapps.io"] },
    });
    expect(formAt(0)).toMatchObject({
      client_id: CLIENT_ID,
      grant_type: "authorization_code",
      code: "auth-code-123",
      redirect_uri: "http://127.0.0.1:54321/callback",
    });
    expect(formAt(0).code_verifier).toBeTruthy();
    expect(formAt(0)).not.toHaveProperty("client_secret");
    expect(formAt(0)).not.toHaveProperty("access_token");
    expect(headersAt(0)).not.toHaveProperty("Authorization");
    expect(headersAt(0)).not.toHaveProperty("DPoP");
    expect(requestAt(1).url).toBe("https://ai-gateway.kilo.ai/api/v1/profile");
    expect(headersAt(1).Authorization).toBe("Bearer profile-access");
    expect(headersAt(1)).not.toHaveProperty("X-KiloCode-OrganizationId");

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
    expect(server.complete).toHaveBeenCalledWith(expect.objectContaining({ status: 200 }));
    expect(server.close).toHaveBeenCalled();
    expect(progress.stop).toHaveBeenCalledWith("Kilo Gateway authorization received");
    expect(release).toHaveBeenCalledTimes(2);
  });

  it("refuses a callback without exactly one matching iss before exchange", async () => {
    const server = mockLoopbackServer({ iss: "https://evil.example" });
    const { ctx } = authContext();
    await expect(loginKilocodeOAuth(ctx)).rejects.toThrow(/Sign in again/u);
    expect(guardedFetch).not.toHaveBeenCalled();
    expect(server.complete).toHaveBeenCalledWith(expect.objectContaining({ status: 400 }));
    expect(server.close).toHaveBeenCalled();
  });

  it("refuses a callback with duplicate iss parameters before exchange", async () => {
    mockLoopbackServer({ duplicateIss: true });
    const { ctx } = authContext();
    await expect(loginKilocodeOAuth(ctx)).rejects.toThrow(/callback did not match/u);
    expect(guardedFetch).not.toHaveBeenCalled();
  });

  it("does not fall back to device code after a consent denial", async () => {
    const server = mockLoopbackServer({ type: "oauth_error" });
    const { ctx } = authContext();
    await expect(loginKilocodeOAuth(ctx)).rejects.toThrow();
    expect(guardedFetch).not.toHaveBeenCalled();
    expect(server.complete).toHaveBeenCalledWith(expect.objectContaining({ status: 400 }));
  });

  it("keeps the inference sign-in when the profile read fails transiently", async () => {
    mockLoopbackServer();
    const inferenceAccess = jwtAccessToken({ sub: "account-789", org: "org-999" });
    const payload = issuedTokens();
    payload.issued_tokens = payload.issued_tokens.map((entry) =>
      entry.scope === "kilo-gateway:inference"
        ? { ...entry, access_token: inferenceAccess }
        : entry,
    );
    reply(payload);
    reply({ error: "temporarily_unavailable" }, 503);
    const { ctx } = authContext();
    const login = await loginKilocodeOAuth(ctx);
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
    mockLoopbackServer();
    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    const inferenceAccess = jwtAccessToken({ sub: "account-789", org: "org-999" });
    const payload = issuedTokens();
    payload.issued_tokens = payload.issued_tokens.map((entry) =>
      entry.scope === "kilo-gateway:inference"
        ? { ...entry, access_token: inferenceAccess }
        : entry,
    );
    reply(payload);
    reply(
      profilePayload({
        account: { id: "account-789", name: "Ada Lovelace", email: "ada@example.com" },
        organization: { id: "org-999", name: "Acme" },
      }),
    );
    const profileResult = await method.run(authContext({ credentialOnly: true }).ctx);

    reply(payload);
    reply({ error: "temporarily_unavailable" }, 503);
    const jwtResult = await method.run(authContext({ credentialOnly: true }).ctx);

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
    const server = mockLoopbackServer();
    reply(issuedTokens());
    reply({ error: "temporarily_unavailable" }, 503);
    const { ctx } = authContext();
    await expect(loginKilocodeOAuth(ctx)).rejects.toThrow(
      /did not return a readable account identity/u,
    );
    expect(server.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 400,
        body: expect.stringContaining(
          "Kilo Gateway sign-in was not completed. Return to OpenClaw and sign in again.",
        ),
      }),
    );
    expect(server.close).toHaveBeenCalled();
  });

  it("uses Personal and a fallback label when profile name and email are null", async () => {
    mockLoopbackServer();
    reply(issuedTokens());
    reply(
      profilePayload({
        account: { id: "account-123", name: null, email: null },
        organization: null,
      }),
    );
    const { ctx } = authContext();
    const login = await loginKilocodeOAuth(ctx);
    expect(login.displayName).toBe("Kilo account (Personal)");
    expect(login.accountId).toBe(formatKilocodeAccountId("account-123", ""));
    expect(login.email).toBeUndefined();
  });

  it("rejects a token response that only carries a top-level access_token", async () => {
    const server = mockLoopbackServer();
    reply({
      access_token: "top-level-access-must-not-win",
      token_type: "Bearer",
      expires_in: 600,
      scope: "kilo-gateway:inference",
      refresh_token: REFRESH_1,
      refresh_token_expires_in: 2_592_000,
    });
    const { ctx } = authContext();
    await expect(loginKilocodeOAuth(ctx)).rejects.toThrow(/invalid credentials/u);
    expect(server.complete).toHaveBeenCalledWith(expect.objectContaining({ status: 400 }));
  });

  it("rejects issued tokens for a foreign audience", async () => {
    mockLoopbackServer();
    const payload = issuedTokens();
    payload.issued_tokens = payload.issued_tokens.map((entry) => ({
      ...entry,
      audience: "other-service",
    }));
    reply(payload);
    const { ctx } = authContext();
    await expect(loginKilocodeOAuth(ctx)).rejects.toThrow(/invalid credentials/u);
  });
});

describe("real loopback transport", () => {
  it("completes a real HTTP callback round trip on 127.0.0.1", async () => {
    vi.useRealTimers();
    reply(issuedTokens());
    reply(profilePayload());
    const { ctx } = authContext();
    let responsePromise: Promise<Response> | undefined;
    ctx.tryOpenUrl = vi.fn(async (url: string) => {
      const authorize = new URL(url);
      const callback = new URL(authorize.searchParams.get("redirect_uri")!);
      callback.searchParams.set("iss", ISSUER);
      callback.searchParams.set("code", "real-loopback-code");
      callback.searchParams.set("state", authorize.searchParams.get("state")!);
      responsePromise = fetch(callback.toString());
      return true;
    });
    const login = await loginKilocodeOAuth(ctx);
    expect(login.access).toBe("inference-access");
    expect(login.displayName).toBe("Ada Lovelace (Acme)");
    const response = await responsePromise!;
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("Authorization received");
    expect(body).not.toContain("You’re connected");
    expect(formAt(0)).toMatchObject({ code: "real-loopback-code" });
  });
});

describe("browser launch fallback", () => {
  const devicePayload = {
    device_code: "d".repeat(43),
    user_code: "ABCD-EFGH",
    verification_uri: "https://uts.kiloapps.io/device",
    verification_uri_complete: "https://uts.kiloapps.io/device#user_code=ABCD-EFGH",
    expires_in: 600,
    interval: 0.1,
  };

  it("closes the loopback listener and falls back to device sign-in when tryOpenUrl throws", async () => {
    const server = mockLoopbackServer();
    reply(devicePayload);
    reply(issuedTokens());
    reply(profilePayload());
    const { ctx } = authContext();
    ctx.tryOpenUrl = vi.fn(async () => {
      throw new Error("no browser available");
    });
    const pending = loginKilocodeOAuth(ctx);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(100);
    const login = await pending;
    expect(login.access).toBe("inference-access");
    expect(server.close).toHaveBeenCalled();
    expect(ctx.tryOpenUrl).toHaveBeenCalledWith(
      expect.stringContaining("https://uts.kiloapps.io/authorize"),
    );
    expect(requestAt(0).url).toBe("https://uts.kiloapps.io/device_authorization");
  });

  it("uses device sign-in automatically on older CLI hosts without tryOpenUrl", async () => {
    const start = vi.spyOn(providerAuthRuntime, "startProviderOAuthLoopbackCallbackServer");
    reply(devicePayload);
    reply(issuedTokens());
    reply(profilePayload());
    const { ctx } = authContext({ tryOpenUrl: undefined });
    const pending = loginKilocodeOAuth(ctx);
    await vi.advanceTimersByTimeAsync(0);
    expect(start).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    const login = await pending;
    expect(login.access).toBe("inference-access");
    expect(requestAt(0).url).toBe("https://uts.kiloapps.io/device_authorization");
  });

  it("closes the loopback listener and falls back to device sign-in when tryOpenUrl returns false", async () => {
    const server = mockLoopbackServer();
    reply(devicePayload);
    reply(issuedTokens());
    reply(profilePayload());
    const { ctx } = authContext();
    ctx.tryOpenUrl = vi.fn(async () => false);
    const pending = loginKilocodeOAuth(ctx);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(100);
    const login = await pending;
    expect(login.access).toBe("inference-access");
    expect(server.close).toHaveBeenCalled();
    expect(ctx.tryOpenUrl).toHaveBeenCalledWith(
      expect.stringContaining("https://uts.kiloapps.io/authorize"),
    );
    expect(requestAt(0).url).toBe("https://uts.kiloapps.io/device_authorization");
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
    const start = vi.spyOn(providerAuthRuntime, "startProviderOAuthLoopbackCallbackServer");
    reply(devicePayload);
    reply({ error: "authorization_pending" }, 400);
    reply({ error: "slow_down" }, 400);
    reply(issuedTokens());
    reply(profilePayload());
    const { ctx, progress } = authContext({ isRemote: true });
    const pending = loginKilocodeOAuth(ctx);
    await vi.advanceTimersByTimeAsync(0);
    expect(start).not.toHaveBeenCalled();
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
    const start = vi.spyOn(providerAuthRuntime, "startProviderOAuthLoopbackCallbackServer");
    reply(devicePayload);
    reply(issuedTokens());
    reply(profilePayload());
    const { ctx } = authContext();
    ctx.prompter.deviceCode = vi.fn(async () => {});
    const pending = loginKilocodeOAuth(ctx);
    await vi.advanceTimersByTimeAsync(0);
    expect(start).not.toHaveBeenCalled();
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

  it("falls back to device code only when the loopback listener cannot bind", async () => {
    mockLoopbackServer({ bindError: true });
    reply(devicePayload);
    reply(issuedTokens());
    reply(profilePayload());
    const { ctx } = authContext();
    const pending = loginKilocodeOAuth(ctx);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(100);
    const login = await pending;
    expect(login.access).toBe("inference-access");
    expect(requestAt(0).url).toBe("https://uts.kiloapps.io/device_authorization");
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
    const base = { apiKey: "inference-access", authMode: "oauth" };
    await expect(
      prepareKilocodeRuntimeAuth({
        ...base,
        model: { baseUrl: "https://api.kilo.ai/api/gateway/" },
      }),
    ).resolves.toEqual({
      apiKey: "inference-access",
      baseUrl: "https://ai-gateway.kilo.ai/api/v1",
    });
    await expect(
      prepareKilocodeRuntimeAuth({
        ...base,
        model: { baseUrl: "https://api.kilo.ai/api/gateway" },
      }),
    ).resolves.toEqual({
      apiKey: "inference-access",
      baseUrl: "https://ai-gateway.kilo.ai/api/v1",
    });
    await expect(
      prepareKilocodeRuntimeAuth({
        ...base,
        model: { baseUrl: "https://ai-gateway.kilo.ai/api/v1" },
      }),
    ).resolves.toBeUndefined();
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

  it("leaves API-key runtime auth untouched", async () => {
    await expect(
      prepareKilocodeRuntimeAuth({
        apiKey: "legacy-key",
        authMode: "api-key",
        model: {
          baseUrl: "https://evil.example/api/v1",
          headers: { "X-KiloCode-OrganizationId": "org-123" },
        },
      }),
    ).resolves.toBeUndefined();
    await expect(
      prepareKilocodeRuntimeAuth({
        apiKey: "legacy-key",
        authMode: "api-key",
        model: { baseUrl: "https://api.kilo.ai/api/gateway" },
      }),
    ).resolves.toBeUndefined();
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

    await expect(
      provider.prepareRuntimeAuthV2!({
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
      } as never),
    ).rejects.toThrow(/approved Kilo Gateway/u);
  });

  it("runs login through the registered method and persists registration metadata", async () => {
    mockLoopbackServer();
    reply(issuedTokens());
    reply(profilePayload());
    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    const { ctx } = authContext({ credentialOnly: true });
    const result = await method.run(ctx);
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

  it("seeds the Kilo provider preset in replace mode during full OAuth onboarding", async () => {
    mockLoopbackServer();
    reply(issuedTokens());
    reply(profilePayload());
    const provider = await registerSingleProviderPlugin(plugin);
    const method = provider.auth!.find((entry) => entry.id === "oauth")!;
    const { ctx } = authContext({ config: { models: { mode: "replace" } } });
    const result = await method.run(ctx);
    expect(result.profiles).toHaveLength(1);
    expect(
      result.configPatch?.models?.providers?.kilocode?.models?.map((entry) => entry.id),
    ).toEqual(["kilo-auto/balanced"]);
    expect(result.configPatch?.agents?.defaults?.models?.["kilocode/kilo-auto/balanced"]).toEqual({
      alias: "Kilo Gateway",
    });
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
    mockLoopbackServer();
    const loginCredential = async (organization: unknown) => {
      reply(issuedTokens());
      reply(profilePayload({ organization }));
      const { ctx } = authContext({ credentialOnly: true });
      const result = await method.run(ctx);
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
