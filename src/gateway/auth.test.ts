import { generateKeyPairSync, sign } from "node:crypto";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { makeNetworkInterfacesSnapshot } from "../test-helpers/network-interfaces.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { createGatewayAuthRateLimiter, type AuthRateLimiter } from "./auth-rate-limit.js";
import { createLimiterSpy } from "./auth-rate-limit.test-support.js";
import {
  assertGatewayAuthConfigured,
  gatewayPersonPrincipalAuthError,
  gatewayIngressPrincipalAuthError,
  authorizeHttpGatewayConnect,
  authorizeControlUiReadHttpGatewayConnect,
  authorizeWsControlUiGatewayConnect,
  authorizeWsGatewayConnect,
  resolveGatewayAuth,
} from "./auth.js";
import { markGatewayIngressTransport } from "./ingress-attribution.js";
import { hasForwardedRequestHeaders, isLocalDirectRequest } from "./net.js";
import { setOpenClawIdTunnelPrincipalResolver } from "./openclaw-id/tunnel-principal.js";

function createSingleAttemptLimiter() {
  return createGatewayAuthRateLimiter(
    {
      maxAttempts: 1,
      windowMs: 60_000,
      lockoutMs: 60_000,
      pruneIntervalMs: 0,
    },
    { scheduler: createTestGatewayScheduler() },
  );
}

type TailscaleForwardedRequest = IncomingMessage & {
  socket: IncomingMessage["socket"] & { remoteAddress?: string };
  headers: IncomingMessage["headers"] & Record<string, string | undefined>;
};

type GatewayConnectInput = Parameters<typeof authorizeHttpGatewayConnect>[0];

function request(headers: Record<string, string | undefined>, remoteAddress = "127.0.0.1") {
  return {
    socket: { remoteAddress, localPort: 18_789 },
    headers,
  } as unknown as TailscaleForwardedRequest;
}

function createTailscaleForwardedReq(managed = true): TailscaleForwardedRequest {
  const req = request({
    host: "gateway.local",
    "x-forwarded-for": "100.64.0.1",
    "x-forwarded-proto": "https",
    "x-forwarded-host": "ai-hub.bone-egret.ts.net",
    "tailscale-user-login": "peter@github",
    "tailscale-user-name": "Peter",
    "tailscale-user-profile-pic": "https://avatars.example.test/peter.png",
    "sec-fetch-site": "same-origin",
  });
  if (managed) {
    markGatewayIngressTransport(req, { kind: "managed-tailscale", mode: "serve" });
  }
  return req;
}

const lookupTailscaleIdentity = async () => ({ login: "peter@github", name: "Peter" });

function authorizeServe(options: Partial<GatewayConnectInput> = {}) {
  return authorizeWsControlUiGatewayConnect({
    auth: { mode: "token", token: "secret", allowTailscale: true },
    connectAuth: null,
    req: createTailscaleForwardedReq(),
    tailscaleWhois: lookupTailscaleIdentity,
    ...options,
  });
}

function authorizeAvatar(
  req: TailscaleForwardedRequest,
  options: Partial<GatewayConnectInput> = {},
  allowedOrigins: string[] = [],
) {
  return authorizeControlUiReadHttpGatewayConnect({
    auth: { mode: "token", token: "secret", allowTailscale: true },
    connectAuth: null,
    tailscaleWhois: lookupTailscaleIdentity,
    req,
    browserOriginPolicy: {
      requestHost: req.headers.host,
      origin: req.headers.origin,
      fetchSite: req.headers["sec-fetch-site"],
      allowedOrigins,
    },
    ...options,
  });
}

it.each(["null", "  undefined  ", "  "])(
  "rejects placeholder token %j at startup and the request boundary",
  async (token) => {
    const auth = { mode: "token" as const, token, allowTailscale: false };
    expect(() => assertGatewayAuthConfigured(auth)).toThrow(
      /must not be blank|no token was configured/,
    );
    await expect(
      authorizeHttpGatewayConnect({ auth, connectAuth: { token } }),
    ).resolves.toMatchObject({ ok: false });
  },
);

describe("HTTP shared-secret fields", () => {
  it.each([
    "cf-access-authenticated-user-email",
    "cf-access-jwt-assertion",
    "x-custom-user",
    "x-custom-proof",
  ])("never grants direct-local password fallback with identity header %s", async (header) => {
    setRuntimeConfigSnapshot({ gateway: { openclawId: { enabled: true } } });
    await expect(
      authorizeHttpGatewayConnect({
        auth: {
          mode: "trusted-proxy",
          password: "local-password",
          allowTailscale: false,
          trustedProxy: {
            userHeader: "x-custom-user",
            requiredHeaders: ["x-custom-proof"],
            allowLoopback: true,
          },
        },
        trustedProxies: ["127.0.0.1"],
        connectAuth: { password: "local-password" },
        req: request({ [header]: "remote-identity" }),
      }),
    ).resolves.toEqual({ ok: false, reason: "proxy_attribution_required" });
    clearRuntimeConfigSnapshot();
  });

  it("keeps loopback identity headers out of attribution while OpenClaw ID is off", async () => {
    clearRuntimeConfigSnapshot();
    await expect(
      authorizeHttpGatewayConnect({
        auth: { mode: "token", token: "fixture-token", allowTailscale: false },
        connectAuth: { token: "fixture-token" },
        req: request({ "cf-access-authenticated-user-email": "remote-identity" }),
      }),
    ).resolves.toMatchObject({ ok: true });
  });

  const authorize = authorizeHttpGatewayConnect;
  const secrets = { token: "token-secret", password: "password-secret", allowTailscale: false };
  it.each(["token", "password"] as const)(
    "%s mode accepts either field but only its configured secret",
    async (mode) => {
      const auth = { mode, ...secrets };
      const otherField = mode === "token" ? "password" : "token";
      const limiter = createLimiterSpy();
      for (const field of [mode, otherField]) {
        await expect(
          authorize({ auth, connectAuth: { [field]: auth[mode] }, rateLimiter: limiter }),
        ).resolves.toEqual({ ok: true, method: mode });
        await expect(
          authorize({ auth, connectAuth: { [field]: auth[otherField] }, rateLimiter: limiter }),
        ).resolves.toEqual({ ok: false, reason: `${mode}_mismatch` });
      }
      expect(limiter.reset).toHaveBeenCalledTimes(2);
      expect(limiter.recordFailure).toHaveBeenCalledTimes(2);
      await expect(authorize({ auth, connectAuth: {}, rateLimiter: limiter })).resolves.toEqual({
        ok: false,
        reason: `${mode}_missing`,
      });
      expect(limiter.recordFailure).toHaveBeenCalledTimes(2);
    },
  );

  it("gives the matching field precedence and preserves deferred failures", async () => {
    const auth = { mode: "token" as const, ...secrets };
    const limiter = createLimiterSpy();
    await expect(
      authorize({
        auth,
        connectAuth: { token: "wrong", password: "token-secret" },
        rateLimiter: limiter,
        deferRateLimitFailure: true,
      }),
    ).resolves.toEqual({ ok: false, reason: "token_mismatch" });
    expect(limiter.recordFailure).not.toHaveBeenCalled();
    expect(limiter.reset).not.toHaveBeenCalled();
    await expect(
      authorize({ auth, connectAuth: { token: "token-secret", password: "wrong" } }),
    ).resolves.toEqual({ ok: true, method: "token" });
  });
});

