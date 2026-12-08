import { describe, expect, it, vi } from "vitest";
import { verifyPairedDeviceToken } from "../../../infra/device-pairing-token-policy.js";
import type { PairedDevice } from "../../../infra/device-pairing.types.js";
import { createTestGatewayScheduler } from "../../../test-utils/gateway-scheduler-clock.js";
import { createGatewayAuthRateLimiter, type AuthRateLimiter } from "../../auth-rate-limit.js";
import { resolveConnectAuthDecision, resolveConnectAuthState } from "./auth-context.js";

type ConnectAuthState = Awaited<ReturnType<typeof resolveConnectAuthState>>;

type VerifyDeviceTokenFn = Parameters<typeof resolveConnectAuthDecision>[0]["verifyDeviceToken"];
type VerifyBootstrapTokenFn = Parameters<
  typeof resolveConnectAuthDecision
>[0]["verifyBootstrapToken"];
type DeviceTokenResult = Awaited<ReturnType<VerifyDeviceTokenFn>>;
type BootstrapTokenResult = Awaited<ReturnType<VerifyBootstrapTokenFn>>;
type ConnectAuthRole = Parameters<typeof resolveConnectAuthDecision>[0]["role"];
type TokenBucketScope = "bootstrap-token" | "device-token" | "shared-secret";

const CLIENT_IP = "203.0.113.20";
const BOOTSTRAP_TOKEN = "bootstrap-token";
const DEVICE_TOKEN = "device-token";

it.each(["member", "removed"])(
  "keeps %s tunnel auth terminal despite valid bootstrap/device credentials",
  async (kind) => {
    const authResult =
      kind === "member"
        ? {
            ok: true,
            method: "trusted-proxy" as const,
            openclawId: {
              kind: "member" as const,
              peerKey: "iroh:test",
              accountId: "viewer",
              role: "viewer" as const,
            },
          }
        : { ok: false, reason: "openclaw_id_not_admitted" };
    const verifyBootstrapToken = createVerifyBootstrapToken({ ok: true });
    const verifyDeviceToken = createVerifyDeviceToken({ ok: true });
    const result = await resolveDeviceTokenDecision({
      stateOverrides: {
        authResult,
        authOk: authResult.ok,
        authMethod: "trusted-proxy",
        bootstrapTokenCandidate: BOOTSTRAP_TOKEN,
      },
      verifyBootstrapToken,
      verifyDeviceToken,
    });
    expect(result.authResult).toEqual(authResult);
    expect(result.authOk).toBe(authResult.ok);
    expect(result.authMethod).toBe("trusted-proxy");
    expect(verifyBootstrapToken).not.toHaveBeenCalled();
    expect(verifyDeviceToken).not.toHaveBeenCalled();
  },
);

function createTokenBucketRateLimiter(
  scopes: Partial<Record<TokenBucketScope, { allowed: boolean; retryAfterMs?: number }>> = {},
) {
  const configured: Record<string, { allowed: boolean; retryAfterMs?: number }> = scopes;
  const check = vi.fn((_ip: string | undefined, scope?: string) => {
    const cfg = configured[scope ?? ""] ?? { allowed: true };
    return { allowed: cfg.allowed, retryAfterMs: cfg.retryAfterMs ?? 5_000 };
  });
  const reset = vi.fn();
  const recordFailure = vi.fn();
  const recordFailureAndDelay = vi.fn<AuthRateLimiter["recordFailureAndDelay"]>(
    async (ip, scope) => {
      recordFailure(ip, scope);
    },
  );
  return {
    limiter: { check, reset, recordFailure, recordFailureAndDelay } as unknown as AuthRateLimiter,
    check,
    reset,
    recordFailure,
  };
}

function createBootstrapOnlyState(): Partial<ConnectAuthState> {
  return {
    bootstrapTokenCandidate: BOOTSTRAP_TOKEN,
    deviceTokenCandidate: undefined,
    deviceTokenCandidateSource: undefined,
  };
}

function createVerifyDeviceToken(result: DeviceTokenResult) {
  return vi.fn<VerifyDeviceTokenFn>(async () => result);
}

function createVerifyBootstrapToken(result: BootstrapTokenResult) {
  return vi.fn<VerifyBootstrapTokenFn>(async () => result);
}

async function resolveDeviceTokenDecision(params: {
  verifyDeviceToken: VerifyDeviceTokenFn;
  verifyBootstrapToken?: VerifyBootstrapTokenFn;
  stateOverrides?: Partial<ConnectAuthState>;
  rateLimiter?: AuthRateLimiter;
  clientIp?: string;
  role?: ConnectAuthRole;
  scopes?: string[];
}) {
  return await resolveConnectAuthDecision({
    state: {
      authResult: { ok: false, reason: "token_mismatch" },
      authOk: false,
      authMethod: "token",
      sharedAuthOk: false,
      pendingSharedAuthFailure: false,
      deviceTokenCandidate: "device-token",
      deviceTokenCandidateSource: "shared-token-fallback",
      ...params.stateOverrides,
    },
    hasDeviceIdentity: true,
    deviceId: "dev-1",
    publicKey: "pub-1",
    role: params.role ?? "operator",
    scopes: params.scopes ?? ["operator.read"],
    verifyBootstrapToken:
      params.verifyBootstrapToken ??
      (async () => ({ ok: false, reason: "bootstrap_token_invalid" })),
    verifyDeviceToken: params.verifyDeviceToken,
    rateLimiter: params.rateLimiter,
    clientIp: params.clientIp,
  });
}

