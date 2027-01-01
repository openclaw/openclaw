import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupTempDirs, makeTempDir } from "../../test/helpers/temp-dir.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { createUnreachableGatewayProbe } from "./gateway-status/test-support.js";
import { createStatusGatewayProbeBudget } from "./status.gateway-probe-budget.js";
import {
  buildTailscaleHttpsUrl,
  resolveGatewayProbeSnapshot as resolveGatewayProbeSnapshotOwner,
  resolveSharedMemoryStatusSnapshot,
} from "./status.scan.shared.js";

const tempDirs: string[] = [];
const resolveGatewayProbeSnapshot = (
  cfg: Parameters<typeof resolveGatewayProbeSnapshotOwner>[0]["cfg"] = {},
  opts = createStatusGatewayProbeBudget(),
) =>
  resolveGatewayProbeSnapshotOwner({
    cfg,
    opts: { ...opts, includeStartupAdvice: true },
    configPath: "/tmp/openclaw.json",
    env: process.env,
  });

afterEach(() => {
  vi.restoreAllMocks();
  cleanupTempDirs(tempDirs);
});

const mocks = vi.hoisted(() => ({
  buildGatewayConnectionDetailsWithResolvers: vi.fn(),
  resolveGatewayProbeTarget: vi.fn(),
  probeGateway: vi.fn<typeof import("../gateway/probe.js").probeGateway>(),
  waitForGatewayDiagnosticReadiness: vi.fn(),
  callGateway: vi.fn<typeof import("../gateway/call.js").callGateway>(),
  resolveGatewayProbeAuthResolution: vi.fn(),
  getMemorySearchManager: vi.fn(),
}));

function readGatewayCall() {
  expect(mocks.callGateway).toHaveBeenCalledOnce();
  return mocks.callGateway.mock.calls[0]![0];
}

function readProbeCall() {
  expect(mocks.probeGateway).toHaveBeenCalledOnce();
  return mocks.probeGateway.mock.calls[0]![0];
}

function gatewayTarget(url = "ws://127.0.0.1:18789") {
  mocks.buildGatewayConnectionDetailsWithResolvers.mockReturnValue({
    url,
    urlSource: "local loopback",
    message: `Gateway target: ${url}`,
  });
}

const unreachableProbe = (url = "ws://127.0.0.1:18789") =>
  createUnreachableGatewayProbe(url, "timeout");

vi.mock("../gateway/connection-details.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/connection-details.js")>()),
  buildGatewayConnectionDetailsWithResolvers: mocks.buildGatewayConnectionDetailsWithResolvers,
}));

vi.mock("../gateway/probe-target.js", () => ({
  resolveGatewayProbeTarget: mocks.resolveGatewayProbeTarget,
}));

const { readOwner, readLock, readLaunchConfig } = vi.hoisted(() => ({
  readOwner: vi.fn(),
  readLock: vi.fn(),
  readLaunchConfig: vi.fn(),
}));
vi.mock("../infra/gateway-lock.js", () => ({ readActiveGatewayLockIdentity: readLock }));
vi.mock("../cli/daemon-cli/status.config.js", () => ({ readDaemonStatusConfig: readLaunchConfig }));
vi.mock("../infra/gateway-owner-lease.js", () => ({
  readGatewayOwnerLease: readOwner,
  readGatewayOwnerLeaseAsync: readOwner,
}));
vi.mock("../gateway/probe.js", () => ({
  probeGateway: mocks.probeGateway,
}));

vi.mock("../cli/daemon-cli/diagnostic-readiness.js", () => ({
  waitForGatewayDiagnosticReadiness: mocks.waitForGatewayDiagnosticReadiness,
}));

vi.mock("../gateway/call.js", () => ({
  callGateway: mocks.callGateway,
}));

vi.mock("./status.gateway-probe.js", () => ({
  resolveGatewayProbeAuthResolution: mocks.resolveGatewayProbeAuthResolution,
}));

