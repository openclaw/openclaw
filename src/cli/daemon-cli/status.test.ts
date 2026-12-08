// Daemon status tests cover service status gathering and CLI responses.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchNpmPackageTargetStatus } from "../../infra/update-check-package-target.js";
import { AsyncWorkScope } from "../../shared/async-work-scope.js";
import { createCliRuntimeCapture } from "../test-runtime-capture.js";
import type { DaemonStatus } from "./status.gather.js";

function createStatus(
  rpc: DaemonStatus["rpc"] = {
    ok: true,
    url: "ws://127.0.0.1:18789",
  },
): DaemonStatus {
  return {
    service: {
      label: "LaunchAgent",
      loaded: true,
      loadState: { status: "loaded" },
      loadedText: "loaded",
      notLoadedText: "not loaded",
    },
    rpc,
    extraServices: [],
  };
}

const gatherDaemonStatus = vi.fn(async (_opts?: unknown) => createStatus());
const waitForGatewayDiagnosticReadiness = vi.fn(
  async (_opts?: { localPortOverride?: number }): Promise<{ healthy: boolean } | undefined> =>
    undefined,
);
const printDaemonStatus = vi.fn();
const readDaemonServiceStatus = vi.fn();
const projectDaemonRuntimeStatus = vi.fn();
const statusOptions = { rpc: {}, probe: true, requireRpc: false, json: false };

vi.mock("../../infra/update-check-package-target.js", () => ({
  fetchNpmPackageTargetStatus: vi.fn(),
}));

const { defaultRuntime, resetRuntimeCapture } = createCliRuntimeCapture();

vi.mock("../../runtime.js", () => ({
  defaultRuntime,
}));

vi.mock("../../../packages/terminal-core/src/theme.js", () => ({
  colorize: (_rich: boolean, _color: unknown, text: string) => text,
  isRich: () => false,
  theme: { error: "error" },
}));

vi.mock("./status.gather.js", () => ({
  gatherDaemonStatus: (opts: unknown) => gatherDaemonStatus(opts),
}));

// mock-isolation: readiness must not inspect the host Gateway or shared state.
vi.mock("./diagnostic-readiness.js", () => ({
  waitForGatewayDiagnosticReadiness: (opts: { localPortOverride?: number }) =>
    waitForGatewayDiagnosticReadiness(opts),
}));

vi.mock("./status.print.js", () => ({
  printDaemonStatus: (...args: unknown[]) => printDaemonStatus(...args),
}));

// mock-isolation: service inspection must not inspect this host's managed services or environment.
vi.mock("./status.service.js", () => ({
  readDaemonServiceStatus: (opts: unknown) => readDaemonServiceStatus(opts),
}));

// mock-isolation: deterministic runtime facts avoid host runtime and configuration probes.
vi.mock("./status.projection.js", () => ({
  projectDaemonRuntimeStatus: (opts: unknown) => projectDaemonRuntimeStatus(opts),
}));

const { runDaemonStatus } = await import("./status.js");

