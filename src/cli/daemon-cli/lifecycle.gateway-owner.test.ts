import "../../test-utils/prepare-compiled-subprocesses.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  GatewayProtocolRequestError,
  retainGatewayResponsePayload,
} from "../../../packages/gateway-client/src/protocol-request.js";
import { mockSystemAccountHome } from "../../daemon/service.test-helpers.js";
import { GATEWAY_RESTART_REPLACEMENT_TIMEOUT_MS } from "../../infra/gateway-shutdown-budget.js";
import { StateDatabaseOfflineMaintenanceError } from "../../infra/gateway-state-owner-errors.js";
import { restoreMocksAndEnvs } from "../../test-utils/mock-cleanup.js";
import {
  lifecycleTestRuntime,
  lifecycleRuntimeLogs,
  resetLifecycleRuntimeLogs,
  resetLifecycleServiceMocks,
  service,
  stubEmptyGatewayEnv,
} from "./test-helpers/lifecycle-core-harness.js";

const owner = vi.hoisted(() => ({
  owner: "foreground-generation",
  pid: 9472,
  host: "fixture-host",
  startedAt: 100,
  port: 18789,
  mode: "foreground" as const,
  supervisor: null,
  state: "live" as const,
  expired: false,
}));
const mocks = vi.hoisted(() => ({
  readOwner: vi.fn<(params?: { env?: NodeJS.ProcessEnv }) => typeof owner | undefined>(() => owner),
  readLock: vi.fn<typeof import("../../infra/gateway-lock.js").readActiveGatewayLockIdentity>(),
  probeGateway: vi.fn(async () => ({
    ok: true,
    configSnapshot: { commands: { restart: true } },
  })),
  writeIntent: vi.fn(() => true),
  clearIntent: vi.fn(),
  signalPid: vi.fn(),
  findListenerPids: vi.fn<() => number[]>(),
  holdsPort: vi.fn<(pid: number, port: number) => Promise<boolean>>(),
  callGatewayCli: vi.fn(async () => ({ pid: owner.pid })),
  callGateway: vi.fn(),
  waitForGatewayHealthyListener: vi.fn(
    async (
      _options: Parameters<
        typeof import("./restart-health-external.js").waitForGatewayHealthyListener
      >[0],
    ) => ({ healthy: true }),
  ),
}));
const lock = {
  ownerId: owner.owner,
  pid: owner.pid,
  port: owner.port,
  createdAt: "2026-09-13T02:27:25Z",
  startTime: owner.startedAt,
};
const command = {
  programArguments: [
    "node",
    "C:\\OpenClaw\\dist\\index.js",
    "gateway",
    "--port",
    "18789",
    "--task-supervisor",
  ],
  environment: {},
};