describe("gateway auth", () => {
  it.each([
    { name: "Forwarded", headers: { forwarded: "" } },
    { name: "X-Forwarded-User", headers: { "x-forwarded-user": "nick@example.com" } },
    { name: "X-Real-IP", headers: { "x-real-ip": "" } },
  ])("treats $name as forwarded request evidence", ({ headers }) => {
    const req = request(headers);

    expect(hasForwardedRequestHeaders(req)).toBe(true);
    expect(isLocalDirectRequest(req)).toBe(false);
  });

  it("treats env-template auth secrets as SecretRefs instead of plaintext", () => {
    const auth = resolveGatewayAuth({
      authConfig: {
        token: "${OPENCLAW_GATEWAY_TOKEN}",
        password: "${OPENCLAW_GATEWAY_PASSWORD}",
      },
      env: {
        OPENCLAW_GATEWAY_TOKEN: "env-token",
        OPENCLAW_GATEWAY_PASSWORD: "env-password",
      } as NodeJS.ProcessEnv,
    });

    expect(auth.token).toBe("env-token");
    expect(auth.password).toBe("env-password");
    expect(auth.mode).toBe("password");
    expect(auth.modeSource).toBe("password");
    expect(assertGatewayAuthConfigured(auth)).toBeUndefined();
  });

  it("marks mode source as override when runtime mode override is provided", () => {
    const auth = resolveGatewayAuth({
      authConfig: { mode: "password", password: "config-password" }, // pragma: allowlist secret
      authOverride: { mode: "token" },
      env: {} as NodeJS.ProcessEnv,
    });

    expect(auth.mode).toBe("token");
    expect(auth.modeSource).toBe("override");
    expect(auth.token).toBeUndefined();
    expect(auth.password).toBe("config-password"); // pragma: allowlist secret
  });

  it.each([
    {
      host: "gateway.example.com",
      origin: "https://evil.example",
      remote: "10.0.0.1",
      expected: { ok: false, reason: "origin_not_allowed" },
    },
    {
      host: "127.0.0.1",
      origin: "http://localhost:5173",
      remote: "127.0.0.1",
      expected: { ok: true, method: "none" },
    },
  ])("checks $origin under none-mode HTTP auth", async ({ host, origin, remote, expected }) => {
    const result = await authorizeHttpGatewayConnect({
      auth: { mode: "none", allowTailscale: false },
      connectAuth: null,
      req: request({ host, origin }, remote),
      browserOriginPolicy: { requestHost: host, origin },
    });
    expect(result).toEqual(expected);
  });

  it("preserves none-mode WebSocket admission when Serve identity is enabled", async () => {
    const whois = vi.fn(lookupTailscaleIdentity);
    await expect(
      authorizeWsControlUiGatewayConnect({
        auth: { mode: "none", allowTailscale: true },
        connectAuth: null,
        req: createTailscaleForwardedReq(),
        tailscaleWhois: whois,
      }),
    ).resolves.toEqual({ ok: true, method: "none" });
    expect(whois).not.toHaveBeenCalled();
  });

  it("reports missing password config even when a token is configured", async () => {
    const res = await authorizeHttpGatewayConnect({
      auth: { mode: "password", token: "secret", allowTailscale: false },
      connectAuth: { password: "secret" },
    });
    expect(res).toMatchObject({ ok: false, reason: "password_missing_config" });
  });

  it("does not allow tailscale identity to satisfy token mode auth by default", async () => {
    const res = await authorizeHttpGatewayConnect({
      auth: { mode: "token", token: "secret", allowTailscale: true },
      connectAuth: null,
      tailscaleWhois: lookupTailscaleIdentity,
      req: createTailscaleForwardedReq(),
    });

    expect(res).toMatchObject({ ok: false, reason: "token_missing" });
  });

  it("rejects matching Tailscale-shaped identity without managed Serve provenance", async () => {
    const req = createTailscaleForwardedReq(false);
    const limiter = createLimiterSpy();

    const res = await authorizeServe({
      req,
      connectAuth: { token: "secret" },
      rateLimiter: limiter,
    });

    expect(res).toEqual({ ok: false, reason: "proxy_attribution_required" });
    expect(limiter.check).not.toHaveBeenCalled();
    expect(limiter.recordFailure).not.toHaveBeenCalled();
    expect(limiter.reset).not.toHaveBeenCalled();
  });

  it("keeps externally managed Tailscale ingress on ordinary trusted-proxy auth semantics", async () => {
    const tailscaleWhois = vi.fn(lookupTailscaleIdentity);
    const authorize = (connectAuth: { token: string } | null) =>
      authorizeServe({
        connectAuth,
        tailscaleWhois,
        req: createTailscaleForwardedReq(false),
        trustedProxies: ["127.0.0.1"],
      });

    await expect(authorize({ token: "secret" })).resolves.toMatchObject({
      ok: true,
      method: "token",
    });
    await expect(authorize(null)).resolves.toEqual({ ok: false, reason: "token_missing" });
    expect(tailscaleWhois).not.toHaveBeenCalled();
  });

  it("verifies managed Serve identity before a same-source shared-secret lockout", async () => {
    const limiter = createSingleAttemptLimiter();

    try {
      await expect(
        authorizeServe({
          connectAuth: { token: "wrong" },
          rateLimiter: limiter,
        }),
      ).resolves.toMatchObject({ ok: false, reason: "token_mismatch" });
      expect(limiter.check("100.64.0.1", "shared-secret").allowed).toBe(false);

      await expect(authorizeServe({ rateLimiter: limiter })).resolves.toEqual({
        ok: true,
        method: "tailscale",
        user: "peter@github",
        tailscaleIdentity: {
          login: "peter@github",
          name: "Peter",
          profilePic: "https://avatars.example.test/peter.png",
        },
      });
      expect(limiter.check("100.64.0.1", "shared-secret").allowed).toBe(true);
    } finally {
      limiter.dispose();
    }
  });

  it("serializes managed Serve auth through the delayed failure write", async () => {
    let locked = false;
    const { promise: failureStarted, resolve: markFailureStarted } = Promise.withResolvers<void>();
    const { promise: failureGate, resolve: releaseFailure } = Promise.withResolvers<void>();
    const recordFailureAndDelay = vi.fn(async () => {
      markFailureStarted();
      await failureGate;
      locked = true;
    });
    const reset = vi.fn(() => {
      locked = false;
    });
    const limiter: AuthRateLimiter = {
      check: vi.fn(() => ({
        allowed: !locked,
        remaining: locked ? 0 : 1,
        retryAfterMs: locked ? 60_000 : 0,
      })),
      recordFailure: vi.fn(() => {
        locked = true;
      }),
      recordFailureAndDelay,
      reset,
      size: () => Number(locked),
      prune: () => {},
      dispose: () => {},
    };
    const authorize = (token: string) =>
      authorizeServe({ connectAuth: { token }, rateLimiter: limiter });

    const first = authorize("wrong");
    await failureStarted;
    const second = authorize("secret");
    releaseFailure();

    await expect(Promise.all([first, second])).resolves.toMatchObject([
      { ok: false, reason: "token_mismatch" },
      { ok: false, reason: "rate_limited" },
    ]);
    expect(recordFailureAndDelay).toHaveBeenCalledOnce();
    expect(reset).not.toHaveBeenCalled();
  });

  it("requires the Funnel password when Tailscale header auth is explicitly enabled", async () => {
    const req = createTailscaleForwardedReq(false);
    markGatewayIngressTransport(req, { kind: "managed-tailscale", mode: "funnel" });

    await expect(
      authorizeWsControlUiGatewayConnect({
        auth: { mode: "password", password: "secret", allowTailscale: true },
        connectAuth: null,
        tailscaleWhois: lookupTailscaleIdentity,
        req,
      }),
    ).resolves.toMatchObject({ ok: false, reason: "password_missing" });
  });

  it("allows an origin-less same-origin image through the Control UI read surface", async () => {
    const limiter = createLimiterSpy();
    await expect(
      authorizeAvatar(createTailscaleForwardedReq(), { rateLimiter: limiter }),
    ).resolves.toMatchObject({ ok: true, method: "tailscale", user: "peter@github" });
    expect(limiter.check).not.toHaveBeenCalled();
    expect(limiter.reset).toHaveBeenCalledWith("100.64.0.1", "shared-secret");
  });

  it("rejects wildcard origin grants for ambient Tailscale avatar identity", async () => {
    const req = createTailscaleForwardedReq();
    req.headers.origin = "https://evil.example";
    req.headers["sec-fetch-site"] = "cross-site";
    const tailscaleWhois = vi.fn(lookupTailscaleIdentity);
    await expect(authorizeAvatar(req, { tailscaleWhois }, ["*"])).resolves.toMatchObject({
      ok: false,
      reason: "origin_not_allowed",
    });
    expect(tailscaleWhois).not.toHaveBeenCalled();
  });

  it("allows an approved Control UI origin before verifying Tailscale avatar identity", async () => {
    const req = createTailscaleForwardedReq();
    req.headers.origin = "https://control.example.com";
    req.headers["sec-fetch-site"] = "cross-site";
    const tailscaleWhois = vi.fn(lookupTailscaleIdentity);
    await expect(
      authorizeAvatar(req, { tailscaleWhois }, ["https://control.example.com"]),
    ).resolves.toMatchObject({ ok: true, method: "tailscale", user: "peter@github" });
    expect(tailscaleWhois).toHaveBeenCalledOnce();
  });

  it("rejects an origin-less avatar request without same-origin fetch metadata", async () => {
    const req = createTailscaleForwardedReq();
    delete req.headers["sec-fetch-site"];
    const tailscaleWhois = vi.fn(lookupTailscaleIdentity);
    await expect(authorizeAvatar(req, { tailscaleWhois })).resolves.toMatchObject({
      ok: false,
      reason: "origin_not_allowed",
    });
    expect(tailscaleWhois).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "missing identity",
      mutate: (req: ReturnType<typeof createTailscaleForwardedReq>) => {
        delete req.headers["tailscale-user-login"];
      },
      whois: lookupTailscaleIdentity,
      expectedReason: "token_missing",
    },
    {
      name: "mismatched identity",
      mutate: () => {},
      whois: async () => ({ login: "mallory", name: "Mallory" }),
      expectedReason: "token_missing",
    },
    {
      name: "non-loopback source",
      mutate: (req: ReturnType<typeof createTailscaleForwardedReq>) => {
        req.socket.remoteAddress = "192.0.2.10";
      },
      whois: lookupTailscaleIdentity,
      expectedReason: "proxy_attribution_required",
    },
    {
      name: "incomplete forwarded headers",
      mutate: (req: ReturnType<typeof createTailscaleForwardedReq>) => {
        delete req.headers["x-forwarded-host"];
      },
      whois: lookupTailscaleIdentity,
      expectedReason: "proxy_attribution_required",
    },
  ])(
    "rejects $name on the Control UI read HTTP surface",
    async ({ mutate, whois, expectedReason }) => {
      const req = createTailscaleForwardedReq();
      mutate(req);

      const res = await authorizeAvatar(req, { tailscaleWhois: whois });

      expect(res).toMatchObject({ ok: false, reason: expectedReason });
    },
  );

  it("keeps explicit password auth on the Control UI read HTTP surface", async () => {
    const req = createTailscaleForwardedReq();
    req.headers.origin = "https://evil.example";
    req.headers["sec-fetch-site"] = "cross-site";
    await expect(
      authorizeAvatar(
        req,
        {
          auth: { mode: "password", password: "secret", allowTailscale: true },
          connectAuth: { password: "secret" },
        },
        ["*"],
      ),
    ).resolves.toMatchObject({ ok: true, method: "password" });
  });

  it("keeps trusted-proxy client lockout and reset state isolated by source", async () => {
    const limiter = createSingleAttemptLimiter();
    const authorize = async (clientIp: string, password: string) =>
      await authorizeHttpGatewayConnect({
        auth: { mode: "password", password: "secret", allowTailscale: false },
        connectAuth: { password },
        req: request({ "x-forwarded-for": clientIp }),
        trustedProxies: ["127.0.0.1"],
        rateLimiter: limiter,
      });

    try {
      await expect(authorize("203.0.113.10", "wrong")).resolves.toMatchObject({
        ok: false,
        reason: "password_mismatch",
      });
      await expect(authorize("203.0.113.11", "secret")).resolves.toMatchObject({
        ok: true,
        method: "password",
      });
      await expect(authorize("203.0.113.10", "secret")).resolves.toMatchObject({
        ok: false,
        reason: "rate_limited",
      });
    } finally {
      limiter.dispose();
    }
  });

  it.each([
    { allowRealIpFallback: false, token: "secret", reason: "proxy_attribution_required" },
    { allowRealIpFallback: true, token: "wrong", reason: "token_mismatch" },
  ])(
    "requires explicit X-Real-IP fallback: $allowRealIpFallback",
    async ({ allowRealIpFallback, token, reason }) => {
      const limiter = createLimiterSpy();
      const result = await authorizeWsControlUiGatewayConnect({
        auth: { mode: "token", token: "secret", allowTailscale: false },
        connectAuth: { token },
        req: request({ "x-real-ip": "203.0.113.77" }),
        trustedProxies: ["127.0.0.1"],
        allowRealIpFallback,
        rateLimiter: limiter,
      });
      expect(result).toEqual({ ok: false, reason });
      if (allowRealIpFallback) {
        expect(limiter.check).toHaveBeenCalledWith("203.0.113.77", "shared-secret");
        expect(limiter.recordFailure).toHaveBeenCalledWith("203.0.113.77", "shared-secret");
      } else {
        expect(limiter.check).not.toHaveBeenCalled();
        expect(limiter.reset).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    {
      password: { source: "exec", provider: "op", id: "pw" } as const,
      error: /provider reference object/,
    },
    { password: undefined, error: /gateway auth mode is password, but no password was configured/ },
  ])("rejects unresolved password configuration: $password", ({ password, error }) => {
    const authConfig = { mode: "password" as const, password };
    const auth = resolveGatewayAuth({ authConfig, env: {} });
    expect(() => assertGatewayAuthConfigured(auth, authConfig)).toThrow(error);
  });
});

