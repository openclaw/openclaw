import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { ProviderAuthContext } from "openclaw/plugin-sdk/plugin-entry";
import type { OAuthCredential } from "openclaw/plugin-sdk/provider-auth";
import { isRecoverableOAuthRefreshFailure } from "openclaw/plugin-sdk/provider-oauth-runtime";
import {
  resolvePinnedHostnameWithPolicy,
  SsrFBlockedError,
} from "openclaw/plugin-sdk/ssrf-runtime";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const request = vi.hoisted(() => vi.fn());
vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>()),
  fetchWithSsrFGuard: request,
}));

import { buildOpenAIProvider } from "./openai-provider.js";
import { buildOpenAISetupProvider } from "./setup-api.js";
import { loginTokenSharing, refreshTokenSharingCredential } from "./token-sharing-oauth.runtime.js";
import {
  IDENTITY_AUTH_FLOW,
  TOKEN_SHARING_AUTH_FLOW,
  TOKEN_SHARING_CLIENT_ID,
  TOKEN_SHARING_ISSUER,
  TOKEN_SHARING_LEGACY_SCOPE,
  TOKEN_SHARING_RESOURCE,
  TOKEN_SHARING_SCOPE,
} from "./token-sharing.js";

const clientId = "test-public-client";
const accountId = (subject: string) =>
  createHash("sha256").update(`${TOKEN_SHARING_ISSUER}\0${clientId}\0${subject}`).digest("hex");
const jwt = (payload: Record<string, unknown>) =>
  `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.synthetic`;
const oauthResponse = (body: unknown, status = 200) => ({
  response: Response.json(body, { status }),
  release: vi.fn(async () => undefined),
});
const exchangeForm = () =>
  request.mock.calls.find(([params]) => params.init?.method === "POST")![0].init
    .body as URLSearchParams;
const callbackStatus = async () => (await callbackResponse!).status;
const mockTokens = (body: Record<string, unknown>, status = 200) =>
  request.mockResolvedValue(oauthResponse(body, status));

function existingCredential(overrides: Partial<OAuthCredential> = {}): OAuthCredential {
  return {
    type: "oauth",
    provider: "openai",
    access: "old-access",
    refresh: "old-refresh",
    expires: 0,
    clientId,
    accountId: accountId("user-1"),
    issuer: TOKEN_SHARING_ISSUER,
    tokenEndpoint: `${TOKEN_SHARING_ISSUER}/api/accounts/oauth/token`,
    authFlow: TOKEN_SHARING_AUTH_FLOW,
    ...overrides,
  };
}

async function expectConnected(result: Awaited<ReturnType<typeof loginTokenSharing>>) {
  expect(result.profiles).toHaveLength(1);
  expect(result.profiles[0]?.credential).toMatchObject({
    access: "opaque-test-access",
    authFlow: TOKEN_SHARING_AUTH_FLOW,
  });
  expect(await callbackStatus()).toBe(200);
}
let keys: Awaited<ReturnType<typeof generateKeyPair>>;
let jwks: { keys: Awaited<ReturnType<typeof exportJWK>>[] };
let authorization: URL;
let callbackResponse: Promise<Response> | undefined;
let grantScope: string;
let callbackError: string | undefined;
let callbackClientIds: string[];
let identity: { aud: string; sub: string; nonce?: string; email?: string };

beforeAll(async () => {
  keys = await generateKeyPair("RS256");
  jwks = { keys: [{ ...(await exportJWK(keys.publicKey)), kid: "test-key" }] };
});

async function identityToken() {
  return new SignJWT({
    ...identity,
    nonce: identity.nonce ?? authorization.searchParams.get("nonce"),
  })
    .setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .setIssuer(TOKEN_SHARING_ISSUER)
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(keys.privateKey);
}