const readAncestry = vi.hoisted(() =>
  vi.fn<typeof import("@openclaw/proc-safe/identity").readProcessAncestry>(),
);
vi.mock("@openclaw/proc-safe/identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openclaw/proc-safe/identity")>()),
  readProcessAncestry: readAncestry,
}));
vi.mock("../../runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime.js")>()),
  defaultRuntime: lifecycleTestRuntime,
}));
vi.mock("../../daemon/service.js", async (original) => ({
  ...(await original<typeof import("../../daemon/service.js")>()),
  resolveGatewayService: () => service,
}));
vi.mock("../../config/config.js", async (original) => ({
  ...(await original<typeof import("../../config/config.js")>()),
  readBestEffortConfig: async () => ({ gateway: { port: 18789 } }),
}));
vi.mock("../../config/io.js", () => ({
  createConfigIO: () => ({
    readBestEffortConfig: async () => ({ gateway: { port: 18789 } }),
  }),
}));
vi.mock("./lifecycle-action-preflight.js", () => ({
  getServiceActionPreflightFailure: async () => null,
}));
vi.mock("../../infra/gateway-owner-lease.js", () => ({
  readGatewayOwnerLease: mocks.readOwner,
}));
vi.mock("../../infra/gateway-lock.js", () => ({
  readActiveGatewayLockPort: async () => owner.port,
  readActiveGatewayLockIdentity: mocks.readLock,
  isSameGatewayLockIdentity: (a: { ownerId?: string }, b: { ownerId?: string }) =>
    a.ownerId === b.ownerId,
}));
// mock-isolation: The fixture owns process identities and signals without native process discovery.
vi.mock("../../infra/gateway-processes.js", () => ({
  findVerifiedGatewayListenerPidsOnPortSync: mocks.findListenerPids,
  findVerifiedGatewayListenerPidsOnPort: async () => [owner.pid],
  signalVerifiedGatewayPidSync: mocks.signalPid,
  formatGatewayPidList: (pids: number[]) => pids.join(", "),
}));
// mock-isolation: The fixture owns process identities; restart-health-external.test.ts covers /proc.
vi.mock("./restart-port-ownership.js", async (original) => ({
  ...(await original<typeof import("./restart-port-ownership.js")>()),
  processHoldsLoopbackPort: mocks.holdsPort,
}));
vi.mock("../../gateway/probe.js", () => ({
  probeGateway: mocks.probeGateway,
}));
vi.mock("../../gateway/call.js", () => ({
  callGateway: mocks.callGateway,
  callGatewayCli: mocks.callGatewayCli,
}));
vi.mock("../../infra/ports-inspect.js", () => ({
  inspectPortUsage: async () => ({
    status: "busy",
    port: owner.port,
    listeners: [{ pid: owner.pid }],
    hints: [],
    errors: [],
  }),
}));
vi.mock("./restart-health.js", async (original) => ({
  ...(await original<typeof import("./restart-health.js")>()),
  waitForGatewayHealthyListener: mocks.waitForGatewayHealthyListener,
}));
vi.mock("./lifecycle-audit.js", () => ({
  appendGatewayLifecycleAudit: vi.fn(),
  createGatewayLifecycleMutationAudit: () => undefined,
  createServiceLifecycleMutationAudit: () => undefined,
  appendServiceLifecycleRepairAudit: vi.fn(),
}));
vi.mock("../../infra/restart-intent.js", async (original) => ({
  ...(await original<typeof import("../../infra/restart-intent.js")>()),
  prepareGatewayRestartIntentLegacyProcess: async () => undefined,
  writeGatewayRestartIntentSync: mocks.writeIntent,
  writeGatewayServiceRestartIntentSync: () => true,
  clearGatewayRestartIntentSync: mocks.clearIntent,
}));

beforeEach(() => {
  vi.clearAllMocks();
  resetLifecycleRuntimeLogs();
  resetLifecycleServiceMocks();
  stubEmptyGatewayEnv();
  mockSystemAccountHome();
  vi.stubEnv("OPENCLAW_SUPERVISOR_MODE", "");
  vi.stubEnv("OPENCLAW_CONTAINER_HINT", "");
  vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", "");
  mocks.readOwner.mockImplementation((params) =>
    params?.env?.OPENCLAW_STATE_DIR === "foreign-service-state" ? undefined : owner,
  );
  mocks.readLock.mockReset().mockResolvedValue(lock);
  mocks.probeGateway.mockReset().mockResolvedValue({
    ok: true,
    configSnapshot: { commands: { restart: true } },
  });
  mocks.writeIntent.mockReset().mockReturnValue(true);
  mocks.findListenerPids.mockReset().mockReturnValue([owner.pid]);
  mocks.holdsPort.mockReset().mockResolvedValue(true);
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  service.readCommand.mockResolvedValue(command);
  service.readRuntime.mockResolvedValue({ status: "stopped" });
  service.restart.mockRejectedValue(new Error("gateway port 18789 is still busy before restart"));
});

afterEach(restoreMocksAndEnvs);