vi.mock("./status.scan.deps.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./status.scan.deps.runtime.js")>()),
  getMemorySearchManager: mocks.getMemorySearchManager,
}));

describe("resolveGatewayProbeSnapshot", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(performance, "now").mockReturnValue(0);
    mocks.waitForGatewayDiagnosticReadiness.mockReset();
    readLaunchConfig.mockReset().mockResolvedValue({
      summary: { valid: true },
      cfg: { gateway: { mode: "local", bind: "loopback" } },
    });
    gatewayTarget();
    mocks.resolveGatewayProbeTarget.mockReturnValue({
      mode: "local",
      gatewayMode: "local",
      remoteUrlMissing: false,
    });
    mocks.resolveGatewayProbeAuthResolution.mockResolvedValue({
      auth: { token: "tok", password: "pw" },
      warning: "warn",
    });
    mocks.callGateway.mockRejectedValue(new Error("status rpc unavailable"));
  });

  it("skips auth resolution and probe for missing remote urls by default", async () => {
    mocks.resolveGatewayProbeTarget.mockReturnValue({
      mode: "remote",
      gatewayMode: "remote",
      remoteUrlMissing: true,
    });
    const result = await resolveGatewayProbeSnapshot();

    expect(mocks.resolveGatewayProbeAuthResolution).not.toHaveBeenCalled();
    expect(mocks.probeGateway).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      remoteUrlMissing: true,
      gatewayMode: "remote",
      gatewayProbe: null,
      gatewayReachable: false,
    });
  });

  it("waits through a 22-second cold start before probing the selected Gateway", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const startedAt = Date.now();
      mocks.waitForGatewayDiagnosticReadiness.mockImplementation(async () => {
        await new Promise((resolve) => {
          setTimeout(resolve, 22_000);
        });
        vi.spyOn(performance, "now").mockReturnValue(22_000);
        return { healthy: true, elapsedMs: 22_000, waitOutcome: "healthy" };
      });
      mocks.probeGateway.mockImplementation(async () => ({
        ...unreachableProbe(),
        ok: Date.now() - startedAt >= 22_000,
      }));
      const pending = resolveGatewayProbeSnapshot();
      await vi.advanceTimersByTimeAsync(22_000);
      const result = await pending;

      expect(result.gatewayReachable).toBe(true);
      expect(result.localGatewayHealthy).toBe(true);
      expect(readProbeCall()).toMatchObject({
        timeoutMs: 38_000,
        auth: { token: "tok", password: "pw" },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { waitOutcome: "stopped-free", startupPhase: undefined, error: "stopped" },
    { waitOutcome: "still-starting", startupPhase: "plugins", error: null },
    { waitOutcome: "timeout", startupPhase: undefined, error: "connection refused" },
  ])(
    "preserves $waitOutcome without another probe budget",
    async ({ waitOutcome, startupPhase, error }) => {
      mocks.resolveGatewayProbeAuthResolution.mockResolvedValue({ auth: {}, warning: undefined });
      mocks.waitForGatewayDiagnosticReadiness.mockResolvedValue({
        healthy: false,
        elapsedMs: 60_000,
        waitOutcome,
        canStartService: true,
        runtime: { status: "stopped" },
        portUsage: { status: "free" },
        startupPhase,
        probeError: error,
      });
      const result = await resolveGatewayProbeSnapshot({
        gateway: { mode: "local", auth: { mode: "none" } },
      });

      expect(result.gatewayProbe).toMatchObject({ ok: false, error });
      expect(result.gatewayProbe?.startupPhase).toBe(startupPhase);
      expect(result.gatewayProbe?.startupCommand).toBe(
        waitOutcome === "stopped-free" ? "start" : undefined,
      );
      expect(result.localGatewayHealthy).toBe(false);
      expect(mocks.probeGateway).not.toHaveBeenCalled();
      expect(mocks.callGateway).not.toHaveBeenCalled();
    },
  );

  it.each([
    [undefined, "run"],
    ["dead", "run"],
    ["live", undefined],
    ["unknown", undefined],
  ] as const)(
    "checks state ownership on a refusal without readiness (owner=%s)",
    async (state, expected) => {
      mocks.resolveGatewayProbeAuthResolution.mockResolvedValue({ auth: {} });
      readOwner.mockReturnValueOnce(state && { state, port: 33541 });
      mocks.probeGateway.mockResolvedValueOnce({
        ...unreachableProbe(),
        connectSocketCode: "ECONNREFUSED",
      });
      const result = await resolveGatewayProbeSnapshot({ gateway: { mode: "local", port: 18789 } });
      expect(result.gatewayProbe?.startupCommand).toBe(expected);
    },
  );

  it.each([60, 100])(
    "keeps overview lock inspection within the budget after %d ms",
    async (elapsed) => {
      const budget = createStatusGatewayProbeBudget(100);
      mocks.probeGateway.mockImplementationOnce(async () => {
        vi.spyOn(performance, "now").mockReturnValue(elapsed);
        return { ...unreachableProbe(), connectSocketCode: "ECONNREFUSED" };
      });
      await resolveGatewayProbeSnapshot({ gateway: { mode: "local", bind: "loopback" } }, budget);
      if (elapsed === 100) {
        expect(readLock).not.toHaveBeenCalled();
      } else {
        expect(readLock).toHaveBeenCalledWith(
          expect.objectContaining({ timeoutMs: 40, signal: expect.any(AbortSignal) }),
        );
      }
    },
  );

  it.each([true, false])(
    "keeps the unauthenticated socket result before service advice (enabled=%s)",
    async (enabled) => {
      const cfg = { gateway: { mode: "local", auth: { mode: "password" } } } as const;
      const error = "connect ECONNREFUSED 127.0.0.1:18789";
      mocks.resolveGatewayProbeAuthResolution.mockResolvedValueOnce({ auth: {} });
      mocks.probeGateway.mockResolvedValueOnce({
        ...unreachableProbe(),
        connectSocketCode: "ECONNREFUSED",
        error,
      });
      mocks.waitForGatewayDiagnosticReadiness.mockImplementationOnce(async () => {
        expect(mocks.probeGateway).toHaveBeenCalledOnce();
        return enabled
          ? {
              waitOutcome: "stopped-free",
              runtime: { status: "stopped" },
              portUsage: { status: "free" },
              canStartService: true,
            }
          : undefined;
      });
      readLaunchConfig.mockResolvedValueOnce({ cfg, summary: { valid: true } });
      const result = await resolveGatewayProbeSnapshot(cfg);
      expect(mocks.waitForGatewayDiagnosticReadiness).toHaveBeenCalledOnce();
      expect(result.gatewayProbe?.error).toBe(error);
      expect(result.gatewayProbe?.startupCommand).toBe(enabled ? "start" : undefined);
    },
  );

  it("keeps the socket error and maintenance refusal without a foreground fallback", async () => {
    const error = "connect ECONNREFUSED 127.0.0.1:18789";
    const startRefusal = { reason: "refuse-manual-start", message: "RefuseManualStart=yes" };
    mocks.resolveGatewayProbeAuthResolution.mockResolvedValueOnce({ auth: {} });
    mocks.probeGateway.mockResolvedValueOnce({
      ...unreachableProbe(),
      connectSocketCode: "ECONNREFUSED",
      error,
    });
    mocks.waitForGatewayDiagnosticReadiness.mockResolvedValueOnce({
      waitOutcome: "stopped-free",
      runtime: { status: "stopped", systemd: { startRefusal } },
      portUsage: { status: "free" },
      startupRecovery: startRefusal.message,
    });

    const result = await resolveGatewayProbeSnapshot({
      gateway: { mode: "local", auth: { mode: "token" } },
    });

    expect(result.gatewayProbe).toMatchObject({ error, startupRecovery: startRefusal.message });
    expect(result.gatewayProbe?.startupCommand).toBeUndefined();
    expect(readLaunchConfig).not.toHaveBeenCalled();
    expect(readLock).not.toHaveBeenCalled();
  });

  it("skips extra service inspection when a credentialless probe reaches the Gateway", async () => {
    mocks.resolveGatewayProbeAuthResolution.mockResolvedValueOnce({ auth: {} });
    mocks.probeGateway.mockResolvedValueOnce({ ...unreachableProbe(), ok: true, error: null });
    const result = await resolveGatewayProbeSnapshot({
      gateway: { mode: "local", auth: { mode: "password" } },
    });
    expect(result.gatewayReachable).toBe(true);
    expect(mocks.waitForGatewayDiagnosticReadiness).not.toHaveBeenCalled();
    expect(readOwner).not.toHaveBeenCalled();
  });

  it("preserves the concrete socket failure without any text-only startup checks", async () => {
    mocks.resolveGatewayProbeAuthResolution.mockResolvedValueOnce({ auth: {} });
    mocks.waitForGatewayDiagnosticReadiness.mockImplementationOnce(async ({ checkServiceStart }) =>
      checkServiceStart
        ? {
            waitOutcome: "stopped-free",
            canStartService: true,
            runtime: { status: "stopped" },
            portUsage: { status: "free" },
          }
        : undefined,
    );
    const error = "connect ECONNREFUSED 127.0.0.1:18789";
    mocks.probeGateway.mockResolvedValueOnce({
      ...unreachableProbe(),
      connectSocketCode: "ECONNREFUSED",
      error,
    });
    const result = await resolveGatewayProbeSnapshotOwner({
      cfg: { gateway: { mode: "local", auth: { mode: "password" } } },
      configPath: "/tmp/openclaw.json",
      env: process.env,
      opts: createStatusGatewayProbeBudget(),
    });
    expect(result.gatewayProbe?.error).toBe(error);
    expect(result.gatewayProbe?.startupCommand).toBeUndefined();
    expect(readLaunchConfig).not.toHaveBeenCalled();
    expect(readOwner).not.toHaveBeenCalled();
    expect(readLock).not.toHaveBeenCalled();
  });

  it("bounds supplemental launch validation by the overview deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const started = Promise.withResolvers<void>();
    const config = Promise.withResolvers<unknown>();
    readLaunchConfig.mockImplementationOnce(() => {
      started.resolve();
      return config.promise;
    });
    mocks.probeGateway.mockResolvedValueOnce({
      ...unreachableProbe(),
      connectSocketCode: "ECONNREFUSED",
    });
    const pending = resolveGatewayProbeSnapshot(
      { gateway: { mode: "local", bind: "loopback" } },
      createStatusGatewayProbeBudget(100),
    );
    try {
      await started.promise;
      vi.spyOn(performance, "now").mockReturnValue(100);
      await vi.advanceTimersByTimeAsync(100);
      const result = await Promise.race([pending, Promise.resolve(undefined)]);
      expect(result?.gatewayProbe?.connectSocketCode).toBe("ECONNREFUSED");
      expect(result?.gatewayProbe?.startupCommand).toBeUndefined();
    } finally {
      config.resolve({ summary: { valid: false } });
      vi.useRealTimers();
      await pending;
    }
  });

  it("retains the installed binary recovery across the overview scan", async () => {
    mocks.waitForGatewayDiagnosticReadiness.mockResolvedValueOnce({
      waitOutcome: "stopped-free",
      runtime: { status: "stopped" },
      portUsage: { status: "free" },
      startupRecovery: "Run the newer openclaw binary",
    });
    const result = await resolveGatewayProbeSnapshot({
      gateway: { mode: "local", bind: "loopback" },
    });
    expect(result.gatewayProbe?.startupCommand).toBeUndefined();
    expect(result.gatewayProbe?.startupRecovery).toContain("Run the newer openclaw binary");
    expect(mocks.probeGateway).not.toHaveBeenCalled();
  });

  it("reports a channel validation failure instead of foreground startup", async () => {
    readLaunchConfig.mockResolvedValueOnce({
      summary: {
        valid: false,
        issues: [{ path: "channels.telegram.allowFrom", message: "must be array" }],
      },
    });
    mocks.probeGateway.mockResolvedValueOnce({
      ...unreachableProbe(),
      connectSocketCode: "ECONNREFUSED",
    });
    const result = await resolveGatewayProbeSnapshot({
      gateway: { mode: "local", bind: "loopback" },
    });
    expect(result.gatewayProbe?.startupCommand).toBeUndefined();
    expect(result.gatewayProbe?.startupRecovery).toContain("channels.telegram.allowFrom");
    expect(result.gatewayProbe?.startupRecovery).toContain("openclaw config validate");
  });

  it("preserves a connected scope denial without another probe", async () => {
    const warning =
      "Gateway connected, but this CLI lacks operator.read. Reconnect with credentials granted operator.read, then run openclaw gateway status --deep.";
    mocks.waitForGatewayDiagnosticReadiness.mockResolvedValue({
      healthy: false,
      waitOutcome: "connected-no-operator-scope",
      operatorScopeWarning: warning,
    });
    const result = await resolveGatewayProbeSnapshot();
    expect(result).toMatchObject({
      gatewayReachable: true,
      localGatewayHealthy: false,
      gatewayProbe: {
        ok: false,
        gatewayReached: true,
        error: `${warning}; warn`,
        auth: { capability: "connected_no_operator_scope" },
      },
    });
    expect(result.gatewayProbe?.startupPhase).toBeUndefined();
    expect(mocks.probeGateway).not.toHaveBeenCalled();
    expect(mocks.callGateway).not.toHaveBeenCalled();
  });

  it.each([
    { observation: "plugin-errors", healthy: true },
    { observation: "probe-failed", healthy: false },
  ])("reports local health with $observation", async ({ observation, healthy }) => {
    mocks.waitForGatewayDiagnosticReadiness.mockResolvedValue({
      healthy: true,
      waitOutcome: "healthy",
      ...(observation === "plugin-errors"
        ? { activatedPluginErrors: ["fixture plugin failed"] }
        : {}),
    });
    mocks.probeGateway.mockResolvedValue({
      ...unreachableProbe(),
      ok: observation !== "probe-failed",
    });
    const result = await resolveGatewayProbeSnapshot();
    expect(result.localGatewayHealthy).toBe(healthy);
  });

  it.each([true, false])(
    "uses bounded local fallback with explicit credentials=%s",
    async (explicit) => {
      if (!explicit) {
        mocks.resolveGatewayProbeAuthResolution.mockResolvedValue({ auth: {}, warning: undefined });
      }
      mocks.probeGateway.mockResolvedValue({
        ...unreachableProbe(),
        ...(!explicit
          ? {
              auth: {
                role: "operator",
                scopes: ["operator.read"],
                capability: "read_only" as const,
              },
            }
          : {}),
      });
      mocks.callGateway.mockResolvedValue({ sessions: 1 });

      const result = await resolveGatewayProbeSnapshot({}, createStatusGatewayProbeBudget(8000));

      const gatewayCall = readGatewayCall();
      expect(gatewayCall).toMatchObject({
        token: explicit ? "tok" : undefined,
        password: explicit ? "pw" : undefined,
        timeoutMs: 2000,
      });
      expect(gatewayCall).not.toHaveProperty("deviceIdentity");
      expect(result).toMatchObject({
        gatewayReachable: true,
        gatewayProbe: { ok: true, error: "timeout", auth: { capability: "read_only" } },
        gatewayProbeAuthWarning: explicit ? "warn" : undefined,
      });
      expect(result.gatewayProbe?.status).toEqual({ sessions: 1 });
    },
  );

  it.each([
    ["local", "ws://localhost.:18789"],
    ["remote", "wss://gateway.example/ws"],
  ] as const)("does not use the status RPC fallback for a %s probe of %s", async (mode, url) => {
    gatewayTarget(url);
    mocks.resolveGatewayProbeTarget.mockReturnValue({
      mode,
      gatewayMode: mode,
      remoteUrlMissing: false,
    });
    mocks.probeGateway.mockResolvedValue(unreachableProbe(url));
    const result = await resolveGatewayProbeSnapshot();
    expect(mocks.callGateway).not.toHaveBeenCalled();
    expect(result.gatewayReachable).toBe(false);
  });

  it("gives the fallback status RPC only the remaining explicit CLI timeout", async () => {
    mocks.probeGateway.mockImplementation(async () => {
      vi.spyOn(performance, "now").mockReturnValue(150);
      return unreachableProbe();
    });
    const result = await resolveGatewayProbeSnapshot(
      { gateway: { auth: { mode: "token", token: "tok" } } },
      createStatusGatewayProbeBudget(250),
    );
    expect(readProbeCall().timeoutMs).toBe(250);
    expect(readGatewayCall()).toMatchObject({ method: "status", timeoutMs: 100 });
    expect(result.gatewayProbe).toMatchObject({ ok: false, error: "timeout; warn" });
  });

  it("stops an interrupted command instead of reporting its aborted probe", async () => {
    mocks.probeGateway.mockResolvedValue(unreachableProbe());
    const work = new AsyncWorkScope();
    work.beginClose();
    await expect(work.run(() => resolveGatewayProbeSnapshot())).rejects.toBe(work.signal.reason);
    expect(readProbeCall().signal?.aborted).toBe(true);
  });
});