function context(overrides: Partial<ProviderAuthContext> = {}): ProviderAuthContext {
  const callbackOwner = new AbortController();
  return {
    signal: callbackOwner.signal,
    prompter: {
      note: vi.fn(async () => undefined),
      text: vi.fn(() => new Promise<string>(() => {})),
      select: vi.fn(async ({ initialValue }: { initialValue: string }) => initialValue),
    },
    existingProfiles: [
      {
        profileId: "openai:existing",
        credential: existingCredential(),
      },
    ],
    openUrl: async (url: string) => {
      authorization = new URL(url);
      const callback = new URL(authorization.searchParams.get("redirect_uri")!);
      callback.searchParams.set("state", authorization.searchParams.get("state")!);
      callback.searchParams.set(callbackError ? "error" : "code", callbackError ?? "test-code");
      for (const id of callbackClientIds) {
        callback.searchParams.append("client_id", id);
      }
      callback.hostname = "127.0.0.1";
      callbackResponse = fetch(callback);
      void callbackResponse.catch((error: unknown) => callbackOwner.abort(error));
    },
    isRemote: false,
    assertCurrent: vi.fn(),
    ...overrides,
  } as unknown as ProviderAuthContext;
}

function reconnectContext(
  credential: OAuthCredential,
  state: "without-id-token" | "legacy" | "unbound",
) {
  return context({
    existingProfiles: [
      {
        profileId: "openai:my-account",
        credential: {
          ...credential,
          ...(state !== "without-id-token" && { accountId: undefined }),
          ...(state !== "legacy" && { idToken: undefined }),
        },
      },
    ],
  });
}

function oauthCredential(result: Awaited<ReturnType<typeof loginTokenSharing>>) {
  const credential = result.profiles[0]!.credential;
  if (credential.type !== "oauth") {
    throw new Error("Expected OAuth");
  }
  return credential;
}
async function loginCredential() {
  return oauthCredential(await loginTokenSharing(context()));
}

async function expectRejected(ctx: ProviderAuthContext, message?: string) {
  await expect(loginTokenSharing(ctx)).rejects.toThrow(message);
  expect(await callbackStatus()).toBe(400);
}

function cancellableContext() {
  const controller = new AbortController();
  const ctx = context();
  ctx.signal = AbortSignal.any([ctx.signal!, controller.signal]);
  return { controller, ctx };
}

beforeEach(() => {
  request.mockReset();
  grantScope = TOKEN_SHARING_SCOPE;
  identity = { aud: clientId, sub: "user-1" };
  callbackError = undefined;
  callbackResponse = undefined;
  callbackClientIds = [];
  request.mockImplementation(async (params) => {
    params.beforeRequest?.();
    const body = params.url.endsWith("jwks.json")
      ? jwks
      : {
          access_token: "opaque-test-access",
          refresh_token: "test-refresh",
          expires_in: 3600,
          token_type: "Bearer",
          id_token: await identityToken(),
          scope: grantScope,
        };
    return oauthResponse(body);
  });
});

afterEach(async () => {
  await callbackResponse?.then((response) => response.text()).catch(() => undefined);
});

function siwcConfig(enabled?: boolean) {
  return enabled === undefined
    ? {}
    : {
        plugins: {
          entries: { openai: { config: { siwc: { allowRfc2544BenchmarkRange: enabled } } } },
        },
      };
}