async function expectChangedOwnerRefusal() {
  const { signalGatewayRestart } = await import("./lifecycle-unmanaged.js");
  await expect(
    signalGatewayRestart(owner.port, {
      enforceRestartConfig: true,
      processLabel: "unmanaged",
      auditSource: "cli",
    }),
  ).rejects.toThrow("gateway lock owner changed");
  expect(mocks.signalPid).not.toHaveBeenCalled();
  expect(mocks.callGatewayCli).not.toHaveBeenCalled();
}

it("does not restart a replacement owner discovered during the config probe", async () => {
  mocks.probeGateway.mockImplementationOnce(async () => {
    mocks.readLock.mockResolvedValue({ ...lock, ownerId: "replacement-owner" });
    return { ok: true, configSnapshot: { commands: { restart: true } } };
  });

  await expectChangedOwnerRefusal();
  expect(mocks.writeIntent).not.toHaveBeenCalled();
});

it("does not send a legacy restart signal when an owner ID appears at intent write", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  mocks.readLock.mockResolvedValue({ ...lock, ownerId: undefined });
  mocks.writeIntent.mockImplementationOnce(() => {
    mocks.readLock.mockResolvedValue({ ...lock, ownerId: "replacement-owner" });
    return true;
  });

  await expectChangedOwnerRefusal();
  expect(mocks.writeIntent).toHaveBeenCalledOnce();
  expect(mocks.clearIntent).toHaveBeenCalledOnce();
});

function authRejection(message: string, code: string) {
  const rejection = new GatewayProtocolRequestError({ message, details: { code } });
  retainGatewayResponsePayload(rejection, undefined);
  return rejection;
}

it("lets the verified restart request use its own credentials after a password mismatch on a token-only probe", async () => {
  vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", "fixture");
  vi.stubEnv("OPENCLAW_GATEWAY_PASSWORD", undefined);
  const { waitForGatewayHealthyListener } = await import("./restart-health-external.js");
  mocks.waitForGatewayHealthyListener.mockImplementationOnce(waitForGatewayHealthyListener);
  mocks.callGateway.mockRejectedValueOnce(
    authRejection("unauthorized: gateway password mismatch", "AUTH_PASSWORD_MISMATCH"),
  );
  const { runDaemonRestart } = await import("./lifecycle.js");
  await expect(runDaemonRestart({ json: true })).resolves.toBe(true);
  expect(mocks.callGateway).toHaveBeenCalledWith(
    expect.objectContaining({ method: "health", token: "fixture", password: undefined }),
  );
  expect(mocks.callGatewayCli).toHaveBeenCalledWith(
    expect.objectContaining({ method: "gateway.restart.request" }),
  );
  expect(mocks.signalPid).not.toHaveBeenCalled();
  expect(service.restart).not.toHaveBeenCalled();
});

it.each([
  ["AUTH_TOKEN_MISMATCH", "gateway token mismatch"],
  ["AUTH_PASSWORD_MISMATCH", "gateway password mismatch"],
  [null, "still starting or unhealthy"],
] as const)(
  "leaves the foreground owner running and explains recovery for %s",
  async (code, reason) => {
    if (code) {
      mocks.callGatewayCli.mockRejectedValueOnce(authRejection("sensitive rejection detail", code));
    } else {
      mocks.waitForGatewayHealthyListener.mockResolvedValueOnce({ healthy: false });
    }
    const { runDaemonRestart } = await import("./lifecycle.js");
    await expect(runDaemonRestart({ json: true })).rejects.toThrow("__exit__:1");
    const result = JSON.parse(lifecycleRuntimeLogs.at(-1) ?? "null");
    expect(result.ok).toBe(false);
    expect(result.error).toContain(reason);
    expect(result.error).toContain("original terminal");
    expect(result.error).toContain("Ctrl+C");
    expect(result.error).toContain("openclaw gateway");
    expect(result.error).not.toContain("sensitive rejection detail");
    if (code) {
      expect(result.error).toContain("Check the CLI credentials");
      expect(result.error.indexOf("Check the CLI credentials")).toBeLessThan(
        result.error.indexOf("Ctrl+C"),
      );
    } else {
      expect(result.error).not.toContain("credentials");
    }
    expect(mocks.callGatewayCli).toHaveBeenCalledTimes(code ? 1 : 0);
    expect(mocks.writeIntent).not.toHaveBeenCalled();
    expect(mocks.signalPid).not.toHaveBeenCalled();
    expect(service.restart).not.toHaveBeenCalled();
  },
);

