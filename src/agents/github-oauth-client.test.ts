import { afterEach, describe, expect, it, vi } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import { clearRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { redactRegisteredSecretValues } from "../logging/secret-redaction-registry.js";
import { createDeferredCore } from "../shared/deferred.js";
import { isRecoverableOAuthRefreshFailure } from "../shared/oauth-refresh-outcome.js";
import { jsonResponse } from "../test-helpers/http.js";
import {
  clearGitHubCredentialVerificationCache,
  pollGitHubOAuthDeviceToken,
  refreshGitHubOAuthToken,
  requestGitHubOAuthDeviceCode,
  verifyGitHubCredential,
} from "./github-oauth-client.js";

const GITHUB_CREDENTIAL_VERIFICATION_TTL_MS = 60_000;

const DEVICE_CODE = "a".repeat(40);

const unavailable = { status: "unavailable" };
const unverified = { status: "unverified" };
const respond = (body: unknown, status = 200) =>
  vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse(body, status));
const poll = () => pollGitHubOAuthDeviceToken({ deviceCode: DEVICE_CODE });

function tokenPair(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    access_token: "access-token",
    token_type: "bearer",
    scope: "workflow,repo,read:org,gist repo",
    expires_in: 28_800,
    refresh_token: "refresh-token-next",
    refresh_token_expires_in: 15_897_600,
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  clearRuntimeConfigSnapshot();
});