describe("buildTailscaleHttpsUrl", () => {
  it("uses the device hostname and configured Control UI base path", () => {
    expect(
      buildTailscaleHttpsUrl({
        tailscaleMode: "serve",
        tailscaleDns: "node.tailnet.ts.net",
        controlUiBasePath: "/control",
      }),
    ).toBe("https://node.tailnet.ts.net/control");
  });
});

function memoryManager(
  status: Omit<import("../memory-host-sdk/engine-storage.js").MemoryProviderStatus, "backend">,
) {
  return {
    probeVectorStoreAvailability: vi.fn(async () => true),
    probeVectorAvailability: vi.fn(async () => true),
    status: vi.fn(() => ({ backend: "builtin" as const, files: 0, chunks: 0, ...status })),
    close: vi.fn(async () => {}),
  };
}

describe("resolveSharedMemoryStatusSnapshot", () => {
  const getMemorySearchManager = mocks.getMemorySearchManager;
  beforeEach(() => getMemorySearchManager.mockReset().mockResolvedValue({ manager: null }));
  function memorySnapshot(
    overrides: Partial<Parameters<typeof resolveSharedMemoryStatusSnapshot>[0]>,
  ) {
    return resolveSharedMemoryStatusSnapshot({
      cfg: {},
      agentStatus: { defaultId: "main" },
      memoryPlugin: { enabled: true, slot: "memory-core" },
      resolveMemoryConfig: vi.fn(() => null),
      ...overrides,
    });
  }
  it("reports native provider health instead of returning a silent null", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const health = vi.fn().mockResolvedValue({ status: "ready", message: "connected" });
    const getMemoryProvider = vi.fn().mockResolvedValue({
      providerId: "records",
      provider: { health, close },
    });
    const result = await memorySnapshot({
      cfg: { plugins: { slots: { memory: "records" } } },
      memoryPlugin: { enabled: true, slot: "records" },
      isMemoryProviderNative: () => true,
      getMemoryProvider,
    });
    expect(getMemoryProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "main",
        purpose: "status",
        context: expect.objectContaining({ authority: { kind: "host", operation: "status" } }),
      }),
    );
    expect(result).toEqual({
      agentId: "main",
      provider: "records",
      health: { status: "ready", message: "connected" },
    });
    expect(getMemorySearchManager).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });
  it.each(["unconfigured", "unowned fleet", "cold store"])("skips memory for %s", async (kind) => {
    const isMemoryProviderNative = vi.fn(() => false);
    const resolveMemoryConfig = vi.fn();
    await expect(
      memorySnapshot({
        cfg:
          kind === "unowned fleet"
            ? { agents: { ownership: "explicit", entries: { alpha: {}, beta: {} } } }
            : {},
        agentStatus: { defaultId: kind === "unowned fleet" ? null : "main" },
        isMemoryProviderNative,
        ...(kind !== "unconfigured" ? { resolveMemoryConfig } : {}),
        requireDefaultDatabasePath: () =>
          kind === "cold store" ? `/tmp/openclaw-missing-memory-${process.pid}.sqlite` : null,
      }),
    ).resolves.toBeNull();
    expect(isMemoryProviderNative).not.toHaveBeenCalled();
    expect(resolveMemoryConfig).not.toHaveBeenCalled();
    expect(getMemorySearchManager).not.toHaveBeenCalled();
  });
  it.each(["explicit config", "shipped tables"])("inspects memory with %s", async (source) => {
    const databasePath = path.join(makeTempDir(tempDirs, "status-memory-"), "memory.sqlite");
    if (source === "shipped tables") {
      using db = new DatabaseSync(databasePath);
      db.exec("CREATE TABLE files (path TEXT PRIMARY KEY); INSERT INTO files VALUES ('MEMORY.md')");
    }
    getMemorySearchManager.mockResolvedValue({
      manager: memoryManager({ provider: "local", files: 1, dirty: true }),
    });
    const result = await memorySnapshot({
      cfg:
        source === "explicit config"
          ? { agents: { entries: { main: { memory: { search: { provider: "local" } } } } } }
          : {},
      resolveMemoryConfig: () => ({ store: { databasePath } }),
      requireDefaultDatabasePath: () => databasePath,
    });
    expect(getMemorySearchManager).toHaveBeenCalledWith(
      expect.objectContaining({ purpose: "status", inspectSources: true }),
    );
    expect(result).toMatchObject({ provider: "local", files: 1, dirty: true });
  });
  it.each(["healthy", "store", "semantic"])("reports custom legacy %s probes", async (probe) => {
    const vector = {
      enabled: true,
      storeAvailable: true,
      semanticAvailable: true,
      available: true,
    };
    const manager = memoryManager({ provider: "memory-lancedb-pro", vector });
    const failedProbe =
      probe === "store" ? "probeVectorStoreAvailability" : "probeVectorAvailability";
    if (probe !== "healthy") {
      manager[failedProbe].mockRejectedValue(new Error("offline"));
    }
    if (probe === "semantic") {
      Reflect.deleteProperty(manager, "probeVectorStoreAvailability");
    }
    const resolveMemoryConfig = vi.fn(() => null);
    const requireDefaultDatabasePath = vi.fn(() => "/unused-memory.sqlite");
    getMemorySearchManager.mockResolvedValue({ manager });
    const result = await memorySnapshot({
      cfg: { plugins: { slots: { memory: "memory-lancedb-pro" } } },
      memoryPlugin: { enabled: true, slot: "memory-lancedb-pro" },
      resolveMemoryConfig,
      requireDefaultDatabasePath,
    });
    expect(resolveMemoryConfig).not.toHaveBeenCalled();
    expect(requireDefaultDatabasePath).not.toHaveBeenCalled();
    expect(manager.close).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      vector:
        probe === "healthy"
          ? vector
          : {
              ...vector,
              storeAvailable: probe !== "store",
              semanticAvailable: false,
              available: false,
              loadError: "offline",
            },
    });
  });
});