it("does not restart a foreground owner when the probe completes after the readiness budget", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  mocks.waitForGatewayHealthyListener.mockImplementationOnce(async () => {
    clock.mockReturnValue(GATEWAY_RESTART_REPLACEMENT_TIMEOUT_MS + 1);
    return { healthy: true };
  });
  const { runDaemonRestart } = await import("./lifecycle.js");
  await expect(runDaemonRestart({ json: true })).rejects.toThrow("__exit__:1");
  expect(JSON.parse(lifecycleRuntimeLogs.at(-1) ?? "null")).toMatchObject({
    ok: false,
    error: expect.stringContaining("still starting or unhealthy"),
  });
  expect(mocks.callGatewayCli).not.toHaveBeenCalled();
  expect(service.restart).not.toHaveBeenCalled();
});

it("restarts the selected foreground owner before reporting healthy recovery", async () => {
  service.readCommand.mockResolvedValue({
    ...command,
    environment: { OPENCLAW_STATE_DIR: "foreign-service-state" },
  });
  const { runDaemonRestart } = await import("./lifecycle.js");
  await expect(runDaemonRestart({ json: true })).resolves.toBe(true);
  expect(lifecycleRuntimeLogs).toHaveLength(1);
  expect(JSON.parse(lifecycleRuntimeLogs[0]!)).toMatchObject({
    ok: true,
    result: "restarted",
  });
  expect(mocks.callGatewayCli).toHaveBeenCalledWith(
    expect.objectContaining({
      method: "gateway.restart.request",
      params: expect.objectContaining({
        target: { pid: owner.pid, ownerId: owner.owner, port: owner.port },
      }),
    }),
  );
  expect(service.restart).not.toHaveBeenCalled();
  expect(service.install).not.toHaveBeenCalled();
  expect(mocks.callGatewayCli).toHaveBeenCalledOnce();
  expect(mocks.waitForGatewayHealthyListener).toHaveBeenCalledTimes(2);
  expect(mocks.waitForGatewayHealthyListener).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({
      port: owner.port,
      previousLockIdentity: lock,
    }),
  );
  const [before, after] = mocks.waitForGatewayHealthyListener.mock.invocationCallOrder;
  const request = mocks.callGatewayCli.mock.invocationCallOrder[0]!;
  expect(before).toBeLessThan(request);
  expect(request).toBeLessThan(after!);
  expect(after).toBeLessThan(lifecycleTestRuntime.writeJson.mock.invocationCallOrder[0]!);
});

it("restarts the recorded foreground owner when no listener can be identified", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  mocks.findListenerPids.mockReturnValue([]);
  const { runDaemonRestart } = await import("./lifecycle.js");
  await expect(runDaemonRestart({ json: true })).resolves.toBe(true);
  expect(mocks.callGatewayCli).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      method: "gateway.restart.request",
      params: expect.objectContaining({
        target: { pid: owner.pid, ownerId: owner.owner, port: owner.port },
      }),
    }),
  );
  expect(mocks.holdsPort).toHaveBeenCalledWith(owner.pid, owner.port);
  expect(mocks.waitForGatewayHealthyListener).toHaveBeenLastCalledWith(
    expect.objectContaining({ requireVerifiedListener: true }),
  );
  expect(mocks.signalPid).not.toHaveBeenCalled();
});

