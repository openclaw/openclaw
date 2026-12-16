import { expect, it, vi } from "vitest";
import { verifyPairedDeviceToken } from "../../../infra/device-pairing-token-policy.js";
import type { PairedDevice } from "../../../infra/device-pairing.types.js";
import { createTestGatewayScheduler } from "../../../test-utils/gateway-scheduler-clock.js";
import { createGatewayAuthRateLimiter, type AuthRateLimiter } from "../../auth-rate-limit.js";
import { resolveConnectAuthDecision, resolveConnectAuthState } from "./auth-context.js";

type ResolveConnectAuthStateParams = Parameters<typeof resolveConnectAuthState>[0];
const CLIENT_IP = "203.0.113.20";
const DEVICE_TOKEN = "device-token";

function createLimiter({ allowed = true, retryAfterMs = 5_000 } = {}) {
  const recordFailure = vi.fn<AuthRateLimiter["recordFailure"]>();
  return {
    check: vi.fn<AuthRateLimiter["check"]>(() => ({ allowed, remaining: 10, retryAfterMs })),
    reset: vi.fn<AuthRateLimiter["reset"]>(),
    recordFailure,
    recordFailureAndDelay: vi.fn<AuthRateLimiter["recordFailureAndDelay"]>(async (ip, scope) => {
      recordFailure(ip, scope);
    }),
    size: vi.fn(() => 0),
    prune: vi.fn(),
    dispose: vi.fn(),
  };
}

async function resolveTokenAuthState(params: Partial<ResolveConnectAuthStateParams>) {
  return await resolveConnectAuthState({
    resolvedAuth: { mode: "token", token: "correct-secret", allowTailscale: false },
    connectAuth: {},
    hasDeviceIdentity: true,
    req: { headers: {}, socket: { remoteAddress: CLIENT_IP } } as never,
    trustedProxies: [],
    allowRealIpFallback: false,
    rateLimiter: createLimiter(),
    clientIp: CLIENT_IP,
    ...params,
  });
}

function resolveDeviceAuth(
  state: Parameters<typeof resolveConnectAuthDecision>[0]["state"],
  rateLimiter: AuthRateLimiter,
) {
  return resolveConnectAuthDecision({
    state,
    hasDeviceIdentity: true,
    deviceId: "dev-1",
    publicKey: "pub-1",
    role: "operator",
    scopes: ["operator.read"],
    verifyBootstrapToken: async () => ({ ok: false, reason: "bootstrap_token_invalid" }),
    verifyDeviceToken: async () => ({ ok: true }),
    rateLimiter,
    clientIp: CLIENT_IP,
  });
}

it("defers shared-secret failures when an explicit device token is also present", async () => {
  const rateLimiter = createLimiter();
  const state = await resolveTokenAuthState({
    connectAuth: { token: "wrong-secret", deviceToken: "fake-device-token" },
    rateLimiter,
  });

  expect(state).toMatchObject({
    authOk: false,
    authResult: { reason: "token_mismatch" },
    pendingSharedAuthFailure: true,
  });
  expect(rateLimiter.recordFailure).not.toHaveBeenCalled();
});

it("does not apply shared-secret lockouts to explicit device-token-only handshakes", async () => {
  const rateLimiter = createLimiter({ allowed: false });

  const state = await resolveTokenAuthState({
    connectAuth: { deviceToken: "device-token-only" },
    rateLimiter,
  });

  expect(state.authOk).toBe(false);
  expect(state.authResult.rateLimited).not.toBe(true);
  expect(rateLimiter.check).not.toHaveBeenCalled();
});
it("sets sharedAuthOk false when auth mode is none (no shared secret provided)", async () => {
  const state = await resolveTokenAuthState({
    resolvedAuth: { mode: "none", allowTailscale: false },
    hasDeviceIdentity: false,
    req: { headers: {}, socket: { remoteAddress: "127.0.0.1" } } as never,
    clientIp: "127.0.0.1",
  });
  expect(state).toMatchObject({ authOk: true, authMethod: "none", sharedAuthOk: false });
});

it.each(["token", "password"] as const)(
  "records a wrong shared %s after device-token auth succeeds",
  async (mode) => {
    const rateLimiter = createLimiter();
    const state = await resolveTokenAuthState({
      resolvedAuth: { mode, [mode]: "correct-secret", allowTailscale: false },
      connectAuth: { [mode]: "wrong-secret", deviceToken: DEVICE_TOKEN },
      rateLimiter,
    });
    const decision = await resolveDeviceAuth(state, rateLimiter);

    expect(decision).toMatchObject({ authOk: true, authMethod: "device-token" });
    expect(rateLimiter.recordFailureAndDelay).toHaveBeenCalledExactlyOnceWith(
      CLIENT_IP,
      "shared-secret",
    );
    expect(rateLimiter.reset).not.toHaveBeenCalledWith(CLIENT_IP, "shared-secret");
    expect(rateLimiter.reset).toHaveBeenCalledWith(CLIENT_IP, "device-token");
  },
);