describe("GitHub OAuth client", () => {
  it("starts App device consent without requesting publisher scopes", async () => {
    const request = respond({
      device_code: DEVICE_CODE,
      user_code: "ABCD-1234",
      verification_uri: "https://github.com/login/device",
      expires_in: 900,
      interval: 5,
    });
    await expect(
      requestGitHubOAuthDeviceCode({}, { clientId: "Iv1.preview" }),
    ).resolves.toMatchObject({
      deviceCode: DEVICE_CODE,
    });
    expect(String(request.mock.calls[0]?.[1]?.body)).toBe(
      "client_id=Iv1.preview&scope=offline_access",
    );
  });

  it("accepts and rotates only a GitHub App user-access grant for previews", async () => {
    const app = { clientId: "Iv1.preview" };
    const request = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () =>
        jsonResponse(
          tokenPair({ access_token: "ghu_fixture", refresh_token: "ghr_fixture", scope: "" }),
        ),
      );
    await expect(
      pollGitHubOAuthDeviceToken({ deviceCode: DEVICE_CODE }, app),
    ).resolves.toMatchObject({
      status: "authorized",
      tokens: { accessToken: "ghu_fixture", scopes: [] },
    });
    await expect(
      refreshGitHubOAuthToken({ refreshToken: "ghr_fixture" }, app),
    ).resolves.toMatchObject({
      status: "refreshed",
    });
    expect(String(request.mock.calls[1]?.[1]?.body)).toBe(
      "client_id=Iv1.preview&grant_type=refresh_token&refresh_token=ghr_fixture",
    );
  });

  it.each([
    { access_token: "ghs_installation", refresh_token: "ghr_fixture", scope: "" },
    { access_token: "ghu_fixture", refresh_token: "ghr_fixture", scope: "repo" },
    {},
  ])(
    "refuses other token families or publisher scopes for App previews (%j)",
    async (overrides) => {
      respond(tokenPair(overrides));
      await expect(
        pollGitHubOAuthDeviceToken({ deviceCode: DEVICE_CODE }, { clientId: "Iv1.preview" }),
      ).rejects.toThrow("GitHub OAuth device token response was invalid");
    },
  );
  it("verifies a managed credential at a fixed origin and registers redaction", async () => {
    const login = "managed-user_org";
    const token = `synthetic-bound-credential-${login}`;
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ id: 202, login, avatar_url: null }), {
        headers: { "x-oauth-scopes": "read:org, repo, repo" },
      }),
    );
    expect(await verifyGitHubCredential(token)).toEqual({
      status: "available",
      account: { accountId: 202, login, avatarUrl: null },
      scopes: ["read:org", "repo"],
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "https://api.github.com/user",
      expect.objectContaining({
        method: "GET",
        redirect: "error",
        signal: expect.any(AbortSignal),
        headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}` },
      }),
    );
    expect(redactRegisteredSecretValues(`failed with ${token}`, () => "[REDACTED]")).toBe(
      "failed with [REDACTED]",
    );
  });

  it("re-probes a remotely revoked token after expiry without caching its rejection", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(2_000);
    const probe = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ id: 202, login: "revoked-user" }))
      .mockImplementation(async () => jsonResponse({}, 401));
    expect((await verifyGitHubCredential("synthetic-revoked-token")).status).toBe("available");
    now.mockReturnValue(2_000 + GITHUB_CREDENTIAL_VERIFICATION_TTL_MS + 1);
    expect(await verifyGitHubCredential("synthetic-revoked-token")).toEqual(unavailable);
    expect(await verifyGitHubCredential("synthetic-revoked-token")).toEqual(unavailable);
    expect(probe).toHaveBeenCalledTimes(3);
  });

  it("serves stale display facts while strict verification waits for revocation", async ({
    signal,
  }) => {
    const now = vi.spyOn(performance, "now").mockReturnValue(1_000);
    const refresh = createDeferredCore<Response>();
    const probe = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ id: 204, login: "display-account" }))
      .mockReturnValueOnce(refresh.promise)
      .mockResolvedValue(jsonResponse({}, 401));
    const token = "synthetic-stale-display-token";
    const first = await verifyGitHubCredential(token);
    now.mockReturnValue(61_001);
    try {
      expect(await withinTest(verifyGitHubCredential(token, { allowStale: true }), signal)).toEqual(
        { ...first, stale: true },
      );
      expect(await verifyGitHubCredential(token, { allowStale: true })).toEqual({
        ...first,
        stale: true,
      });
      let settled = false;
      const strict = verifyGitHubCredential(token).then((result) => {
        settled = true;
        return result;
      });
      expect(settled).toBe(false);
      refresh.resolve(jsonResponse({}, 401));
      expect(await strict).toEqual(unavailable);
      expect(await verifyGitHubCredential(token, { allowStale: true })).toEqual(unavailable);
      expect(probe).toHaveBeenCalledTimes(3);
    } finally {
      refresh.resolve(jsonResponse({}, 401));
    }
  });

  it("keeps different tokens separate while sharing concurrent probes for one token", async () => {
    const probe = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (_url, init) =>
        jsonResponse({ id: 202, login: new Headers(init?.headers).get("Authorization") }),
      );
    const [first, concurrent, other] = await Promise.all([
      verifyGitHubCredential("synthetic-concurrent-a"),
      verifyGitHubCredential("synthetic-concurrent-a"),
      verifyGitHubCredential("synthetic-concurrent-b"),
    ]);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(concurrent).toBe(first);
    expect(other).not.toEqual(first);
    expect(await verifyGitHubCredential("synthetic-concurrent-b")).toBe(other);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("does not let an in-flight probe repopulate cleared verification state", async () => {
    const upstream = createDeferredCore<Response>();
    const probe = vi
      .spyOn(globalThis, "fetch")
      .mockReturnValueOnce(upstream.promise)
      .mockImplementation(async () => jsonResponse({ id: 202, login: "after-clear" }));
    const first = verifyGitHubCredential("synthetic-inflight-clear");
    clearGitHubCredentialVerificationCache();
    const second = await verifyGitHubCredential("synthetic-inflight-clear");
    upstream.resolve(jsonResponse({ id: 202, login: "before-clear" }));
    await first;
    expect(await verifyGitHubCredential("synthetic-inflight-clear")).toBe(second);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("classifies account HTTP 403 without reflecting diagnostics", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("synthetic-secret-diagnostics", { status: 403 }),
    );
    expect(await verifyGitHubCredential("synthetic-http-403-unverified-none")).toEqual(unverified);
  });

  it.each([
    ["invalid-json", "not-json synthetic-token"],
    ["long-login", JSON.stringify({ id: 202, login: "x".repeat(101) })],
    [
      "oversized-body",
      JSON.stringify({ id: 202, login: "managed-user", padding: "x".repeat(17000) }),
    ],
  ])(
    "rejects malformed or unbounded %s account responses without diagnostics",
    async (name, body) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(body));
      expect(await verifyGitHubCredential(`synthetic-${name}`)).toEqual(unverified);
    },
  );

  it("bounds the account body read and sanitizes network and cancellation errors", async () => {
    const cancel = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(new ReadableStream({ cancel })));
    expect(await verifyGitHubCredential("synthetic-body-timeout", { timeoutMs: 10 })).toEqual(
      unverified,
    );
    expect(cancel).toHaveBeenCalled();
    const caller = new AbortController();
    vi.mocked(fetch).mockImplementation(async (_url, init) => {
      caller.abort(new Error("synthetic-token must stay private"));
      expect(init?.signal?.aborted).toBe(true);
      throw init?.signal?.reason;
    });
    expect(
      await verifyGitHubCredential("synthetic-cancellation", { signal: caller.signal }),
    ).toEqual(unverified);
  });

  it.each([
    ["user code", { user_code: "invalid" }],
    ["verification URI", { verification_uri: "https://example.com/login/device" }],
    ["poll interval", { interval: 0 }],
  ])("rejects an invalid device authorization %s", async (_name, overrides) => {
    respond({
      device_code: DEVICE_CODE,
      user_code: "ABCD-EFGH",
      verification_uri: "https://github.com/login/device",
      expires_in: 900,
      interval: 5,
      ...overrides,
    });

    await expect(requestGitHubOAuthDeviceCode()).rejects.toThrow(
      "GitHub OAuth device authorization response was invalid",
    );
  });

  it.each([
    [{ error: "authorization_pending" }, { status: "authorization_pending" }],
    [
      {
        error: "slow_down",
        interval: 12,
        error_description: "Continue at the returned interval",
        error_uri: "https://docs.github.com/apps/oauth-apps",
      },
      { status: "slow_down", intervalSeconds: 12 },
    ],
    [{ error: "device_flow_disabled" }, { status: "error", code: "device_flow_disabled" }],
  ])("returns the typed polling state for %j", async (body, expected) => {
    respond(body);
    await expect(poll()).resolves.toEqual(expected);
  });

  it("returns refresh rejection as a typed outcome", async () => {
    respond({ error: "bad_refresh_token" }, 400);

    await expect(
      refreshGitHubOAuthToken({ refreshToken: "refresh-token-current" }),
    ).resolves.toEqual({
      status: "error",
      code: "bad_refresh_token",
      failure: expect.objectContaining({
        oauthRefreshOutcome: expect.objectContaining({
          outcome: "rejected",
          reason: "invalid_grant",
        }),
      }),
    });
  });

  it("restores only a refresh that its current-authority guard prevented from dispatching", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    const failure = await refreshGitHubOAuthToken({
      refreshToken: "synthetic-refresh",
      assertCurrent: async () => {
        throw new Error("authority retired");
      },
    }).catch((error: unknown) => error);
    expect(fetch).not.toHaveBeenCalled();
    expect(isRecoverableOAuthRefreshFailure(failure)).toBe(true);
  });

  it.each([
    ["wrong token type", tokenPair({ token_type: "mac" })],
    ["missing publication scopes", tokenPair({ scope: "repo" })],
    ["unknown error", { error: "surprise_error" }],
    ["mixed success and error", { ...tokenPair(), error: "authorization_pending" }],
  ])("rejects a strictly invalid %s response", async (_name, body) => {
    respond(body);
    await expect(poll()).rejects.toThrow("GitHub OAuth device token response was invalid");
  });

  it("combines caller cancellation with a bounded request timeout", async () => {
    const caller = new AbortController();
    const timeout = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      expect(init?.signal?.aborted).toBe(false);
      caller.abort(new Error("cancelled"));
      expect(init?.signal?.aborted).toBe(true);
      throw init?.signal?.reason;
    });

    await expect(
      requestGitHubOAuthDeviceCode({ signal: caller.signal, timeoutMs: 1234 }),
    ).rejects.toThrow("cancelled");
    expect(timeoutSpy).toHaveBeenCalledWith(1234);
  });
});