it.each([
  [
    "another process holds the port",
    () => {
      mocks.findListenerPids.mockReturnValue([]);
      mocks.holdsPort.mockResolvedValue(false);
    },
  ],
  ["another Gateway listens", () => mocks.findListenerPids.mockReturnValue([owner.pid + 1])],
  [
    "the owner runs this command",
    () => {
      mocks.findListenerPids.mockReturnValue([]);
      mocks.readOwner.mockReturnValue({ ...owner, pid: process.ppid });
      mocks.readLock.mockResolvedValue({ ...lock, pid: process.ppid });
    },
  ],
  [
    "the owner is replaced",
    () => {
      mocks.findListenerPids.mockReturnValue([]);
      mocks.probeGateway.mockImplementationOnce(async () => {
        mocks.readOwner.mockReturnValue({ ...owner, owner: "replacement-owner" });
        return { ok: true, configSnapshot: { commands: { restart: true } } };
      });
    },
  ],
])("refuses to restart the recorded foreground owner when %s", async (_case, arrange) => {
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  arrange();
  const { runDaemonRestart } = await import("./lifecycle.js");
  await expect(runDaemonRestart({ json: true })).rejects.toThrow("__exit__:1");
  expect(mocks.callGatewayCli).not.toHaveBeenCalled();
  expect(mocks.signalPid).not.toHaveBeenCalled();
});

it.each([
  ["scheduled", "1"],
  ["failed", "1"],
  ["scheduled", ""],
  ["scheduled", "", "child"],
] as const)(
  "hands the restart to the native service after its startup maintenance (%s, update=%s, holder=%s)",
  async (outcome, updateMarker, holder: "child" | "service" = "service") => {
    vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", updateMarker);
    readAncestry.mockReturnValue({ chain: [], complete: false, stoppedBy: "through-pid" });
    service.readRuntime.mockResolvedValue({ status: "running", pid: owner.pid });
    if (outcome === "scheduled") {
      service.restart.mockResolvedValue({ outcome });
    } else {
      service.restart.mockRejectedValue(new Error("native restart failed"));
    }
    mocks.readOwner.mockReturnValue(undefined).mockImplementationOnce(() => {
      throw new StateDatabaseOfflineMaintenanceError(
        "gateway.sqlite",
        "startup maintenance",
        holder === "child" ? owner.pid + 1 : owner.pid,
        true,
      );
    });

    const { runDaemonRestart } = await import("./lifecycle.js");
    const restart = runDaemonRestart({ json: true });
    if (outcome === "scheduled") {
      await expect(restart).resolves.toBe(true);
    } else {
      await expect(restart).rejects.toThrow("__exit__:1");
      expect(JSON.parse(lifecycleRuntimeLogs.at(-1) ?? "null")).toMatchObject({
        ok: false,
        error: expect.stringContaining("native restart failed"),
      });
    }
    expect(mocks.readOwner).toHaveBeenCalledTimes(2);
    expect(service.restart).toHaveBeenCalledOnce();
  },
);

it.each([null, { chain: [], complete: true, stoppedBy: "root" as const }])(
  "refuses the restart while an unrelated process holds startup maintenance (%j)",
  async (ancestry) => {
    readAncestry.mockReturnValue(ancestry);
    service.readRuntime.mockResolvedValue({ status: "running", pid: owner.pid });
    mocks.readOwner.mockImplementation(() => {
      throw new StateDatabaseOfflineMaintenanceError(
        "gateway.sqlite",
        "offline maintenance",
        owner.pid + 1,
        true,
      );
    });

    const { runDaemonRestart } = await import("./lifecycle.js");
    await expect(runDaemonRestart({ json: true })).rejects.toThrow("__exit__:1");
    expect(service.restart).not.toHaveBeenCalled();
  },
);