async function resolveBootstrapFixture(
  params: {
    blocked?: boolean;
    invalid?: boolean;
    withDeviceFallback?: boolean;
    sharedAuth?: boolean;
  } = {},
) {
  const rateLimiter = createTokenBucketRateLimiter(
    params.blocked ? { "bootstrap-token": { allowed: false, retryAfterMs: 30_000 } } : {},
  );
  const verifyBootstrapToken = createVerifyBootstrapToken(
    params.invalid ? { ok: false, reason: "bootstrap_token_invalid" } : { ok: true },
  );
  const verifyDeviceToken = createVerifyDeviceToken({ ok: true });
  const decision = await resolveDeviceTokenDecision({
    verifyBootstrapToken,
    verifyDeviceToken,
    rateLimiter: params.sharedAuth ? undefined : rateLimiter.limiter,
    clientIp: params.sharedAuth ? undefined : CLIENT_IP,
    role: params.sharedAuth ? "node" : "operator",
    scopes: params.sharedAuth ? [] : ["operator.read"],
    stateOverrides: {
      ...(params.withDeviceFallback
        ? { bootstrapTokenCandidate: BOOTSTRAP_TOKEN, deviceTokenCandidate: DEVICE_TOKEN }
        : createBootstrapOnlyState()),
      ...(params.sharedAuth
        ? {
            authResult: { ok: true, method: "tailscale" as const },
            authOk: true,
            authMethod: "tailscale" as const,
          }
        : {}),
    },
  });
  return { decision, verifyDeviceToken, rateLimiter, verifyBootstrapToken };
}