it("does not let valid device reconnects consume remote shared-secret attempts", async () => {
  const limiter = createGatewayAuthRateLimiter(
    {
      maxAttempts: 2,
      windowMs: 60_000,
      lockoutMs: 60_000,
      pruneIntervalMs: 0,
    },
    { scheduler: createTestGatewayScheduler() },
  );
  try {
    limiter.recordFailure(CLIENT_IP, "shared-secret");
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const state = await resolveTokenAuthState({
        connectAuth: { token: "device", deviceToken: "device" },
        rateLimiter: limiter,
      });
      const decision = await resolveDeviceAuth(state, limiter);
      expect(decision.authOk).toBe(true);
    }

    expect(limiter.check(CLIENT_IP, "shared-secret")).toMatchObject({
      allowed: true,
      remaining: 1,
    });
  } finally {
    limiter.dispose();
  }
});

it.each(
  (["token", "password"] as const).flatMap((mode) =>
    (["issuer-generation-stale", "legacy-browser-token"] as const).flatMap((reason) =>
      [
        {
          name: "explicit device token",
          connectAuth: { deviceToken: DEVICE_TOKEN },
          chargeSharedSecret: false,
        },
        {
          name: "auth.token fallback",
          connectAuth: { token: DEVICE_TOKEN },
          chargeSharedSecret: false,
        },
        {
          name: "matching token and password",
          connectAuth: { token: DEVICE_TOKEN, password: DEVICE_TOKEN },
          chargeSharedSecret: false,
        },
        {
          name: "separate password beside token fallback",
          connectAuth: { token: DEVICE_TOKEN, password: "wrong-password" },
          chargeSharedSecret: mode === "password",
        },
        {
          name: "wrong shared secret beside explicit device token",
          connectAuth: { deviceToken: DEVICE_TOKEN, [mode]: "wrong-secret" },
          chargeSharedSecret: true,
        },
        {
          name: "matching explicit and shared token",
          connectAuth: { deviceToken: DEVICE_TOKEN, token: DEVICE_TOKEN },
          chargeSharedSecret: false,
        },
      ].map((scenario) => Object.assign(scenario, { mode, reason })),
    ),
  ),
)(
  "accounts for the compared credential: $mode / $reason / $name",
  async ({ mode, reason, connectAuth, chargeSharedSecret }) => {
    const device: PairedDevice = {
      deviceId: "dev-1",
      publicKey: "pub-1",
      clientId: "openclaw-control-ui",
      roles: ["operator"],
      approvedScopes: ["operator.read"],
      createdAtMs: 1,
      approvedAtMs: 1,
      tokens: {
        operator: {
          token: DEVICE_TOKEN,
          role: "operator",
          scopes: ["operator.read"],
          createdAtMs: 1,
          ...(reason === "issuer-generation-stale"
            ? { issuer: { kind: "shared-gateway-auth", generation: "old-generation" } }
            : {}),
        },
      },
    };
    const rateLimiter = createGatewayAuthRateLimiter(
      { pruneIntervalMs: 0 },
      { scheduler: createTestGatewayScheduler() },
    );
    const resolve = async (auth: ResolveConnectAuthStateParams["connectAuth"]) => {
      const state = await resolveTokenAuthState({
        resolvedAuth: { mode, [mode]: "correct-secret", allowTailscale: false },
        connectAuth: auth,
        rateLimiter,
      });
      const decision = await resolveConnectAuthDecision({
        state,
        hasDeviceIdentity: true,
        deviceId: device.deviceId,
        publicKey: device.publicKey,
        role: "operator",
        scopes: ["operator.read"],
        verifyBootstrapToken: async () => ({ ok: false, reason: "bootstrap_token_invalid" }),
        verifyDeviceToken: async (params) =>
          verifyPairedDeviceToken(device, {
            ...params,
            requiredSharedGatewaySessionGeneration: "new-generation",
          }),
        rateLimiter,
        clientIp: CLIENT_IP,
      });
      return { state, decision };
    };
    try {
      rateLimiter.recordFailure(CLIENT_IP, "device-token");
      rateLimiter.recordFailure(CLIENT_IP, "shared-secret");
      for (let attempt = 0; attempt < 11; attempt++) {
        const { decision } = await resolve(connectAuth);
        expect(decision).toMatchObject({ authOk: false, authResult: { ok: false, reason } });
      }
      expect(rateLimiter.check(CLIENT_IP, "device-token")).toMatchObject({
        allowed: true,
        remaining: 9,
      });
      expect(rateLimiter.check(CLIENT_IP, "shared-secret")).toMatchObject({
        allowed: !chargeSharedSecret,
        remaining: chargeSharedSecret ? 0 : 9,
      });
      if (chargeSharedSecret) {
        const { state, decision } = await resolve({ ...connectAuth, [mode]: "correct-secret" });
        expect(state.authResult).toMatchObject({ ok: false, reason: "rate_limited" });
        expect(decision.authOk).toBe(false);
      }
    } finally {
      rateLimiter.dispose();
    }
  },
);