describe("ChatGPT token-sharing authorization", () => {
  it.each([
    { enabled: false, posts: 0, recoverable: true },
    { enabled: true, posts: 1, recoverable: false },
  ])(
    "keeps the refresh grant only if the guard blocked dispatch (opt-in $enabled)",
    async ({ enabled, posts, recoverable }) => {
      const { fetchWithSsrFGuard } = await vi.importActual<
        typeof import("openclaw/plugin-sdk/ssrf-runtime")
      >("openclaw/plugin-sdk/ssrf-runtime");
      const provider = buildOpenAIProvider();
      const method = provider.auth.find((entry) => entry.id === "siwc")!;
      const credential = oauthCredential(await method.run(context({ config: siwcConfig(true) })));
      const send = vi.fn(async () => {
        throw new SsrFBlockedError("Synthetic transport failure after dispatch");
      });
      request.mockImplementationOnce((params) =>
        fetchWithSsrFGuard({
          ...params,
          proxyEnv: {},
          lookupFn: async () => [{ address: "198.18.0.2", family: 4 }],
          fetchImpl: send,
        }),
      );
      const error = await provider.refreshOAuth!(credential, siwcConfig(enabled)).catch(
        (cause: unknown) => cause,
      );
      expect(error).toBeInstanceOf(Error);
      expect(send).toHaveBeenCalledTimes(posts);
      expect(isRecoverableOAuthRefreshFailure(error)).toBe(recoverable);
      if (recoverable) {
        expect(error).toMatchObject({
          message: expect.stringMatching(/operator.*auth\.openai\.com.*saved account/iu),
        });
      }
    },
  );

  it("does not replay the refresh grant if signing key retrieval is blocked after the token POST", async () => {
    const credential = await loginCredential();
    const blocked = new SsrFBlockedError("Signing key lookup blocked");
    request
      .mockResolvedValueOnce(
        oauthResponse({
          access_token: "renewed-access",
          refresh_token: "rotated-refresh",
          token_type: "Bearer",
          expires_in: 3600,
          id_token: credential.idToken,
        }),
      )
      .mockRejectedValueOnce(blocked);
    const error = await buildOpenAIProvider().refreshOAuth!(credential).catch(
      (cause: unknown) => cause,
    );
    expect(error).toMatchObject({
      cause: blocked,
      oauthRefreshOutcome: { phase: "after-token-response", outcome: "unknown" },
    });
    expect(isRecoverableOAuthRefreshFailure(error)).toBe(false);
  });

  it.each([
    [undefined, undefined],
    [false, true],
    [true, false],
  ] as const)(
    "scopes RFC 2544 DNS answers to SIWC with sign-in opt-in %s and refresh opt-in %s",
    async (signIn, refresh) => {
      const provider = buildOpenAIProvider();
      const method = provider.auth.find((entry) => entry.id === "siwc")!;
      const credential = oauthCredential(await method.run(context({ config: siwcConfig(signIn) })));
      await provider.refreshOAuth!(credential, siwcConfig(refresh));
      const tokenRequest = "POST https://auth.openai.com/api/accounts/oauth/token";
      const keyRequest = "GET https://auth.openai.com/.well-known/jwks.json";
      expect(
        request.mock.calls.map(([params]) => `${params.init?.method ?? "GET"} ${params.url}`),
      ).toEqual([tokenRequest, keyRequest, tokenRequest, keyRequest]);
      for (const [index, [params]] of request.mock.calls.entries()) {
        const enabled = index < 2 ? signIn : refresh;
        expect(params).toMatchObject({ requireHttps: true, maxRedirects: 0 });
        const resolve = (address: string, host = "auth.openai.com") =>
          resolvePinnedHostnameWithPolicy(host, {
            lookupFn: async () => [{ address, family: address.includes(":") ? 6 : 4 }],
            policy: params.policy,
          });
        if (!enabled) {
          await expect(resolve("198.18.0.5")).rejects.toBeInstanceOf(SsrFBlockedError);
          continue;
        }
        await expect(resolve("198.18.0.5")).resolves.toMatchObject({ addresses: ["198.18.0.5"] });
        await expect(resolve("198.19.255.254")).resolves.toBeDefined();
        await expect(resolve("198.18.0.5", "other.example")).rejects.toBeInstanceOf(
          SsrFBlockedError,
        );
        for (const address of ["127.0.0.1", "10.0.0.1", "169.254.169.254", "fd00::1"]) {
          await expect(resolve(address)).rejects.toBeInstanceOf(SsrFBlockedError);
        }
      }
    },
  );

  it("completes local sign-in with a pasted redirect and no loopback request", async () => {
    const ctx = context({
      openUrl: async (url) => {
        authorization = new URL(url);
      },
    });
    ctx.prompter.text = vi.fn(async () => {
      const callback = new URL(authorization.searchParams.get("redirect_uri")!);
      callback.searchParams.set("state", authorization.searchParams.get("state")!);
      callback.searchParams.set("code", "pasted-code");
      return callback.href;
    });
    const result = await loginTokenSharing(ctx);
    expect(result.profiles).toHaveLength(1);
    expect(result.profiles[0]?.credential).toMatchObject({
      access: "opaque-test-access",
      authFlow: TOKEN_SHARING_AUTH_FLOW,
    });
    expect(ctx.prompter.text).toHaveBeenCalledOnce();
    expect(callbackResponse).toBeUndefined();
    expect(exchangeForm().get("code")).toBe("pasted-code");
  });

  it("aborts the open paste prompt when the local listener completes", async () => {
    const ctx = context();
    let promptSignal: AbortSignal | undefined;
    ctx.prompter.text = vi.fn(({ signal }) => {
      promptSignal = signal;
      return new Promise<string>(() => {});
    });
    await expectConnected(await loginTokenSharing(ctx));
    expect(ctx.prompter.text).toHaveBeenCalledOnce();
    expect(promptSignal?.aborted).toBe(true);
  });

  it.each([
    { name: "delayed response", exp: 1_800_003_600, ttl: 3600, expected: 1_800_003_600_000 },
    { name: "shorter relative lifetime", exp: 1_800_003_600, ttl: 60, expected: 1_800_000_720_000 },
    { name: "already expired JWT", exp: 1_800_000_600, ttl: 3600, expected: 1_800_000_600_000 },
    { name: "opaque token", exp: undefined, opaque: true, ttl: 3600, expected: 1_800_004_260_000 },
    { name: "missing exp", exp: undefined, ttl: 3600, expected: 1_800_004_260_000 },
    { name: "string exp", exp: "1800003600", ttl: 3600, expected: 1_800_004_260_000 },
    { name: "fractional exp", exp: 1_800_003_600.5, ttl: 3600, expected: 1_800_004_260_000 },
    { name: "negative exp", exp: -1, ttl: 3600, expected: 1_800_004_260_000 },
    { name: "unsafe exp", exp: Number.MAX_SAFE_INTEGER, ttl: 3600, expected: 1_800_004_260_000 },
  ])("bounds refreshed credential expiry: $name", async ({ exp, opaque, ttl, expected }) => {
    const credential = existingCredential({
      idToken: jwt({ sub: "user-1" }),
      expires: 1_800_003_600_000,
      grantedScope: TOKEN_SHARING_SCOPE,
    });
    mockTokens({
      access_token: opaque ? "synthetic-opaque-access" : jwt({ exp }),
      expires_in: ttl,
      token_type: "Bearer",
    });
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_800_000_660_000);
    try {
      const refreshed = await refreshTokenSharingCredential(credential);
      expect(refreshed).toMatchObject({ expires: expected, accountId: credential.accountId });
    } finally {
      clock.mockRestore();
    }
  });

  it("delivers the remote browser URL before the sign-in note", async () => {
    const ctx = context();
    const visitBrowser = ctx.openUrl;
    let pendingUrl: string | undefined;
    ctx.isRemote = true;
    ctx.openUrl = async (url) => {
      pendingUrl = url;
    };
    ctx.prompter.openUrl = ctx.openUrl;
    ctx.prompter.note = vi.fn(async (message) => {
      expect(pendingUrl).toBeDefined();
      expect(message).not.toContain(pendingUrl!);
      const { port } = new URL(new URL(pendingUrl!).searchParams.get("redirect_uri")!);
      expect(message).toContain(`${port}:127.0.0.1:${port}`);
      await visitBrowser(pendingUrl!);
    });
    await expectConnected(await loginTokenSharing(ctx));
  });

  it("signs in on a free callback port while another app holds 8080", async () => {
    const occupant = createServer((_request, response) => response.end("other app"));
    await new Promise<void>((resolve) => {
      occupant.once("error", () => resolve());
      occupant.listen(8080, "127.0.0.1", resolve);
    });
    try {
      await expectConnected(await loginTokenSharing(context()));
      const redirectUri = new URL(authorization.searchParams.get("redirect_uri")!);
      expect(redirectUri.hostname).toBe("localhost");
      expect(redirectUri.pathname).toBe("/auth/callback");
      expect(redirectUri.port).not.toBe("8080");
      expect(exchangeForm().get("redirect_uri")).toBe(redirectUri.href);
    } finally {
      await new Promise<void>((resolve) => {
        occupant.close(() => resolve());
      });
    }
  });

  it("restarts a cancelled login without accepting its stale callback", async () => {
    const { controller, ctx } = cancellableContext();
    const opened = createDeferred<URL>();
    ctx.openUrl = async (url) => {
      opened.resolve(new URL(url));
    };
    const login = loginTokenSharing(ctx);
    void login.catch(() => undefined);
    try {
      const previousAuthorization = await opened.promise;
      controller.abort();
      await expect(login).rejects.toThrow();
      expect(request).not.toHaveBeenCalled();

      const nextContext = context();
      const completeNextCallback = nextContext.openUrl;
      nextContext.openUrl = async (url) => {
        const nextAuthorization = new URL(url);
        const previousState = previousAuthorization.searchParams.get("state")!;
        expect(nextAuthorization.searchParams.get("state")).not.toBe(previousState);
        const staleCallback = new URL(nextAuthorization.searchParams.get("redirect_uri")!);
        staleCallback.hostname = "127.0.0.1";
        staleCallback.search = new URLSearchParams({
          code: "cancelled-code",
          state: previousState,
        }).toString();
        const staleResponse = await fetch(staleCallback);
        expect(staleResponse.status).toBe(400);
        await staleResponse.text();
        expect(request).not.toHaveBeenCalled();
        await completeNextCallback(url);
      };
      await expectConnected(await loginTokenSharing(nextContext));
      const exchanges = request.mock.calls.filter(([params]) => params.init?.method === "POST");
      expect(exchanges).toHaveLength(1);
      expect(exchanges[0]![0].init.body.get("code")).toBe("test-code");
    } finally {
      controller.abort();
      await login.catch(() => undefined);
    }
  });

  it("releases the callback listener on cancellation while a token request is still cleaning up", async () => {
    const releaseEntered = createDeferred<void>();
    const allowRelease = createDeferred<void>();
    const fetchResponse = request.getMockImplementation()!;
    request.mockImplementationOnce(async (params) => {
      const result = await fetchResponse(params);
      return {
        ...result,
        release: async () => {
          releaseEntered.resolve();
          await allowRelease.promise;
          await result.release();
        },
      };
    });
    const { controller, ctx } = cancellableContext();
    const login = loginTokenSharing(ctx);
    const settled = vi.fn();
    void login.then(settled, settled);
    let originalCallback: Promise<Response> | undefined;
    try {
      await releaseEntered.promise;
      originalCallback = callbackResponse!;
      controller.abort();

      await expectConnected(await loginTokenSharing(context()));
      await expect(originalCallback).rejects.toThrow();
      expect(settled).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      allowRelease.resolve();
      await expect(login).rejects.toThrow();
      await originalCallback?.then((response) => response.text()).catch(() => undefined);
    }
  });

  it.each(["without-id-token", "legacy"] as const)(
    "reuses registered client for %s reconnect",
    async (state) => {
      const method = buildOpenAISetupProvider().auth.find((entry) => entry.id === "siwc")!;
      const ctx = context({ existingProfiles: [] });
      const registeredId = "oaiapp_testregistered";
      callbackClientIds = [registeredId];
      identity.aud = registeredId;
      grantScope = "openid resource.invoke chatgpt.tokens.use.direct offline_access";
      const registered = await method.run(ctx);
      expect(Object.fromEntries(authorization.searchParams)).toMatchObject({
        client_id: "dynamic_agent_client",
        agent_name_hint: "OpenClaw",
        scope: "openid email profile resource.invoke chatgpt.tokens.use.direct offline_access",
      });
      const credential = oauthCredential(registered);
      expect(credential).toMatchObject({
        clientId: registeredId,
        authorizationScope: TOKEN_SHARING_SCOPE,
        grantedScope: grantScope,
        authFlow: TOKEN_SHARING_AUTH_FLOW,
      });
      expect(exchangeForm().get("client_id")).toBe(registeredId);
      expect(exchangeForm().get("code_verifier")).toBeTruthy();
      expect(await callbackStatus()).toBe(200);
      await (await callbackResponse!).text();

      request.mockClear();
      const refreshed = await refreshTokenSharingCredential(credential);
      expect(request.mock.calls[0]![0].init.body.get("client_id")).toBe(registeredId);
      expect(refreshed.clientId).toBe(registeredId);

      const reconnect = reconnectContext(
        {
          ...credential,
          authorizationScope:
            "openid email profile resource.invoke chatpass.enable.request.direct offline_access",
        },
        state,
      );
      callbackClientIds = [];
      const reconnected = await method.run(reconnect);
      expect(Object.fromEntries(authorization.searchParams)).toMatchObject({
        client_id: registeredId,
        scope: TOKEN_SHARING_SCOPE,
      });
      expect(authorization.searchParams.has("agent_name_hint")).toBe(false);
      expect(reconnected.profiles[0]).toMatchObject({
        profileId: "openai:my-account",
        credential: { clientId: registeredId },
      });
    },
  );

  it.each([
    ["missing registration ID", true, []],
    ["entry-marker registration ID", true, ["dynamic_agent_client"]],
    ["multiple registration IDs", true, ["oaiapp_first", "oaiapp_second"]],
    ["replacement of an existing ID", false, ["oaiapp_substituted"]],
  ] as const)("rejects %s before exchange", async (_name, registering, ids) => {
    callbackClientIds = [...ids];
    await expectRejected(
      context(registering ? { existingProfiles: [] } : {}),
      "invalid OAuth client ID",
    );
    expect(request).not.toHaveBeenCalled();
  });

  it.each(["without-id-token", "legacy", "unbound"] as const)(
    "rejects unmatched %s reconnect",
    async (state) => {
      const credential = await loginCredential();
      await (await callbackResponse!).text();
      const ctx = reconnectContext(credential, state);
      identity.sub = state === "unbound" ? "user-1" : "another-user";
      await expectRejected(ctx, "ChatGPT account changed");
    },
  );

  it.each(["wrong nonce", "entry-marker audience"])("rejects ID token with %s", async (failure) => {
    const registering = failure === "entry-marker audience";
    if (registering) {
      callbackClientIds = ["oaiapp_testregistered"];
      identity.aud = TOKEN_SHARING_CLIENT_ID;
    } else {
      identity.nonce = "another-login";
    }
    await expectRejected(context(registering ? { existingProfiles: [] } : {}));
  });

  it("uses public PKCE/resource parameters, verifies identity, and returns a distinct renewable profile", async () => {
    identity.email = "owner@example.test";
    const result = await loginTokenSharing(context());
    const form = exchangeForm();
    expect(authorization.origin + authorization.pathname).toBe(
      `${TOKEN_SHARING_ISSUER}/api/accounts/authorize`,
    );
    expect(Object.fromEntries(authorization.searchParams)).toMatchObject({
      scope: TOKEN_SHARING_LEGACY_SCOPE,
      resource: TOKEN_SHARING_RESOURCE,
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(form.get("code_verifier")!).digest("base64url"),
    });
    expect(Object.fromEntries(form)).toMatchObject({
      grant_type: "authorization_code",
      client_id: clientId,
      code: "test-code",
      resource: TOKEN_SHARING_RESOURCE,
      redirect_uri: authorization.searchParams.get("redirect_uri"),
    });
    expect(form.has("client_secret")).toBe(false);
    expect(result.profiles[0]?.profileId).toBe("openai:existing");
    expect(result.profiles[0]?.credential).toMatchObject({
      type: "oauth",
      access: "opaque-test-access",
      refresh: "test-refresh",
      clientId,
      issuer: TOKEN_SHARING_ISSUER,
      authFlow: TOKEN_SHARING_AUTH_FLOW,
      displayName: "Sign in with ChatGPT",
      email: "owner@example.test",
      grantedScope: grantScope,
      authorizationScope: TOKEN_SHARING_LEGACY_SCOPE,
    });
    expect(result.profiles[0]?.credential).toHaveProperty("accountId", accountId(identity.sub));
    expect(await (await callbackResponse!).text()).toContain("token sharing is connected");
    expect(result.notes?.[0]).toContain(
      "Account connected. Eligible Responses API requests with this account use your ChatGPT plan.",
    );
  });

  it("retains identity when sharing is declined without choosing a model or another funding source", async () => {
    grantScope = "openid offline_access";
    const result = await loginTokenSharing(context());
    expect(result.profiles[0]?.credential).toMatchObject({
      authFlow: IDENTITY_AUTH_FLOW,
      displayName: "Sign in with ChatGPT (identity only)",
      grantedScope: "openid offline_access",
      authorizationScope: TOKEN_SHARING_LEGACY_SCOPE,
    });
    expect(result).not.toHaveProperty("defaultModel");
    expect(result).not.toHaveProperty("configPatch");
    expect(result.notes?.[0]).toContain("token sharing is disabled");
  });

  it("distinguishes denied authorization from completed identity-only sign-in", async () => {
    callbackError = "access_denied";
    await expectRejected(context(), "authorization was declined");
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    { replacement: undefined, scope: undefined },
    { replacement: "rotated-refresh", scope: "openid offline_access" },
  ])(
    "refreshes with the original client/resource, refresh token $replacement, and granted scope $scope",
    async ({ replacement, scope }) => {
      identity.email = "owner@example.test";
      const credential = await loginCredential();
      request.mockClear();
      mockTokens({
        access_token: "renewed-access",
        token_type: "Bearer",
        expires_in: 3600,
        ...(replacement ? { refresh_token: replacement } : {}),
        ...(scope === undefined ? {} : { scope }),
      });
      const refreshed = await refreshTokenSharingCredential({ ...credential, email: undefined });
      expect(Object.fromEntries(request.mock.calls[0]![0].init.body)).toEqual({
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: "test-refresh",
        resource: TOKEN_SHARING_RESOURCE,
      });
      expect(refreshed).toMatchObject({
        access: "renewed-access",
        refresh: replacement ?? "test-refresh",
        authFlow: scope === undefined ? TOKEN_SHARING_AUTH_FLOW : IDENTITY_AUTH_FLOW,
        grantedScope: scope ?? grantScope,
        idToken: credential.idToken,
        email: "owner@example.test",
        accountId: credential.accountId,
        authorizationScope: TOKEN_SHARING_LEGACY_SCOPE,
      });
    },
  );

  it.each(["updated@example.test", undefined])(
    "uses the renewed ID token's email %s without changing the account binding",
    async (email) => {
      identity.email = "owner@example.test";
      const credential = await loginCredential();
      identity.email = email;
      const refreshed = await refreshTokenSharingCredential(credential);
      expect(refreshed).toMatchObject({ email, accountId: credential.accountId });
    },
  );

  it.each([
    [{ accountId: undefined }, "Sign in again"],
    [{ tokenEndpoint: "https://example.com/token" }, "registration is missing"],
    [{ clientId: "dynamic_agent_client" }, "registration is missing"],
  ] as const)(
    "rejects invalid refresh registration metadata %j before sending credentials",
    async (metadata, expectedError) => {
      const credential = await loginCredential();
      request.mockClear();
      await expect(refreshTokenSharingCredential({ ...credential, ...metadata })).rejects.toThrow(
        expectedError,
      );
      expect(request).not.toHaveBeenCalled();
    },
  );

  it("classifies revoked refreshes without exposing the provider response or credentials", async () => {
    const credential = await loginCredential();
    mockTokens({ error: "invalid_grant", error_description: "secret-provider-detail" }, 400);
    await expect(refreshTokenSharingCredential(credential)).rejects.toMatchObject({
      message: "ChatGPT connection expired or was revoked. Sign in again to reconnect.",
      oauthRefreshFailure: { reason: "invalid_grant" },
    });
  });
});