describe("mixed Cloudflare Access and managed Tailscale Serve", () => {
  const trustedProxy = {
    userHeader: "cf-access-authenticated-user-email",
    requiredHeaders: ["cf-access-jwt-assertion"],
    allowLoopback: true,
    allowUsers: ["alice@example.test"],
  };
  const auth = { mode: "trusted-proxy" as const, allowTailscale: true, trustedProxy };
  const proxyOptions = { trustedProxies: ["127.0.0.1"] };

  it("keeps Cloudflare's required headers and allowlist mandatory", async () => {
    const cfReq = (headers: Record<string, string>) =>
      request({ "x-forwarded-for": "203.0.113.5", ...headers });
    const authorize = (headers: Record<string, string>) =>
      authorizeWsControlUiGatewayConnect({
        auth,
        connectAuth: null,
        req: cfReq(headers),
        ...proxyOptions,
      });
    await expect(
      authorize({
        "cf-access-jwt-assertion": "signed-jwt-fixture",
        "cf-access-authenticated-user-email": "alice@example.test",
      }),
    ).resolves.toMatchObject({ ok: true, method: "trusted-proxy", user: "alice@example.test" });
    // Opting in to Serve must not add a Serve-specific Fetch Metadata
    // requirement to existing Cloudflare-authenticated Control UI reads.
    await expect(
      authorizeControlUiReadHttpGatewayConnect({
        auth,
        connectAuth: null,
        req: cfReq({
          "cf-access-jwt-assertion": "signed-jwt-fixture",
          "cf-access-authenticated-user-email": "alice@example.test",
        }),
        browserOriginPolicy: { requestHost: "gateway.local" },
        ...proxyOptions,
      }),
    ).resolves.toMatchObject({ ok: true, method: "trusted-proxy", user: "alice@example.test" });

    await expect(
      authorize({ "cf-access-authenticated-user-email": "alice@example.test" }),
    ).resolves.toEqual({
      ok: false,
      reason: "trusted_proxy_missing_header_cf-access-jwt-assertion",
    });
    await expect(
      authorize({
        "cf-access-jwt-assertion": "signed-jwt-fixture",
        "cf-access-authenticated-user-email": "mallory@example.test",
      }),
    ).resolves.toEqual({ ok: false, reason: "trusted_proxy_user_not_allowed" });
    await expect(
      authorize({
        "cf-access-jwt-assertion": "signed-jwt-fixture",
      }),
    ).resolves.toEqual({ ok: false, reason: "trusted_proxy_user_missing" });
  });

  it("rejects forged Cloudflare headers from an untrusted listener", async () => {
    const req = request(
      {
        "x-forwarded-for": "203.0.113.5",
        "cf-access-authenticated-user-email": "alice@example.test",
        "cf-access-jwt-assertion": "attacker-controlled-assertion",
      },
      "10.0.0.99",
    );
    await expect(
      authorizeWsControlUiGatewayConnect({
        auth,
        connectAuth: null,
        req,
        ...proxyOptions,
      }),
    ).resolves.toEqual({ ok: false, reason: "proxy_attribution_required" });
  });

  it("accepts verified managed Serve for operator UI without Cloudflare headers", async () => {
    await expect(
      authorizeWsControlUiGatewayConnect({
        auth,
        connectAuth: null,
        req: createTailscaleForwardedReq(),
        tailscaleWhois: lookupTailscaleIdentity,
        ...proxyOptions,
      }),
    ).resolves.toMatchObject({ ok: true, method: "tailscale", user: "peter@github" });
  });

  it.each([
    { name: "no whois identity", whois: async () => null, missingLogin: false },
    {
      name: "mismatched whois identity",
      whois: async () => ({ login: "mallory@github", name: "Mallory" }),
      missingLogin: false,
    },
    { name: "missing Serve identity header", whois: lookupTailscaleIdentity, missingLogin: true },
  ])("rejects $name on managed Serve", async ({ whois, missingLogin }) => {
    const req = createTailscaleForwardedReq();
    if (missingLogin) {
      delete req.headers["tailscale-user-login"];
    }
    await expect(
      authorizeWsControlUiGatewayConnect({
        auth,
        connectAuth: null,
        req,
        tailscaleWhois: whois,
        ...proxyOptions,
      }),
    ).resolves.toEqual({ ok: false, reason: "tailscale_user_missing" });
  });

  it("rejects forged Serve headers from the ordinary listener", async () => {
    const whois = vi.fn(lookupTailscaleIdentity);
    await expect(
      authorizeWsControlUiGatewayConnect({
        auth,
        connectAuth: null,
        req: createTailscaleForwardedReq(false),
        trustedProxies: ["10.0.0.1"],
        tailscaleWhois: whois,
      }),
    ).resolves.toEqual({ ok: false, reason: "proxy_attribution_required" });
    expect(whois).not.toHaveBeenCalled();
  });

  it("respects allowTailscale=false and does not grant Serve to nodes or generic HTTP", async () => {
    const whois = vi.fn(lookupTailscaleIdentity);
    const authorize = authorizeWsControlUiGatewayConnect({
      auth: { ...auth, allowTailscale: false },
      connectAuth: null,
      req: createTailscaleForwardedReq(),
      tailscaleWhois: whois,
      ...proxyOptions,
    });
    await expect(authorize).resolves.toMatchObject({ ok: false });
    await expect(
      authorizeWsGatewayConnect({
        auth,
        connectAuth: null,
        req: createTailscaleForwardedReq(),
        tailscaleWhois: whois,
        ...proxyOptions,
      }),
    ).resolves.toEqual({
      ok: false,
      reason: "trusted_proxy_missing_header_cf-access-jwt-assertion",
    });
    await expect(
      authorizeHttpGatewayConnect({
        auth,
        connectAuth: null,
        req: createTailscaleForwardedReq(),
        tailscaleWhois: whois,
        ...proxyOptions,
      }),
    ).resolves.toEqual({
      ok: false,
      reason: "trusted_proxy_missing_header_cf-access-jwt-assertion",
    });
    expect(whois).not.toHaveBeenCalled();
  });

  it("limits repeated unverified Serve requests independently of valid identity", async () => {
    const limiter = createSingleAttemptLimiter();
    const reject = () =>
      authorizeWsControlUiGatewayConnect({
        auth,
        connectAuth: null,
        req: createTailscaleForwardedReq(),
        tailscaleWhois: async () => null,
        rateLimiter: limiter,
        ...proxyOptions,
      });
    try {
      await expect(reject()).resolves.toEqual({ ok: false, reason: "tailscale_user_missing" });
      await expect(reject()).resolves.toMatchObject({ ok: false, reason: "rate_limited" });
      await expect(
        authorizeWsControlUiGatewayConnect({
          auth,
          connectAuth: null,
          req: createTailscaleForwardedReq(),
          tailscaleWhois: lookupTailscaleIdentity,
          rateLimiter: limiter,
          ...proxyOptions,
        }),
      ).resolves.toMatchObject({ ok: true, method: "tailscale" });
      expect(limiter.check("100.64.0.1", "shared-secret").allowed).toBe(true);
    } finally {
      limiter.dispose();
    }
  });

  it("applies same-origin browser protection to read-only Control UI HTTP", async () => {
    const req = createTailscaleForwardedReq();
    await expect(
      authorizeControlUiReadHttpGatewayConnect({
        auth,
        connectAuth: null,
        req,
        tailscaleWhois: lookupTailscaleIdentity,
        browserOriginPolicy: {
          requestHost: req.headers.host,
          fetchSite: "same-origin",
        },
        ...proxyOptions,
      }),
    ).resolves.toMatchObject({ ok: true, method: "tailscale" });

    const crossSite = createTailscaleForwardedReq();
    crossSite.headers.origin = "https://evil.example.test";
    crossSite.headers["sec-fetch-site"] = "cross-site";
    await expect(
      authorizeControlUiReadHttpGatewayConnect({
        auth,
        connectAuth: null,
        req: crossSite,
        tailscaleWhois: lookupTailscaleIdentity,
        browserOriginPolicy: {
          requestHost: crossSite.headers.host,
          origin: crossSite.headers.origin,
          fetchSite: crossSite.headers["sec-fetch-site"],
          allowedOrigins: ["*"],
        },
        ...proxyOptions,
      }),
    ).resolves.toEqual({ ok: false, reason: "origin_not_allowed" });
  });
});

