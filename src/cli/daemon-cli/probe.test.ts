import "../../test-utils/prepare-compiled-subprocesses.js";
import { assert, describe, expect, it, vi } from "vitest";
import { gatewayProbeResultSawGateway } from "../../commands/gateway-health-auth-diagnostic.js";
import { probeGatewayStatus } from "./probe.js";
import type { DaemonStatus } from "./status.gather.js";

const callGatewayMock = vi.hoisted(() => vi.fn());
const probeGatewayMock = vi.hoisted(() => vi.fn());

vi.mock("../../gateway/call.js", () => ({
  callGateway: (...args: unknown[]) => callGatewayMock(...args),
}));

vi.mock("../../gateway/probe.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/probe.js")>()),
  probeGateway: (...args: unknown[]) => probeGatewayMock(...args),
}));

vi.mock("../progress.js", () => ({
  withProgress: async (_opts: unknown, fn: () => Promise<unknown>) => await fn(),
}));

function createDaemonStatus(rpc: NonNullable<DaemonStatus["rpc"]>): DaemonStatus {
  return {
    service: {
      label: "test service",
      loaded: true,
      loadState: { status: "loaded" },
      loadedText: "loaded",
      notLoadedText: "not loaded",
    },
    rpc,
    extraServices: [],
  };
}