describe("runDaemonStatus", () => {
  beforeEach(() => {
    gatherDaemonStatus.mockReset().mockResolvedValue(createStatus());
    waitForGatewayDiagnosticReadiness.mockReset().mockResolvedValue(undefined);
    readDaemonServiceStatus.mockReset();
    projectDaemonRuntimeStatus.mockReset();
    vi.mocked(fetchNpmPackageTargetStatus).mockReset();
    printDaemonStatus.mockClear();
    defaultRuntime.error.mockClear();
    defaultRuntime.exit.mockClear();
    defaultRuntime.writeJson.mockClear();
    resetRuntimeCapture();
  });

  it("returns local runtime intent while shared-state diagnostics are unavailable", async () => {
    gatherDaemonStatus.mockRejectedValue(new Error("Shared state is unavailable"));
    const localService = {
      service: {},
      state: { command: null, loadState: { status: "not-loaded" } },
    };
    readDaemonServiceStatus.mockResolvedValue(localService);
    const projection = {
      cli: { version: "fixture" },
      runtimeIntent: { runtimeIntent: { status: "known", stored: false, revision: "empty" } },
    };
    projectDaemonRuntimeStatus.mockResolvedValue(projection);

    await runDaemonStatus({ ...statusOptions, json: true, runtimeIntentOnly: true });

    expect(defaultRuntime.writeJson).toHaveBeenCalledWith({
      cli: projection.cli,
      service: projection.runtimeIntent,
    });
    expect(projectDaemonRuntimeStatus).toHaveBeenCalledWith({ deep: true, ...localService });
    expect(gatherDaemonStatus).not.toHaveBeenCalled();
    expect(printDaemonStatus).not.toHaveBeenCalled();
    expect(defaultRuntime.exit).not.toHaveBeenCalled();
  });

  it.each([false, true])("confirms repair targets only for deep status (deep=%s)", async (deep) => {
    const gathered = await gatherDaemonStatus();
    gathered.pluginVersionDrift = {
      gatewayVersion: "2026.7.1-2",
      drifts: [
        {
          pluginId: "brave",
          installedVersion: "2026.7.0",
          gatewayVersion: "2026.7.1-2",
          source: "npm",
          spec: "@openclaw/brave-plugin@2026.7.0",
        },
      ],
    };
    gatherDaemonStatus.mockResolvedValueOnce(gathered);
    vi.mocked(fetchNpmPackageTargetStatus).mockResolvedValue({
      version: null,
      nodeEngine: null,
      error: "HTTP 404",
    });

    await runDaemonStatus({ ...statusOptions, deep });

    expect(fetchNpmPackageTargetStatus).toHaveBeenCalledTimes(deep ? 1 : 0);
    const printed = printDaemonStatus.mock.calls[0]?.[0] as DaemonStatus;
    expect(printed.pluginVersionDrift?.drifts[0]?.targetResolution?.status).toBe(
      deep ? "unresolved" : undefined,
    );
    expect(defaultRuntime.exit).not.toHaveBeenCalled();
  });

  it.each([
    [
      { probe: false },
      "--require-rpc needs checking enabled. Remove --no-probe or drop --require-rpc.",
    ],
    [{ runtimeIntentOnly: true }, "--runtime-intent-only cannot be combined with --require-rpc."],
  ])("renders invalid option combinations as JSON (%j)", async (extra, message) => {
    await expect(
      runDaemonStatus({ ...statusOptions, ...extra, requireRpc: true, json: true }),
    ).rejects.toThrow("__exit__:1");

    expect(readDaemonServiceStatus).not.toHaveBeenCalled();
    expect(gatherDaemonStatus).not.toHaveBeenCalled();
    expect(defaultRuntime.writeJson).toHaveBeenCalledWith({
      ok: false,
      error: { type: "cli_error", message: `Gateway status failed: ${message}` },
    });
    expect(defaultRuntime.error).not.toHaveBeenCalled();
    expect(defaultRuntime.exit).toHaveBeenCalledTimes(1);
  });

  it("forwards the command signal and stays silent after an interrupt", async () => {
    const scope = new AsyncWorkScope();
    gatherDaemonStatus.mockImplementationOnce(async (opts) => {
      expect(opts).toMatchObject({ signal: scope.signal });
      scope.beginClose(new DOMException("Status interrupted.", "AbortError"));
      return createStatus();
    });

    await scope.run(() => runDaemonStatus({ ...statusOptions, json: true }));

    expect(printDaemonStatus).not.toHaveBeenCalled();
    expect(defaultRuntime.error).not.toHaveBeenCalled();
    expect(defaultRuntime.exit).not.toHaveBeenCalled();
  });

  it("renders service-inspection failures as JSON in JSON mode", async () => {
    const secret = "sk-abcdefghijklmnopqrstuv";
    const error = new Error(`service manager unavailable: Authorization: Bearer ${secret}`);
    error.name = "ServiceManagerError";
    gatherDaemonStatus.mockRejectedValueOnce(error);

    await expect(runDaemonStatus({ ...statusOptions, json: true })).rejects.toThrow("__exit__:1");

    expect(printDaemonStatus).not.toHaveBeenCalled();
    expect(defaultRuntime.writeJson).toHaveBeenCalledWith({
      ok: false,
      error: {
        type: "cli_error",
        message: expect.stringContaining("Gateway status failed: service manager unavailable"),
      },
    });
    expect(JSON.stringify(defaultRuntime.writeJson.mock.calls)).not.toContain(error.name);
    expect(JSON.stringify(defaultRuntime.writeJson.mock.calls)).not.toContain(secret);
    expect(defaultRuntime.error).not.toHaveBeenCalled();
    expect(defaultRuntime.exit).toHaveBeenCalledTimes(1);
  });

  it("waits for startup before requiring RPC and preserves the remaining probe budget", async () => {
    let ready = false;
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    waitForGatewayDiagnosticReadiness.mockImplementationOnce(async (opts) => {
      await Promise.resolve();
      clock.mockReturnValue(600);
      ready = opts?.localPortOverride === 19091;
      return { healthy: ready };
    });
    gatherDaemonStatus.mockImplementation(async () => {
      const status = createStatus({ ok: ready, url: "ws://127.0.0.1:19091" });
      status.gateway = {
        bindMode: "loopback",
        bindHost: "127.0.0.1",
        port: 19091,
        portSource: "service args",
        probeUrl: "ws://127.0.0.1:19091",
      };
      return status;
    });
    try {
      await runDaemonStatus({ ...statusOptions, rpc: { timeout: "1000" }, requireRpc: true });
      expect(defaultRuntime.exit).not.toHaveBeenCalled();
      expect(gatherDaemonStatus).toHaveBeenLastCalledWith(
        expect.objectContaining({ rpc: { timeout: "400" } }),
      );
      expect(printDaemonStatus).toHaveBeenCalledWith(
        expect.objectContaining({ rpc: expect.objectContaining({ ok: true }) }),
        { json: false, deep: false },
      );
    } finally {
      clock.mockRestore();
    }
  });

  it("exits only once after printing a failed required RPC probe", async () => {
    gatherDaemonStatus.mockResolvedValueOnce(
      createStatus({
        ok: false,
        url: "ws://127.0.0.1:18789",
        error: "gateway closed",
      }),
    );

    await expect(
      runDaemonStatus({ ...statusOptions, requireRpc: true, json: true }),
    ).rejects.toThrow("__exit__:1");

    expect(printDaemonStatus).toHaveBeenCalledTimes(1);
    expect(printDaemonStatus).toHaveBeenCalledWith(expect.any(Object), { json: true, deep: false });
    expect(defaultRuntime.error).not.toHaveBeenCalled();
    expect(defaultRuntime.exit).toHaveBeenCalledTimes(1);
  });
});