describe("trusted-proxy auth", () => {
  const trustedProxy = {
    userHeader: "x-forwarded-user",
    requiredHeaders: ["x-forwarded-proto"],
  };
  const auth: GatewayConnectInput["auth"] = {
    mode: "trusted-proxy",
    allowTailscale: false,
    trustedProxy,
  };
  const identityHeaders = {
    "x-forwarded-user": "nick@example.com",
    "x-forwarded-proto": "https",
  };

  function mockLocalInterfaces(address = "10.0.0.2") {
    vi.mocked(os.networkInterfaces).mockReturnValue(
      makeNetworkInterfacesSnapshot({
        lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
        eth0: [{ address, family: "IPv4" }],
      }),
    );
  }
  beforeEach(() => {
    vi.spyOn(os, "networkInterfaces");
    mockLocalInterfaces();
  });
  afterEach(() => vi.restoreAllMocks());

  function authorizeTrustedProxy({
    remoteAddress = "10.0.0.1",
    headers = identityHeaders,
    ...options
  }: Partial<GatewayConnectInput> & {
    remoteAddress?: string;
    headers?: Parameters<typeof request>[0];
  } = {}) {
    return authorizeHttpGatewayConnect({
      auth,
      connectAuth: null,
      trustedProxies: [remoteAddress],
      req: request(
        { host: "gateway.local", "x-forwarded-for": "203.0.113.10", ...headers },
        remoteAddress,
      ),
      ...options,
    });
  }

  it("rejects trusted-proxy headers from the host non-loopback interface address", async () => {
    mockLocalInterfaces("10.0.0.1");
    await expect(authorizeTrustedProxy()).resolves.toEqual({
      ok: false,
      reason: "trusted_proxy_local_interface_source",
    });
  });

  it("rejects trusted-proxy headers when local interface discovery fails", async () => {
    vi.mocked(os.networkInterfaces).mockImplementation(() => {
      throw new Error("interface discovery failed");
    });
    await expect(authorizeTrustedProxy()).resolves.toEqual({
      ok: false,
      reason: "trusted_proxy_local_interface_check_failed",
    });
  });

  it.each([
    ["https://evil.example", { ok: false, reason: "trusted_proxy_origin_not_allowed" }],
    [
      "https://control.example.com",
      { ok: true, method: "trusted-proxy", user: "nick@example.com" },
    ],
  ])("checks the origin %s for an allowlisted proxy user", async (origin, expected) => {
    await expect(
      authorizeTrustedProxy({
        auth: { ...auth, trustedProxy: { ...trustedProxy, allowUsers: ["nick@example.com"] } },
        headers: {
          ...identityHeaders,
          host: "gateway.example.com",
          "x-forwarded-user": "  nick@example.com  ",
          origin,
        },
        browserOriginPolicy: {
          requestHost: "gateway.example.com",
          origin,
          allowedOrigins: ["https://control.example.com"],
        },
      }),
    ).resolves.toEqual(expected);
  });

  describe("with cloudflareAccessJwt", () => {
    const issuer = "https://team.cloudflareaccess.com";
    const audience = "app-aud-tag";
    const teamKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const attackerKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const kid = "team-kid";
    const now = Math.floor(Date.now() / 1000);
    const userClaims = { iss: issuer, aud: [audience], exp: now + 600, email: "nick@example.com" };
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const jwt = (claims: object, key = teamKey.privateKey) => {
      const signed = `${encode({ alg: "RS256", kid, typ: "JWT" })}.${encode(claims)}`;
      return `${signed}.${sign("RSA-SHA256", Buffer.from(signed), key).toString("base64url")}`;
    };
    // Shape of a live https://<team>.cloudflareaccess.com/cdn-cgi/access/certs answer
    // (recorded 2026-11-16) with a test key, since Access's private keys sign real ones.
    const certs = {
      keys: [{ kid, alg: "RS256", use: "sig", ...teamKey.publicKey.export({ format: "jwk" }) }],
    };

    const withAccessJwt = (accessIssuer = issuer) => ({
      ...auth,
      trustedProxy: { ...trustedProxy, cloudflareAccessJwt: { issuer: accessIssuer, audience } },
    });
    beforeEach(() => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) =>
          url === `${issuer}/cdn-cgi/access/certs`
            ? Response.json(certs)
            : new Response(null, { status: 503 }),
        ),
      );
    });
    afterEach(() => vi.unstubAllGlobals());

    it.each([
      ["a forged unsigned assertion", "attacker@evil.test", "a.b.invalid", "invalid"],
      [
        "another key's signature",
        "nick@example.com",
        jwt(userClaims, attackerKey.privateKey),
        "invalid",
      ],
      ["another application", "nick@example.com", jwt({ ...userClaims, aud: "other" }), "invalid"],
      [
        "an expired assertion",
        "nick@example.com",
        jwt({ ...userClaims, exp: now - 120 }),
        "invalid",
      ],
      ["a forged user header", "attacker@evil.test", jwt(userClaims), "user_mismatch"],
    ])("rejects %s", async (_case, user, assertion, reason) => {
      await expect(
        authorizeTrustedProxy({
          auth: withAccessJwt(),
          headers: {
            ...identityHeaders,
            "x-forwarded-user": user,
            "cf-access-jwt-assertion": assertion,
          },
        }),
      ).resolves.toEqual({ ok: false, reason: `trusted_proxy_access_${reason}` });
    });

    it("preserves Cloudflare JWT verification with independent managed Serve enabled", async () => {
      const mixedAuth = { ...withAccessJwt(), allowTailscale: true };
      const authorizeBrowser = (assertion: string) =>
        authorizeWsControlUiGatewayConnect({
          auth: mixedAuth,
          connectAuth: null,
          trustedProxies: ["10.0.0.1"],
          req: request(
            {
              host: "gateway.local",
              "x-forwarded-for": "203.0.113.10",
              ...identityHeaders,
              "cf-access-jwt-assertion": assertion,
            },
            "10.0.0.1",
          ),
        });
      await expect(authorizeBrowser(jwt(userClaims))).resolves.toEqual({
        ok: true,
        method: "trusted-proxy",
        user: "nick@example.com",
      });
      await expect(authorizeBrowser(jwt(userClaims, attackerKey.privateKey))).resolves.toEqual({
        ok: false,
        reason: "trusted_proxy_access_invalid",
      });
      await expect(
        authorizeWsControlUiGatewayConnect({
          auth: mixedAuth,
          connectAuth: null,
          req: createTailscaleForwardedReq(),
          trustedProxies: ["127.0.0.1"],
          tailscaleWhois: lookupTailscaleIdentity,
        }),
      ).resolves.toMatchObject({ ok: true, method: "tailscale", user: "peter@github" });
    });

    it("admits a verified user and keeps service tokens and outages distinct", async () => {
      const headers = { ...identityHeaders, "cf-access-jwt-assertion": jwt(userClaims) };
      await expect(authorizeTrustedProxy({ auth: withAccessJwt(), headers })).resolves.toEqual({
        ok: true,
        method: "trusted-proxy",
        user: "nick@example.com",
      });
      // Access sends no email header for a service token; the node then uses its own credentials.
      const serviceToken = jwt({
        iss: issuer,
        aud: [audience],
        exp: now + 600,
        common_name: "id.access",
      });
      await expect(
        authorizeTrustedProxy({
          auth: withAccessJwt(),
          headers: { "x-forwarded-proto": "https", "cf-access-jwt-assertion": serviceToken },
        }),
      ).resolves.toEqual({ ok: false, reason: "trusted_proxy_user_missing" });
      await expect(
        authorizeTrustedProxy({
          auth: withAccessJwt("https://down.cloudflareaccess.com"),
          headers,
        }),
      ).resolves.toEqual({ ok: false, reason: "trusted_proxy_access_keys_unavailable" });
    });
  });

  it("rejects request with missing user header", async () => {
    await expect(
      authorizeTrustedProxy({ headers: { "x-forwarded-proto": "https" } }),
    ).resolves.toEqual({
      ok: false,
      reason: "trusted_proxy_user_missing",
    });
  });

  it("rejects trusted-proxy mode with an environment token", () => {
    const resolved = resolveGatewayAuth({
      authConfig: { mode: "trusted-proxy", trustedProxy },
      env: { OPENCLAW_GATEWAY_TOKEN: "shared-secret" },
    });
    expect(resolved.mode).toBe("trusted-proxy");
    expect(resolved.token).toBe("shared-secret");
    expect(() => assertGatewayAuthConfigured(resolved)).toThrow(/mutually exclusive/);
  });

  function authorizeLocalDirect(options: Partial<GatewayConnectInput> = {}) {
    return authorizeHttpGatewayConnect({
      auth: { ...auth, password: "local-password" },
      connectAuth: { password: "local-password" },
      trustedProxies: ["127.0.0.1"],
      req: request({ host: "localhost" }),
      ...options,
    });
  }

  it("rejects local-direct token auth even with a valid token", async () => {
    await expect(
      authorizeLocalDirect({
        auth: { ...auth, token: "secret", password: "local-password" },
        connectAuth: { token: "secret" },
      }),
    ).resolves.toEqual({ ok: false, reason: "trusted_proxy_loopback_source" });
  });

  it("accepts local-direct password fallback when trusted-proxy auth fails", async () => {
    const limiter = createLimiterSpy();
    await expect(
      authorizeLocalDirect({
        auth: {
          ...auth,
          password: "local-password",
          trustedProxy: { ...trustedProxy, allowLoopback: true },
        },
        rateLimiter: limiter,
      }),
    ).resolves.toEqual({ ok: true, method: "password" });
    expect(limiter.check).toHaveBeenCalledWith("127.0.0.1", "shared-secret");
    expect(limiter.reset).toHaveBeenCalledWith("127.0.0.1", "shared-secret");
    expect(limiter.recordFailure).not.toHaveBeenCalled();
  });

  it("rejects wrong local-direct password fallback and records the failure", async () => {
    const limiter = createLimiterSpy();
    await expect(
      authorizeLocalDirect({
        connectAuth: { password: "wrong-password" },
        rateLimiter: limiter,
        rateLimitScope: "custom-scope",
      }),
    ).resolves.toEqual({ ok: false, reason: "password_mismatch" });
    expect(limiter.check).toHaveBeenCalledWith("127.0.0.1", "custom-scope");
    expect(limiter.recordFailure).toHaveBeenCalledWith("127.0.0.1", "custom-scope");
    expect(limiter.reset).not.toHaveBeenCalled();
  });

  it("enforces rate-limit lockout before local-direct password fallback", async () => {
    const limiter = createLimiterSpy();
    limiter.check.mockReturnValueOnce({ allowed: false, remaining: 0, retryAfterMs: 2500 });
    await expect(authorizeLocalDirect({ rateLimiter: limiter })).resolves.toEqual({
      ok: false,
      reason: "rate_limited",
      rateLimited: true,
      retryAfterMs: 2500,
    });
    expect(limiter.recordFailure).not.toHaveBeenCalled();
    expect(limiter.reset).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "accepts identity",
      headers: identityHeaders,
      allowUsers: [],
      expected: { ok: true, method: "trusted-proxy", user: "nick@example.com" },
    },
    {
      name: "requires headers",
      headers: { "x-forwarded-user": "nick@example.com" },
      allowUsers: [],
      expected: { ok: false, reason: "trusted_proxy_missing_header_x-forwarded-proto" },
    },
    {
      name: "enforces allowUsers",
      headers: identityHeaders,
      allowUsers: ["admin@example.com"],
      expected: { ok: false, reason: "trusted_proxy_user_not_allowed" },
    },
  ])(
    "$name with an explicitly allowed loopback proxy",
    async ({ headers, allowUsers, expected }) => {
      await expect(
        authorizeTrustedProxy({
          remoteAddress: "127.0.0.1",
          headers,
          auth: { ...auth, trustedProxy: { ...trustedProxy, allowLoopback: true, allowUsers } },
        }),
      ).resolves.toEqual(expected);
    },
  );

  it("fails closed when forwarded headers are present but the client chain resolves to loopback", async () => {
    await expect(
      authorizeLocalDirect({
        req: request({
          host: "localhost",
          "x-forwarded-for": "127.0.0.1",
          "x-forwarded-proto": "https",
        }),
      }),
    ).resolves.toEqual({ ok: false, reason: "proxy_attribution_required" });
  });

  it("still fails closed when trusted-proxy config is missing", async () => {
    await expect(
      authorizeLocalDirect({
        auth: { ...auth, trustedProxy: undefined, password: "local-password" },
      }),
    ).resolves.toEqual({
      ok: false,
      reason: "trusted_proxy_config_missing",
    });
  });

  it("still fails closed when trusted proxies are not configured", async () => {
    await expect(authorizeLocalDirect({ trustedProxies: [] })).resolves.toEqual({
      ok: false,
      reason: "trusted_proxy_no_proxies_configured",
    });
  });
});