describe("probeGatewayStatus", () => {
  const url = "ws://127.0.0.1:19191";
  const timeoutMs = 5_000;

  function resetGatewayMocks() {
    callGatewayMock.mockReset();
    probeGatewayMock.mockReset();
  }

  function createSecretRefConfig() {
    return {
      gateway: {
        auth: {
          mode: "token",
          token: { source: "exec", provider: "vault", id: "gateway/token" },
        },
      },
      secrets: {
        providers: {
          vault: { source: "exec", command: "/bin/false" },
        },
      },
    } as const;
  }

  async function probeFailedJsonStatus() {
    const result = await probeGatewayStatus({ url, timeoutMs, json: true });
    assert(!result.ok);
    if (result.ok) {
      throw new Error("expected failed gateway probe");
    }
    return result;
  }

  const pairingPendingAuth = {
    role: null,
    scopes: [],
    capability: "pairing_pending",
  } as const;

  function mockPairingPendingCloseProbe(error: string | null) {
    probeGatewayMock.mockResolvedValueOnce({
      ok: false,
      error,
      close: { code: 1008, reason: "pairing required" },
      auth: pairingPendingAuth,
      gatewayReached: true,
    });
  }

  function expectPairingPendingCloseResult(result: Awaited<ReturnType<typeof probeGatewayStatus>>) {
    expect(result).toEqual({
      ok: false,
      kind: "connect",
      capability: "pairing_pending",
      gatewayReached: true,
      auth: pairingPendingAuth,
      connectFailure: { kind: "pairing-required" },
      error: "gateway closed (1008): pairing required",
    });
  }

  it("projects allowlisted connect failure details without serializing raw payloads", async () => {
    probeGatewayMock.mockResolvedValueOnce({
      ok: false,
      error: "connect failed",
      close: { code: 1008, reason: "connect failed" },
      connectErrorDetails: {
        code: "PAIRING_REQUIRED",
        reason: "scope-upgrade",
        secret: "do-not-print",
      },
      auth: pairingPendingAuth,
      gatewayReached: true,
    });

    const result = await probeFailedJsonStatus();
    expect(result.connectFailure).toEqual({
      kind: "pairing-required",
      detailCode: "PAIRING_REQUIRED",
    });
    expect(result).not.toHaveProperty("connectErrorDetails");
    expect(gatewayProbeResultSawGateway(result)).toBe(true);

    const json = JSON.stringify(createDaemonStatus(result));
    expect(json).not.toContain("do-not-print");
    expect(json).not.toContain('"secret"');
    expect(json).not.toContain("scope-upgrade");
  });

  it.each(["connect ECONNREFUSED 127.0.0.1:19191"])(
    "does not treat an unvalidated transport close with error %s as a Gateway response",
    async (error) => {
      probeGatewayMock.mockResolvedValueOnce({
        ok: false,
        error,
        close: { code: 1006, reason: "" },
      });

      const result = await probeFailedJsonStatus();
      expect(gatewayProbeResultSawGateway(result)).toBe(false);
    },
  );

  it("omits unknown detail codes from serialized daemon status", async () => {
    probeGatewayMock.mockResolvedValueOnce({
      ok: false,
      error: "connect failed",
      close: { code: 1008, reason: "connect failed" },
      connectErrorDetails: {
        code: "FUTURE_SENSITIVE_CODE",
        secret: "do-not-print-unknown",
      },
      auth: pairingPendingAuth,
    });

    const result = await probeFailedJsonStatus();
    expect(result.connectFailure).toEqual({ kind: "gateway-rejected" });

    const json = JSON.stringify(createDaemonStatus(result));
    expect(json).not.toContain("FUTURE_SENSITIVE_CODE");
    expect(json).not.toContain("do-not-print-unknown");
  });

  it.each([undefined])(
    "uses a status RPC with local port override %s when requireRpc is enabled",
    async (localPortOverride) => {
      resetGatewayMocks();
      callGatewayMock.mockImplementationOnce(async (opts) => {
        opts.onHelloOk?.({
          server: { version: "2026.8.1", buildId: "build-1", connId: "conn-1" },
          auth: { role: "operator", scopes: ["operator.admin"] },
        });
        return { runtimeVersion: "2026.8.1", status: "ok" };
      });

      const result = await probeGatewayStatus({
        url,
        token: "temp-token",
        tlsFingerprint: "abc123",
        timeoutMs,
        json: true,
        requireRpc: true,
        localPortOverride,
        configPath: "/tmp/openclaw-daemon/openclaw.json",
      });

      expect(result).toEqual({
        ok: true,
        kind: "read",
        capability: "admin_capable",
        auth: {
          role: "operator",
          scopes: ["operator.admin"],
          capability: "admin_capable",
        },
        server: {
          version: "2026.8.1",
          buildId: "build-1",
          connId: "conn-1",
        },
        version: "2026.8.1",
      });
      expect(probeGatewayMock).not.toHaveBeenCalled();
      expect(callGatewayMock).toHaveBeenCalledOnce();
      expect(callGatewayMock).toHaveBeenCalledWith({
        localPortOverride,
        token: "temp-token",
        password: undefined,
        tlsFingerprint: "abc123",
        preauthHandshakeTimeoutMs: undefined,
        method: "status",
        timeoutMs: 5_000,
        sharedStateMode: "read-only",
        skipImplicitAuth: true,
        configPath: "/tmp/openclaw-daemon/openclaw.json",
        serviceTargetUrl: "ws://127.0.0.1:19191",
        onHelloOk: expect.any(Function),
      });
    },
  );

  it("keeps required status to one timeout-bound RPC", async () => {
    resetGatewayMocks();
    callGatewayMock.mockResolvedValueOnce({ status: "ok" });
    const config = {};

    await probeGatewayStatus({
      url,
      token: "temp-token",
      config,
      preauthHandshakeTimeoutMs: 30_000,
      timeoutMs: 30_000,
      requireRpc: true,
    });

    expect(probeGatewayMock).not.toHaveBeenCalled();
    expect(callGatewayMock).toHaveBeenCalledOnce();
    expect(callGatewayMock).toHaveBeenCalledWith({
      token: "temp-token",
      password: undefined,
      tlsFingerprint: undefined,
      preauthHandshakeTimeoutMs: 30_000,
      config,
      localPortOverride: undefined,
      method: "status",
      timeoutMs: 30_000,
      sharedStateMode: "read-only",
      skipImplicitAuth: true,
      serviceTargetUrl: "ws://127.0.0.1:19191",
      onHelloOk: expect.any(Function),
    });
  });

  it("omits config-backed credentials from the status RPC when disabled", async () => {
    resetGatewayMocks();
    callGatewayMock.mockResolvedValueOnce({ status: "ok" });
    probeGatewayMock.mockResolvedValueOnce({
      ok: true,
      auth: {
        role: "operator",
        scopes: ["operator.admin"],
        capability: "admin_capable",
      },
    });
    const config = createSecretRefConfig();

    await probeGatewayStatus({
      url,
      token: "temp-token",
      config,
      timeoutMs,
      requireRpc: true,
      allowRpcConfigCredentials: false,
    });

    expect(callGatewayMock).toHaveBeenCalledWith({
      token: "temp-token",
      password: undefined,
      tlsFingerprint: undefined,
      preauthHandshakeTimeoutMs: undefined,
      method: "status",
      timeoutMs: 5_000,
      sharedStateMode: "read-only",
      skipImplicitAuth: true,
      onHelloOk: expect.any(Function),
      localPortOverride: undefined,
      serviceTargetUrl: "ws://127.0.0.1:19191",
    });
  });

  it("fails before the status RPC when config credentials are disabled without explicit auth", async () => {
    resetGatewayMocks();

    const result = await probeGatewayStatus({
      url,
      config: createSecretRefConfig(),
      timeoutMs,
      requireRpc: true,
      allowRpcConfigCredentials: false,
    });

    expect(result).toEqual({
      ok: false,
      kind: "read",
      connectFailure: { kind: "unreachable" },
      error:
        "gateway status RPC skipped because configured gateway credentials are disabled for this status request",
    });
    expect(callGatewayMock).not.toHaveBeenCalled();
    expect(probeGatewayMock).not.toHaveBeenCalled();
  });

  it("prefers the close reason over a generic timeout when both are present", async () => {
    resetGatewayMocks();
    mockPairingPendingCloseProbe("timeout");

    const result = await probeGatewayStatus({
      url,
      timeoutMs,
    });

    expectPairingPendingCloseResult(result);
  });

  it("redacts credential-bearing URLs echoed in probe failure text", async () => {
    resetGatewayMocks();
    probeGatewayMock.mockResolvedValueOnce({
      ok: false,
      error: "connect failed to ws://user:secret@gw.example.com:18789?token=abc123",
      close: null,
    });

    const result = await probeGatewayStatus({
      url,
      timeoutMs,
    });

    assert(!result.ok);
    expect(result.error).not.toContain("secret");
    expect(result.error).not.toContain("abc123");
    expect(result.error).toContain("ws://***:***@gw.example.com:18789?token=***");
  });

  it("redacts credential-bearing URLs in thrown probe errors", async () => {
    resetGatewayMocks();
    probeGatewayMock.mockRejectedValueOnce(
      new Error("dial ws://user:secret@gw.example.com:18789 refused"),
    );

    const result = await probeGatewayStatus({
      url,
      timeoutMs,
    });

    assert(!result.ok);
    expect(result.error).not.toContain("secret");
    expect(result.error).toContain("ws://***:***@gw.example.com:18789");
  });

  it("preserves event-loop evidence when an admitted status RPC times out", async () => {
    resetGatewayMocks();
    callGatewayMock.mockImplementationOnce(async (opts) => {
      opts.onHelloOk({
        auth: { role: "operator", scopes: ["operator.read"] },
        server: { version: "2026.9.17", connId: "conn-busy" },
        snapshot: {
          health: {
            eventLoop: {
              degraded: true,
              reasons: ["event_loop_delay", "event_loop_utilization"],
              intervalMs: 5_000,
              delayP99Ms: 5_079,
              delayMaxMs: 5_100,
              utilization: 1,
              cpuCoreRatio: 0.94,
            },
          },
        },
      });
      const error = new Error("gateway timeout after 5000ms");
      error.name = "GatewayTransportError";
      Object.assign(error, {
        kind: "timeout",
        connectionDetails: { url: "ws://127.0.0.1:19191" },
      });
      throw error;
    });

    const result = await probeGatewayStatus({
      url,
      token: "temp-token",
      timeoutMs,
      requireRpc: true,
    });

    expect(result).toMatchObject({
      ok: false,
      kind: "read",
      gatewayReached: true,
      timedOut: true,
      eventLoop: {
        degraded: true,
        delayP99Ms: 5_079,
        utilization: 1,
      },
    });
  });

  it("passes an explicit CLI --url override to callGateway", async () => {
    resetGatewayMocks();
    callGatewayMock.mockImplementationOnce(async (opts) => {
      opts.onHelloOk?.({
        server: { version: "2026.8.1", buildId: "build-1", connId: "conn-1" },
        auth: { role: "operator", scopes: ["operator.admin"] },
      });
      return { status: "ok" };
    });

    const urlOverride = "wss://explicit.example:19001";
    await probeGatewayStatus({
      url,
      urlOverride,
      token: "explicit-token",
      timeoutMs,
      requireRpc: true,
    });

    expect(callGatewayMock).toHaveBeenCalledOnce();
    expect(callGatewayMock).toHaveBeenCalledWith(expect.objectContaining({ url: urlOverride }));
    expect(callGatewayMock).toHaveBeenCalledWith(
      expect.not.objectContaining({ serviceTargetUrl: expect.anything() }),
    );
  });
});