describe("resolveConnectAuthDecision", () => {
  it.each(
    (["issuer-generation-stale", "legacy-browser-token"] as const).flatMap((reason) =>
      (["explicit-device-token", "shared-token-fallback"] as const).map((source) => ({
        reason,
        source,
      })),
    ),
  )(
    "preserves $reason without charging or resetting $source guesses",
    async ({ reason, source }) => {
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
      try {
        rateLimiter.recordFailure(CLIENT_IP, "device-token");
        rateLimiter.recordFailure(CLIENT_IP, "shared-secret");
        for (let attempt = 0; attempt < 11; attempt++) {
          const decision = await resolveDeviceTokenDecision({
            verifyDeviceToken: async (params) =>
              verifyPairedDeviceToken(device, {
                ...params,
                requiredSharedGatewaySessionGeneration: "new-generation",
              }),
            rateLimiter,
            clientIp: CLIENT_IP,
            stateOverrides: {
              pendingSharedAuthFailure: source === "shared-token-fallback",
              deviceTokenCandidateSource: source,
            },
          });
          expect(decision).toMatchObject({ authOk: false, authResult: { ok: false, reason } });
        }
        for (const scope of ["device-token", "shared-secret"]) {
          expect(rateLimiter.check(CLIENT_IP, scope)).toMatchObject({
            allowed: true,
            remaining: 9,
          });
        }
      } finally {
        rateLimiter.dispose();
      }
    },
  );

  it.each(["proxy_attribution_required", "token_redacted_config", "password_redacted_config"])(
    "does not try credential fallbacks after %s",
    async (reason) => {
      const verifyDeviceToken = createVerifyDeviceToken({ ok: true });
      const verifyBootstrapToken = createVerifyBootstrapToken({ ok: true });
      const decision = await resolveDeviceTokenDecision({
        verifyDeviceToken,
        verifyBootstrapToken,
        stateOverrides: {
          authResult: { ok: false, reason },
          bootstrapTokenCandidate: BOOTSTRAP_TOKEN,
        },
      });

      expect(decision).toMatchObject({ authOk: false, authResult: { reason } });
      expect(verifyDeviceToken).not.toHaveBeenCalled();
      expect(verifyBootstrapToken).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["explicit-device-token", "device_token_mismatch", { ok: false }, "operator.read"],
    [
      "shared-token-fallback",
      "scope_mismatch",
      { ok: false, reason: "scope-mismatch" },
      "operator.admin",
    ],
  ] as const)("reports %s rejection as %s", async (source, reason, result, scope) => {
    const decision = await resolveDeviceTokenDecision({
      verifyDeviceToken: createVerifyDeviceToken(result),
      scopes: [scope],
      stateOverrides: { deviceTokenCandidateSource: source },
    });
    expect(decision).toMatchObject({ authOk: false, authResult: { reason } });
  });

  it("accepts valid device tokens and marks auth method as device-token", async () => {
    const rateLimiter = createTokenBucketRateLimiter();
    const verifyDeviceToken = createVerifyDeviceToken({ ok: true });
    const decision = await resolveDeviceTokenDecision({
      verifyDeviceToken,
      rateLimiter: rateLimiter.limiter,
      clientIp: CLIENT_IP,
    });
    expect(decision).toMatchObject({ authOk: true, authMethod: "device-token" });
    expect(verifyDeviceToken).toHaveBeenCalledOnce();
    expect(rateLimiter.reset).toHaveBeenCalledWith(CLIENT_IP, "device-token");
  });

  it("returns rate-limited auth result without verifying device token", async () => {
    const rateLimiter = createTokenBucketRateLimiter({
      "device-token": { allowed: false, retryAfterMs: 60_000 },
    });
    const verifyDeviceToken = createVerifyDeviceToken({ ok: true });
    const decision = await resolveDeviceTokenDecision({
      verifyDeviceToken,
      rateLimiter: rateLimiter.limiter,
      clientIp: CLIENT_IP,
    });
    expect(decision).toMatchObject({
      authOk: false,
      authResult: { reason: "rate_limited", retryAfterMs: 60_000 },
    });
    expect(verifyDeviceToken).not.toHaveBeenCalled();
  });

  it.each([
    ["bootstrap-token", { sharedAuth: true }, 1, 0, false],
    ["tailscale", { sharedAuth: true, invalid: true }, 1, 0, false],
    ["device-token", { blocked: true, withDeviceFallback: true }, 0, 1, false],
    ["bootstrap-token", {}, 1, 0, true],
  ] as const)(
    "selects %s with bootstrap inputs %j",
    async (authMethod, params, bootstrapChecks, deviceChecks, resets) => {
      const { decision, verifyBootstrapToken, verifyDeviceToken, rateLimiter } =
        await resolveBootstrapFixture(params);
      expect(decision).toMatchObject({ authOk: true, authMethod });
      expect(verifyBootstrapToken).toHaveBeenCalledTimes(bootstrapChecks);
      expect(verifyDeviceToken).toHaveBeenCalledTimes(deviceChecks);
      if (resets) {
        expect(rateLimiter.reset).toHaveBeenCalledWith(CLIENT_IP, "bootstrap-token");
        expect(rateLimiter.recordFailure).not.toHaveBeenCalledWith(CLIENT_IP, "bootstrap-token");
      }
    },
  );

  it("records a bootstrap-token failure when final auth rejects", async () => {
    const { rateLimiter } = await resolveBootstrapFixture({ invalid: true });
    expect(rateLimiter.recordFailure).toHaveBeenCalledWith(CLIENT_IP, "bootstrap-token");
    expect(rateLimiter.reset).not.toHaveBeenCalledWith(CLIENT_IP, "bootstrap-token");
  });

  it("does not record a bootstrap-token failure when device-token fallback succeeds", async () => {
    const { decision, rateLimiter } = await resolveBootstrapFixture({
      invalid: true,
      withDeviceFallback: true,
    });
    expect(decision).toMatchObject({ authOk: true, authMethod: "device-token" });
    expect(rateLimiter.recordFailure).not.toHaveBeenCalledWith(CLIENT_IP, "bootstrap-token");
  });

  it("serializes concurrent bootstrap-token failures before checking the next attempt", async () => {
    const rateLimiter = createGatewayAuthRateLimiter(
      {
        maxAttempts: 3,
        windowMs: 60_000,
        lockoutMs: 60_000,
        exemptLoopback: false,
        pruneIntervalMs: 0,
      },
      { scheduler: createTestGatewayScheduler() },
    );
    let activeBootstrapChecks = 0;
    let maxActiveBootstrapChecks = 0;
    const verifyBootstrapToken = vi.fn<VerifyBootstrapTokenFn>(async () => {
      activeBootstrapChecks += 1;
      maxActiveBootstrapChecks = Math.max(maxActiveBootstrapChecks, activeBootstrapChecks);
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
      activeBootstrapChecks -= 1;
      return { ok: false, reason: "bootstrap_token_invalid" };
    });
    const verifyDeviceToken = createVerifyDeviceToken({ ok: true });
    try {
      const decisions = await Promise.all(
        Array.from(
          { length: 8 },
          async () =>
            await resolveDeviceTokenDecision({
              verifyBootstrapToken,
              verifyDeviceToken,
              rateLimiter,
              clientIp: CLIENT_IP,
              stateOverrides: createBootstrapOnlyState(),
            }),
        ),
      );
      const reasons = decisions.map((decision) => decision.authResult.reason);
      expect(reasons.filter((reason) => reason === "bootstrap_token_invalid")).toHaveLength(3);
      expect(reasons.filter((reason) => reason === "rate_limited")).toHaveLength(5);
      expect(verifyBootstrapToken).toHaveBeenCalledTimes(3);
      expect(maxActiveBootstrapChecks).toBe(1);
      expect(verifyDeviceToken).not.toHaveBeenCalled();
    } finally {
      rateLimiter.dispose();
    }
  });
});