it.each(["ready", "mode", "roles", "user-header", "jwt-header"] as const)(
  "shares complete person ingress eligibility: %s",
  (change) => {
    const cfg: OpenClawConfig = {
      gateway: {
        roles: {
          default: "writer",
          definitions: {
            writer: {
              scopes: ["operator.read", "operator.write"],
              agents: "*",
              sessions: { others: "none" },
            },
          },
        },
      },
    };
    const trustedProxy = {
      userHeader: "cf-access-authenticated-user-email",
      requiredHeaders: ["cf-access-jwt-assertion"],
      allowUsers: ["person@example.test"],
    };
    const auth = {
      ...resolveGatewayAuth({ authConfig: { mode: "trusted-proxy", trustedProxy }, env: {} }),
      trustedProxy,
    };
    if (change === "mode") {
      auth.mode = "token";
    }
    if (change === "roles") {
      cfg.gateway = {};
    }
    if (change === "user-header") {
      trustedProxy.userHeader = "x-unverified-email";
    }
    if (change === "jwt-header") {
      trustedProxy.requiredHeaders = [];
    }
    const result = gatewayPersonPrincipalAuthError(auth, cfg, ["person@example.test"]);
    if (change === "ready") {
      expect(result).toBeUndefined();
    } else {
      expect(result).toContain("Person ingress requires");
    }
  },
);

// Tunnel admission is explicit peer authority, not ambient Tailscale identity.
it.each([undefined, "https://linked-claw.example.test"])(
  "admits tunnel Control UI reads with origin %s while ambient Tailscale is enabled",
  async (origin) => {
    const peerKey = `iroh:${"ef".repeat(32)}`;
    const principal = { kind: "owner" as const, peerKey };
    setOpenClawIdTunnelPrincipalResolver(async () => principal);
    const req = request({ host: "linked-claw.example.test", ...(origin ? { origin } : {}) });
    markGatewayIngressTransport(req, { kind: "openclaw-id-tunnel", peerKey, clientIp: "fd69::1" });
    try {
      await expect(authorizeAvatar(req)).resolves.toMatchObject({
        ok: true,
        method: "trusted-proxy",
        openclawId: principal,
      });
    } finally {
      setOpenClawIdTunnelPrincipalResolver(undefined);
    }
  },
);

// OpenClaw ID tunnel nodes use peer-key admission on the non-UI WebSocket
// surface. Ambient Serve user identity must remain disallowed on that surface.
it("preserves OpenClaw ID tunnel node admission on non-UI WebSockets", async () => {
  const peerKey = `iroh:${"ab".repeat(32)}`;
  const principal = { kind: "node" as const, peerKey };
  setOpenClawIdTunnelPrincipalResolver(async () => principal);
  const req = request({ host: "linked-claw.example.test" });
  markGatewayIngressTransport(req, { kind: "openclaw-id-tunnel", peerKey, clientIp: "fd69::1" });
  const options = {
    auth: {
      mode: "trusted-proxy" as const,
      allowTailscale: true,
      trustedProxy: { userHeader: "x-user", allowLoopback: true },
    },
    connectAuth: null,
    req,
    trustedProxies: ["127.0.0.1"],
  };
  try {
    await expect(authorizeWsGatewayConnect(options)).resolves.toMatchObject({
      ok: true,
      method: "trusted-proxy",
      openclawId: principal,
    });
    await expect(authorizeHttpGatewayConnect(options)).resolves.toMatchObject({
      ok: false,
      reason: "openclaw_id_node_role_required",
    });
  } finally {
    setOpenClawIdTunnelPrincipalResolver(undefined);
  }
});

it("allows owner ingress with definitions alone but refuses it with a named-role default", () => {
  const cfg: OpenClawConfig = {
    gateway: {
      roles: {
        definitions: {
          guest: { sessions: { others: "none" }, agents: [], scopes: [] },
        },
      },
    },
  };
  const auth = resolveGatewayAuth({ authConfig: { mode: "token", token: "test-secret" }, env: {} });
  const principal = { kind: "owner" as const };
  expect(gatewayIngressPrincipalAuthError(auth, cfg, principal)).toBeUndefined();
  cfg.gateway!.roles!.default = "guest";
  expect(gatewayIngressPrincipalAuthError(auth, cfg, principal)).toContain("gateway.roles");
});
