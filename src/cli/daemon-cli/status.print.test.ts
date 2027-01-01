import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtraGatewayService } from "../../daemon/inspect.js";
import { createServiceRuntimeInspectionFailure } from "../../daemon/service-runtime.js";
import type { GatewayServiceCommandConfig } from "../../daemon/service-types.js";
import type { GatewayCrashRecord } from "../../infra/gateway-crash.js";
import { classifyPortListener } from "../../infra/ports-format.js";
import { withTestDir } from "../../test-helpers/temp-dir.js";
import { withEnv } from "../../test-utils/env.js";
import { withMockedPlatform } from "../../test-utils/vitest-spies.js";
import { formatCliCommand } from "../command-format.js";
import type { DaemonStatus } from "./status.gather.js";
import { registerServiceInspectionHintTests } from "./status.print.inspection.test-support.js";
import { printDaemonStatus as printDaemonStatusRuntime } from "./status.print.js";

type StatusFixture = Omit<Partial<DaemonStatus>, "service"> & {
  service?: Partial<DaemonStatus["service"]>;
};

function printDaemonStatus(
  status: StatusFixture,
  options: Parameters<typeof printDaemonStatusRuntime>[1] = { json: false },
) {
  const serviceState = { ...service, ...status.service };
  const loaded =
    status.service?.loaded !== undefined
      ? status.service.loaded
      : serviceState.loadState.status === "unknown"
        ? null
        : serviceState.loadState.status === "loaded";
  printDaemonStatusRuntime(
    { extraServices: [], ...status, service: { ...serviceState, loaded } },
    options,
  );
}

const runtime = vi.hoisted(() => ({
  log: vi.fn<(line: string) => void>(),
  error: vi.fn<(line: string) => void>(),
  writeJson: vi.fn<(value: unknown) => void>(),
}));
const resolveControlUiLinksMock = vi.hoisted(() =>
  vi.fn((_opts?: unknown) => ({ httpUrl: "http://127.0.0.1:18789" })),
);
const isSystemdUnavailableDetailMock = vi.hoisted(() => vi.fn(() => false));
const renderSystemdUnavailableHintsMock = vi.hoisted(() => vi.fn<() => string[]>(() => []));
const renderGatewayServiceCleanupHintsMock = vi.hoisted(() =>
  vi.fn<(_services: readonly ExtraGatewayService[]) => string[]>(() => []),
);
const isWSLEnvMock = vi.hoisted(() =>
  vi.fn((env?: Record<string, string | undefined>) => Boolean(env?.WSL_DISTRO_NAME)),
);

vi.mock("../../runtime.js", () => ({
  defaultRuntime: runtime,
}));

vi.mock("../../../packages/terminal-core/src/theme.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../../packages/terminal-core/src/theme.js")
  >("../../../packages/terminal-core/src/theme.js");
  return {
    ...actual,
    colorize: (_rich: boolean, _theme: unknown, text: string) => text,
  };
});

vi.mock("../../gateway/control-ui-links.js", () => ({
  resolveControlUiLinks: resolveControlUiLinksMock,
}));

vi.mock("../../daemon/inspect.js", () => ({
  renderGatewayServiceCleanupHints: renderGatewayServiceCleanupHintsMock,
}));

vi.mock("../../daemon/restart-logs.js", () => ({
  resolveGatewayLogPaths: () => ({
    logDir: "/tmp",
    stdoutPath: "/tmp/gateway.out.log",
    stderrPath: "/tmp/gateway.err.log",
  }),
  resolveGatewaySupervisorLogPaths: () => ({
    logDir: "/Users/test/Library/Logs/openclaw",
    stdoutPath: "/Users/test/Library/Logs/openclaw/gateway.log",
    stderrPath: "/Users/test/Library/Logs/openclaw/gateway.err.log",
  }),
  resolveGatewayRestartLogPath: () => "/tmp/gateway-restart.log",
}));

vi.mock("../../daemon/systemd-hints.js", () => ({
  isSystemdUnavailableDetail: isSystemdUnavailableDetailMock,
  renderSystemdUnavailableHints: renderSystemdUnavailableHintsMock,
}));

vi.mock("../../infra/wsl.js", () => ({
  isWSLEnv: isWSLEnvMock,
}));

vi.mock("./shared.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./shared.js")>()),
  createCliStatusTextStyles: () => ({
    rich: false,
    label: (text: string) => text,
    accent: (text: string) => text,
    infoText: (text: string) => text,
    okText: (text: string) => text,
    warnText: (text: string) => text,
    errorText: (text: string) => text,
  }),
  resolveRuntimeStatusColor: () => "",
  safeDaemonEnv: () => [],
}));

const service: DaemonStatus["service"] = {
  label: "LaunchAgent",
  loaded: true,
  loadState: { status: "loaded" },
  loadedText: "loaded",
  notLoadedText: "not loaded",
};
const runningService: Partial<DaemonStatus["service"]> = {
  runtime: { status: "running", pid: 8000 },
};
const gateway: NonNullable<DaemonStatus["gateway"]> = {
  bindMode: "loopback",
  bindHost: "127.0.0.1",
  port: 18789,
  portSource: "env/config",
  probeUrl: "ws://127.0.0.1:18789",
};

function emptyPort(
  status: NonNullable<DaemonStatus["port"]>["status"],
): NonNullable<DaemonStatus["port"]> {
  return { port: 18789, status, listeners: [], hints: [] };
}

describe("printDaemonStatus", () => {
  function output(mock = runtime.log) {
    return mock.mock.calls.flat().join("\n");
  }
  function expectMockLineContains(mock: typeof runtime.log, expected: string) {
    expect(output(mock)).toContain(expected);
  }

  beforeEach(() => {
    runtime.log.mockReset();
    runtime.error.mockReset();
    runtime.writeJson.mockReset();
    renderGatewayServiceCleanupHintsMock.mockReset().mockReturnValue([]);
    resolveControlUiLinksMock.mockClear();
    isSystemdUnavailableDetailMock.mockReset().mockReturnValue(false);
    renderSystemdUnavailableHintsMock.mockReset().mockReturnValue([]);
    isWSLEnvMock.mockClear();
  });

  const snapshotPluginDrifts = [
    {
      pluginId: "whatsapp",
      installedVersion: "2026.9.1",
      gatewayVersion: "2026.9.4",
      source: "clawhub",
      targetResolution: {
        status: "resolved",
        requestedTarget: "latest",
        packageName: "@openclaw/whatsapp",
        version: "2026.9.4",
      },
    },
    {
      pluginId: "matrix",
      installedVersion: "2026.9.1",
      gatewayVersion: "2026.9.4",
      source: "clawhub",
      targetResolution: {
        status: "resolved",
        requestedTarget: "latest",
        packageName: "@openclaw/matrix",
        version: "2026.9.4",
      },
    },
    {
      pluginId: "signal",
      installedVersion: "2026.9.3",
      gatewayVersion: "2026.9.4",
      source: "clawhub",
      targetResolution: {
        status: "registry-current",
        requestedTarget: "2026.9.4",
        packageName: "@openclaw/signal",
        version: "2026.9.3",
      },
    },
  ] satisfies NonNullable<DaemonStatus["pluginVersionDrift"]>["drifts"];

  const snapshotCases: Array<{
    name: string;
    platform: NodeJS.Platform;
    status: StatusFixture;
    options?: Parameters<typeof printDaemonStatusRuntime>[1];
  }> = [
    {
      name: "ready",
      platform: "linux",
      status: { service: runningService, gateway, rpc: { ok: true, kind: "read" } },
    },
    {
      name: "running-but-not-ready",
      platform: "linux",
      status: {
        service: runningService,
        gateway,
        port: emptyPort("free"),
        rpc: {
          ok: false,
          kind: "read",
          timedOut: true,
          gatewayReached: true,
          error: "synthetic timeout\nretry after inspection",
          eventLoop: {
            degraded: true,
            reasons: ["event_loop_delay"],
            intervalMs: 5000,
            delayP99Ms: 250,
            delayMaxMs: 500,
            utilization: 0.9,
            cpuCoreRatio: 0.8,
          },
        },
      },
    },
    {
      name: "diagnostic-only",
      platform: "linux",
      status: {
        service: { ...runningService, targetRole: "diagnostic-only" },
        gateway,
        port: emptyPort("free"),
        rpc: { ok: false, error: "synthetic refusal" },
      },
    },
    {
      name: "macos-gui-session-missing",
      platform: "darwin",
      status: {
        service: {
          runtime: { status: "stopped", missingGuiSession: true },
          command: { programArguments: [], environment: { OPENCLAW_PROFILE: "snapshot" } },
        },
      },
    },
    {
      name: "windows-disabled-task",
      platform: "win32",
      status: {
        service: {
          label: "Scheduled Task",
          runtime: { status: "stopped", state: "Disabled" },
          command: {
            programArguments: [],
            environment: { OPENCLAW_WINDOWS_TASK_NAME: "Snapshot Gateway" },
          },
        },
      },
    },
    {
      name: "plugin-summary",
      platform: "linux",
      status: {
        service: runningService,
        pluginVersionDrift: { gatewayVersion: "2026.9.4", drifts: snapshotPluginDrifts },
      },
    },
    {
      name: "one-plugin-update",
      platform: "linux",
      status: {
        service: runningService,
        pluginVersionDrift: {
          gatewayVersion: "2026.9.4",
          drifts: snapshotPluginDrifts.slice(0, 1),
        },
      },
      options: { json: false, deep: true },
    },
    {
      name: "multiple-plugin-updates",
      platform: "linux",
      status: {
        service: runningService,
        pluginVersionDrift: { gatewayVersion: "2026.9.4", drifts: snapshotPluginDrifts },
      },
      options: { json: false, deep: true },
    },
    {
      name: "unresolved-plugin-update",
      platform: "linux",
      status: {
        service: runningService,
        pluginVersionDrift: {
          gatewayVersion: "2026.9.4",
          drifts: [
            ...snapshotPluginDrifts,
            {
              pluginId: "brave",
              installedVersion: "2026.9.1",
              gatewayVersion: "2026.9.4",
              source: "npm",
              packageName: "@openclaw/brave-plugin",
              spec: "@openclaw/brave-plugin@2026.9.1",
              targetResolution: {
                status: "unresolved",
                packageName: "@openclaw/brave-plugin",
                requestedTarget: "2026.9.4",
                error: "synthetic registry unavailable",
              },
            },
          ],
        },
      },
      options: { json: false, deep: true },
    },
    {
      name: "json",
      platform: "linux",
      status: { service: runningService, rpc: { ok: true }, extraServices: [] },
      options: { json: true, deep: true },
    },
  ];

  it.each([
    { platform: "linux", args: ["node", "Build Box", ""], expected: "node 'Build Box' ''" },
    {
      platform: "win32",
      args: ["C:\\tools\\node.exe", "gateway"],
      expected: "C:\\tools\\node.exe gateway",
    },
    ...[
      ["C:\\Program Files\\node.exe", "O'Brien"],
      ["node", "", "tail"],
      ["node", "a,b"],
      ["node", "a b\\"],
      ["node", 'a"b'],
    ].map((args) => ({ platform: "win32" as const, args, expected: JSON.stringify(args) })),
  ] as const)("shows $args on $platform", ({ platform, args, expected }) => {
    withMockedPlatform(platform, () =>
      printDaemonStatus({ service: { command: { programArguments: [...args] } } }),
    );
    expect(output()).toContain(`Command: ${expected}`);
  });

  it.each(snapshotCases)("keeps rendered bytes for $name", ({ platform, status, options }) => {
    const transcript: Array<[string, string]> = [];
    runtime.log.mockImplementation((text) => {
      transcript.push(["stdout", text]);
    });
    runtime.error.mockImplementation((text) => {
      transcript.push(["stderr", text]);
    });
    runtime.writeJson.mockImplementation((value) => {
      transcript.push(["json", JSON.stringify(value, undefined, 2)]);
    });
    withEnv(
      {
        OPENCLAW_PROFILE: undefined,
        OPENCLAW_NIX_MODE: "1",
        OPENCLAW_SUPERVISOR_MODE: undefined,
        OPENCLAW_CONTAINER_HINT: undefined,
        OPENCLAW_CONTAINER: undefined,
      },
      () => withMockedPlatform(platform, () => printDaemonStatus(status, options)),
    );
    expect(transcript).toMatchSnapshot();
  });

  const refusedRpc: NonNullable<DaemonStatus["rpc"]> = {
    ok: false,
    kind: "connect",
    connectSocketCode: "ECONNREFUSED",
    localTarget: true,
    error: "connect ECONNREFUSED 127.0.0.1:18789",
  };

  it("keeps startup evidence out of gateway status JSON", () => {
    printDaemonStatus(
      {
        gateway,
        rpc: {
          ...refusedRpc,
          requestDispatched: false,
          startupVersion: "2099.1.1",
          startupRecovery: "config details",
        },
      },
      { json: true },
    );
    expect(runtime.writeJson).toHaveBeenCalledWith(
      expect.objectContaining({ rpc: { ok: false, kind: "connect", error: refusedRpc.error } }),
    );
  });

  it.each(["free", "busy"] as const)("leaves a %s LAN bind to port diagnostics", (state) => {
    printDaemonStatus({
      gateway: { ...gateway, bindMode: "lan", bindHost: "0.0.0.0" },
      port: emptyPort(state),
      rpc: refusedRpc,
    });
    expect(output(runtime.error)).not.toContain("Start it with");
  });
  it("keeps the inspected LAN bind without hiding a verified loopback service start", () => {
    printDaemonStatus({
      gateway: { ...gateway, bindMode: "lan", bindHost: "0.0.0.0" },
      service: { targetRole: "target", runtime: { status: "stopped" } },
      port: emptyPort("free"),
      rpc: refusedRpc,
    });
    expect(output()).toContain("bind=lan");
    expect(output(runtime.error)).toContain("Start it with `openclaw gateway start`.");
  });

  it("reports the service refusal instead of a blocked start command", () => {
    printDaemonStatus({
      gateway,
      rpc: refusedRpc,
      service: {
        targetRole: "target",
        runtime: {
          status: "stopped",
          systemd: {
            startRefusal: { reason: "refuse-manual-start", message: "RefuseManualStart=yes" },
          },
        },
      },
    });
    expect(output(runtime.error)).toContain("RefuseManualStart=yes");
    expect(output(runtime.error)).not.toContain("Start it with");
  });

  it.each([
    ["stopped", "target"],
    ["unknown", "target"],
    ["stopped", "diagnostic-only"],
  ] as const)("keeps refusal guidance for a %s %s unit without probing", (status, targetRole) => {
    const message = "RefuseManualStart=yes";
    printDaemonStatus({
      gateway,
      service: {
        targetRole,
        runtime: {
          status,
          detail: message,
          systemd: { startRefusal: { reason: "refuse-manual-start", message } },
        },
      },
    });
    expect(output() + output(runtime.error)).toContain(message);
  });

  it("keeps the manual-start restriction off a healthy service report", () => {
    const message = "RefuseManualStart=yes";
    printDaemonStatus({
      gateway,
      rpc: { ok: true },
      service: {
        targetRole: "target",
        runtime: {
          status: "running",
          detail: message,
          systemd: { startRefusal: { reason: "refuse-manual-start", message } },
        },
      },
    });
    expect(output() + output(runtime.error)).not.toContain(message);
  });

  it("leaves mismatched service ports to the CLI port diagnostic", () => {
    printDaemonStatus({
      gateway: { ...gateway, portSource: "service args" },
      rpc: refusedRpc,
      service: { targetRole: "target", runtime: { status: "stopped" } },
      port: emptyPort("free"),
      portCli: { ...emptyPort("free"), port: 18790 },
    });
    expect(output() + output(runtime.error)).toContain("CLI config resolves gateway port=18790");
    expect(output(runtime.error)).not.toContain("Start it with");
  });

  it("renders a verified service start despite a stale daemon inspection error", () => {
    const file = { path: "openclaw.json", exists: true };
    printDaemonStatus({
      gateway,
      rpc: refusedRpc,
      service: { targetRole: "target", runtime: { status: "stopped" } },
      config: {
        cli: { ...file, valid: true },
        daemon: {
          ...file,
          valid: false,
          issues: [{ path: "gateway.mode", message: "invalid mode" }],
        },
      },
    });
    expect(output(runtime.error)).toContain("Start it with `openclaw gateway start`.");
    expect(output() + output(runtime.error)).toContain("gateway.mode");
  });

  it("renders the service version refusal even with a caller downgrade override", () => {
    withEnv({ OPENCLAW_ALLOW_OLDER_BINARY_DESTRUCTIVE_ACTIONS: "1" }, () => {
      printDaemonStatus({
        gateway,
        service: { targetRole: "target", runtime: { status: "stopped" } },
        rpc: { ...refusedRpc, startupRecovery: "Run the newer openclaw binary on PATH." },
      });
      expect(output(runtime.error)).toContain("Run the newer openclaw binary");
      expect(output(runtime.error)).not.toContain("Start it with");
    });
  });

  it("keeps a startup validation error actionable without printing a command", () => {
    printDaemonStatus({
      gateway,
      service: { targetRole: "target", runtime: { status: "stopped" } },
      rpc: { ...refusedRpc, startupRecovery: "channels.telegram.allowFrom: must be array" },
    });
    expect(output(runtime.error)).toContain("channels.telegram.allowFrom: must be array");
    expect(output(runtime.error)).not.toContain("Start it with");
  });

  it("retains explicit default for both service and foreground startup", () => {
    withEnv({ OPENCLAW_PROFILE: "default", OPENCLAW_CONTAINER_HINT: undefined }, () => {
      printDaemonStatus({
        gateway,
        service: { targetRole: "target", runtime: { status: "stopped" } },
        rpc: refusedRpc,
      });
      expect(output(runtime.error)).toContain("openclaw --profile default gateway start");
      printDaemonStatus({
        gateway: { ...gateway, portSource: "cli", port: 19001 },
        rpc: refusedRpc,
      });
      expect(output(runtime.error)).toContain(
        "openclaw --profile default gateway run --port 19001",
      );
    });
  });

  it("defers startup to an external supervisor", () => {
    withEnv({ OPENCLAW_SUPERVISOR_MODE: "external" }, () => {
      printDaemonStatus({ gateway, service: { targetRole: "diagnostic-only" }, rpc: refusedRpc });
      expect(output(runtime.error)).toContain("Use that supervisor");
      expect(output(runtime.error)).not.toMatch(/gateway (run|start)\b/);
    });
  });

  it.each<{ name: string; fixture: StatusFixture; expected: string }>([
    {
      name: "diagnostic-only service",
      fixture: { gateway, service: { targetRole: "diagnostic-only" } },
      expected: "gateway run",
    },
    {
      name: "installed target",
      fixture: { gateway, service: { targetRole: "target", runtime: { status: "stopped" } } },
      expected: "gateway start",
    },
    {
      name: "CLI port",
      fixture: { gateway: { ...gateway, portSource: "cli", port: 19001 } },
      expected: "gateway run --port 19001",
    },
    {
      name: "service port",
      fixture: { gateway: { ...gateway, portSource: "service args", port: 19001 } },
      expected: "gateway run --port 19001",
    },
  ])("offers only the matching startup command for $name", ({ fixture, expected }) => {
    withEnv({ OPENCLAW_PROFILE: "work" }, () => {
      printDaemonStatus({ ...fixture, rpc: refusedRpc });
      expect(output(runtime.error)).toContain(
        `Start it with \`openclaw --profile work ${expected}\`.`,
      );
      expect(output(runtime.error)).not.toContain(
        expected === "gateway start" ? "gateway run" : "gateway start",
      );
    });
  });

  it.each<{
    name: string;
    rpc: NonNullable<DaemonStatus["rpc"]>;
    config?: DaemonStatus["config"];
    service?: StatusFixture["service"];
  }>([
    {
      name: "invalid config",
      rpc: refusedRpc,
      config: { cli: { path: "cli.json", exists: true, valid: false } },
    },
    { name: "remote target", rpc: { ...refusedRpc, localTarget: false } },
    { name: "dispatched request", rpc: { ...refusedRpc, requestDispatched: true } },
    { name: "close without socket code", rpc: { ...refusedRpc, connectSocketCode: undefined } },
    {
      name: "cli/service config mismatch",
      rpc: refusedRpc,
      config: {
        cli: { path: "/tmp/cli/openclaw.json", exists: true, valid: true },
        daemon: { path: "/tmp/daemon/openclaw.json", exists: true, valid: true },
        mismatch: true,
      },
    },
    {
      name: "disabled but running target",
      rpc: refusedRpc,
      service: { ...runningService, targetRole: "target", loadState: { status: "not-loaded" } },
    },
    {
      name: "running target service before its listener opens",
      rpc: refusedRpc,
      service: runningService,
    },
  ])("does not add a start hint for $name", ({ rpc, config, service: serviceOverride }) => {
    printDaemonStatus({ gateway, rpc, config, service: serviceOverride });
    expect(output(runtime.error)).not.toContain("Start it with");
    if (serviceOverride) {
      expect(output(runtime.error)).not.toContain("Start it with `openclaw gateway run`");
      expect(output(runtime.log)).toContain("Readiness is not confirmed.");
    }
  });

  it.each([false, true])(
    "renders real port diagnostics and listening addresses (RPC ok=%s)",
    (rpcOk) => {
      printDaemonStatus({
        service: runningService,
        gateway,
        port: {
          port: 18789,
          status: "busy",
          listeners: [
            { pid: 42, command: "synthetic", address: "TCP 127.0.0.1:18789 (LISTEN)" },
            { pid: 42, command: "synthetic", address: "127.0.0.1:18789" },
            { pid: 42, command: "synthetic", address: "TCP [::1]:18789 (LISTEN)" },
          ],
          hints: ["synthetic port hint"],
        },
        rpc: { ok: rpcOk },
      });

      expect(output(runtime.error).includes("Port 18789 is already in use.")).toBe(!rpcOk);
      expect(output(runtime.error).includes("synthetic port hint")).toBe(!rpcOk);
      expect(
        output()
          .split("\n")
          .filter((line) => line.startsWith("Listening:")),
      ).toEqual(["Listening: 127.0.0.1:18789, [::1]:18789"]);
    },
  );

  it("masks secret arguments in JSON without changing the raw listeners", () => {
    const listener = {
      pid: 4242,
      command: "node",
      commandLine: "openclaw gateway run --token fixture-value",
    };
    const plain = { pid: 4243, command: "node", commandLine: "node server.js --port 18789" };
    const port = { ...emptyPort("busy"), listeners: [listener, plain] };
    const status = {
      port,
      portCli: { ...port, port: 18790 },
      connections: { port: 18789, established: [{ ...listener, direction: "client" as const }] },
    };
    const original = structuredClone(status);

    printDaemonStatus(status, { json: true, deep: true });

    const payload = runtime.writeJson.mock.calls[0]?.[0];
    const commandLine = expect.stringMatching(/^openclaw gateway run --token \*\*\*/u);
    const masked = { ...listener, commandLine };
    expect(payload).toMatchObject({
      port: { listeners: [masked, plain] },
      portCli: { port: 18790, listeners: [masked, plain] },
      connections: { established: [{ ...masked, direction: "client" }] },
    });
    expect(JSON.stringify(payload)).not.toContain("fixture-value");
    expect(status).toEqual(original);
    expect(classifyPortListener(listener)).toBe("gateway");
  });

  it("preserves Gateway metadata and input while redacting private definitions in JSON", () => {
    const server = { version: "2026.5.6", buildId: "build-2026.5.6", connId: "conn-1" };
    const extraService: ExtraGatewayService = {
      platform: "linux",
      label: "sibling.service",
      detail: "unit: /etc/systemd/system/sibling.service",
      sourcePath: "/etc/systemd/system/sibling.service",
      scope: "system",
    };
    const command: GatewayServiceCommandConfig = {
      programArguments: ["node"],
      environment: {
        OPENCLAW_STATE_DIR: "/tmp",
        OPENCLAW_GATEWAY_TOKEN: "effective-gateway-token",
      },
      managedDefinition: {
        programArguments: ["node"],
        environment: { OPENCLAW_GATEWAY_TOKEN: "managed-base-gateway-token" },
      },
      managedOverrides: { launcher: "command", environment: { keys: ["OPENCLAW_GATEWAY_TOKEN"] } },
      definitionPaths: ["/etc/systemd/user/private-definition.conf"],
      reloadPending: true,
    };
    const original = structuredClone(command);
    printDaemonStatus(
      { service: { command }, rpc: { ok: true, server }, extraServices: [extraService] },
      { json: true, deep: true },
    );
    expect(runtime.writeJson).toHaveBeenCalledOnce();
    const payload = runtime.writeJson.mock.calls[0]?.[0];
    expect(payload).toHaveProperty("rpc.server", server);
    expect(payload).toHaveProperty("extraServices", [
      {
        platform: "linux",
        label: "sibling.service",
        detail: "unit: /etc/systemd/system/sibling.service",
        scope: "system",
      },
    ]);
    expect(extraService.sourcePath).toBe("/etc/systemd/system/sibling.service");
    expect(payload).not.toHaveProperty("service.command.managedDefinition");
    expect(payload).not.toHaveProperty("service.command.managedOverrides");
    expect(payload).not.toHaveProperty("service.command.definitionPaths");
    expect(payload).toHaveProperty("service.command.reloadPending", true);
    expect(JSON.stringify(payload)).not.toContain("gateway-token");
    expect(command).toEqual(original);
  });

  it.each([
    ["user", "systemctl --user"],
    ["system", "sudo systemctl --system"],
  ] as const)(
    "prints %s-manager pending reload guidance after the service file",
    (scope, command) => {
      withMockedPlatform("linux", () => {
        printDaemonStatus({
          service: {
            label: "systemd",
            runtime: { status: "running", systemd: { scope, unit: "openclaw.service" } },
            command: {
              programArguments: ["node"],
              sourcePath: `${scope === "user" ? "/home/test/.config/systemd/user" : "/etc/systemd/system"}/openclaw.service`,
              reloadPending: true,
            },
          },
          port: emptyPort("free"),
        });
      });

      const lines = runtime.log.mock.calls.map(([line]) => line);
      const serviceFileIndex = lines.findIndex((line) => line.startsWith("Service file:"));
      expect(lines[serviceFileIndex + 1]).toBe(
        `Systemd reload: pending (run ${command} daemon-reload)`,
      );
      expectMockLineContains(runtime.error, `Logs: journalctl --${scope} -u openclaw.service`);
    },
  );

  it.skipIf(process.platform !== "win32")(
    "shortens real Windows home casing aliases in human status",
    async () => {
      await withTestDir({ prefix: "openclaw-home-display-" }, async (home) => {
        const logFile = path.join(home, "logs", "gateway.log");
        await fs.promises.mkdir(path.dirname(logFile), { recursive: true });
        await fs.promises.writeFile(logFile, "ready", "utf8");
        const logFileAlias = logFile.toUpperCase();
        expect(fs.statSync(logFileAlias).isFile()).toBe(true);

        await withEnv({ OPENCLAW_HOME: home }, async () => {
          printDaemonStatus({
            service: {
              label: "Scheduled Task",
              loadState: { status: "loaded" },
              loadedText: "registered",
              notLoadedText: "not registered",
            },
            logFile: logFileAlias,
          });
        });

        expectMockLineContains(
          runtime.log,
          `File logs: $OPENCLAW_HOME${path.sep}LOGS${path.sep}GATEWAY.LOG`,
        );
        expect(output()).not.toContain(home.toUpperCase());
      });
    },
  );

  it.each([false, true])("prints unclassified launcher failure details (deep=%s)", (deep) => {
    const detail =
      "Launcher line 7: multiple commands. Review the launcher and use literal values with a single Gateway command before retrying.";
    printDaemonStatus(
      {
        service: {
          label: "Scheduled Task",
          loadedText: "registered",
          runtime: createServiceRuntimeInspectionFailure(new Error(detail)),
        },
      },
      { json: false, deep },
    );
    expect(output()).toContain("Service: Scheduled Task (registered)");
    expect(output()).not.toContain(detail);
    expect(output(runtime.error)).toContain(`Service inspection failed: ${detail}`);
    expect(output(runtime.error)).toContain("openclaw gateway status --deep");
  });

  it("uses service command env for WSL systemd unavailable hints", () => {
    withMockedPlatform("linux", () => {
      isSystemdUnavailableDetailMock.mockReturnValue(true);
      renderSystemdUnavailableHintsMock.mockReturnValue(["wsl hint"]);
      printDaemonStatus({
        service: {
          label: "systemd",
          loadState: {
            status: "unknown",
            detail: "System has not been booted with systemd as init system",
          },
          loadedText: "loaded",
          notLoadedText: "not loaded",
          runtime: {
            status: "unknown",
            detail: "System has not been booted with systemd as init system",
          },
          command: {
            programArguments: [],
            environment: { WSL_DISTRO_NAME: "Ubuntu" },
          },
        },
        rpc: {
          ok: false,
          error: "unavailable",
          url: "ws://127.0.0.1:18789",
        },
      });
    });

    expect(isWSLEnvMock).toHaveBeenCalledWith({ WSL_DISTRO_NAME: "Ubuntu" });
    expect(renderSystemdUnavailableHintsMock).toHaveBeenCalledWith({
      wsl: true,
      kind: "generic_unavailable",
      env: { WSL_DISTRO_NAME: "Ubuntu" },
    });
    expectMockLineContains(runtime.log, "Service: systemd (unknown)");
    expect(output()).not.toContain("Service: systemd (not loaded)");
    expectMockLineContains(runtime.error, "wsl hint");
  });

  it("reports non-lifecycle launchd jobs without warnings or restart attribution", () => {
    const job = {
      label: "ai.openclaw.test.w15.other",
      program: "/tmp/openclaw-test/other.sh",
      keepAlive: false,
      gatewayActions: [],
      safeToRemove: false,
    };
    printDaemonStatus({
      service: {
        runtime: { status: "running", pid: 8000 },
        foreignLaunchdJobs: [job],
        forcedRestartSummary: { count: 3, windowMs: 600_000 },
      },
    });

    expectMockLineContains(runtime.log, "Other OpenClaw launchd jobs (macOS)");
    expectMockLineContains(runtime.log, job.label);
    expectMockLineContains(runtime.log, job.program);
    expectMockLineContains(runtime.log, "Report only; left unchanged.");
    expect(runtime.error).not.toHaveBeenCalled();
    expect(output()).not.toContain("Listed lifecycle jobs may be responsible");
  });

  it.each([
    {
      label: "detected jobs",
      serviceState: {
        staleUpdateLaunchdJobs: [
          {
            label: "ai.openclaw.update.2026.5.12",
            lastExitStatus: 127,
          },
          {
            label: "ai.openclaw.manual-update.1717168800",
            lastExitStatus: 0,
          },
        ],
      },
      expected: [
        "Stale OpenClaw updater launchd job(s) detected.",
        "ai.openclaw.update.2026.5.12",
        "ai.openclaw.manual-update.1717168800",
        "launchctl remove <label>",
        formatCliCommand("openclaw gateway restart"),
      ],
    },
    {
      label: "failed inspection",
      serviceState: {
        staleLaunchdInspectionError: "launchctl list failed (exit 1): Operation not permitted",
      },
      expected: [
        "Could not inspect stale OpenClaw updater launchd jobs",
        "launchctl list failed (exit 1): Operation not permitted",
        "NOT checked",
        formatCliCommand("openclaw doctor"),
      ],
    },
  ])("prints stale updater $label guidance", ({ serviceState, expected }) => {
    printDaemonStatus({
      service: { runtime: { status: "running", pid: 8000 }, ...serviceState },
      gateway,
    });

    for (const line of expected) {
      expectMockLineContains(runtime.error, line);
    }
  });

  it("points macOS launchd stdout and stderr at one log when gateway is not listening", () => {
    withMockedPlatform("darwin", () => {
      printDaemonStatus({
        service: {
          runtime: { status: "running", pid: 8000 },
          command: { programArguments: [], environment: { HOME: "/Users/test" } },
        },
        gateway,
        port: emptyPort("free"),
        rpc: {
          ok: false,
          kind: "connect",
          capability: "unknown",
          error: "gateway closed (1000): ",
          url: "ws://127.0.0.1:18789",
        },
        lastError: "failed to bind gateway socket EADDRINUSE",
      });
    });

    expectMockLineContains(runtime.error, "Gateway port 18789 is not listening");
    expectMockLineContains(runtime.error, "/Users/test/Library/Logs/openclaw/gateway.log");
    expectMockLineContains(runtime.error, "Logs (stdout and stderr):");
    expect(output()).not.toContain("Warm-up:");
    expect(output()).toContain("Readiness is not confirmed");
    const errors = output(runtime.error);
    expect(errors).not.toContain("suppressed");
    expect(errors.match(/Recent Gateway log error/g)).toHaveLength(1);
    expect(errors).toContain("may be from an earlier run");
  });

  it("names the installed service's journal instead of the caller's profile", () => {
    withMockedPlatform("linux", () =>
      withEnv({ OPENCLAW_PROFILE: "isolated" }, () => {
        printDaemonStatus({
          service: {
            ...runningService,
            command: { programArguments: ["node", "openclaw.mjs", "gateway"], environment: {} },
          },
          gateway,
          port: emptyPort("free"),
        });
        expect(output(runtime.error)).toContain("journalctl --user -u openclaw-gateway.service");
        expect(output(runtime.error)).not.toContain("openclaw-gateway-isolated.service");
      }),
    );
  });

  it("names a disabled custom Scheduled Task and explains how to re-enable it", () => {
    withMockedPlatform("win32", () => {
      printDaemonStatus({
        service: {
          label: "Scheduled Task",
          loadedText: "registered",
          notLoadedText: "not registered",
          runtime: { status: "stopped", state: "Disabled" },
          command: {
            programArguments: [],
            environment: { OPENCLAW_WINDOWS_TASK_NAME: "OpenClaw Custom Gateway" },
          },
        },
      });
    });

    const errors = output(runtime.error);
    expect(errors).toContain("Scheduled Task 'OpenClaw Custom Gateway' is registered but DISABLED");
    expect(errors).toContain("openclaw gateway start");
    expect(errors).toContain("openclaw doctor --fix");
    expect(errors).toContain("to re-enable it");
    expect(errors).toContain('schtasks /Query /TN "OpenClaw Custom Gateway"');
    expect(errors).not.toContain("likely exited immediately");
  });

  it("prints GUI-session recovery guidance for the service profile", () => {
    printDaemonStatus({
      service: {
        label: "LaunchAgent",
        loadState: { status: "not-loaded" },
        loadedText: "loaded",
        notLoadedText: "not loaded",
        runtime: {
          status: "unknown",
          missingGuiSession: true,
          detail: "Bootstrap failed: 125: Domain does not support specified action",
        },
        command: { programArguments: [], environment: { OPENCLAW_PROFILE: "work" } },
      },
    });

    expectMockLineContains(runtime.error, "macOS has no usable GUI session");
    expectMockLineContains(runtime.error, "logged-in macOS GUI session");
    expectMockLineContains(runtime.error, "openclaw --profile work gateway restart");
  });

  it("prints connectivity and capability without a service config summary", () => {
    printDaemonStatus({
      service: runningService,
      config: { cli: { path: "/tmp/openclaw.json", exists: true, valid: true } },
      gateway,
      rpc: { ok: true, kind: "connect", capability: "write_capable", url: gateway.probeUrl },
    });
    expectMockLineContains(runtime.log, "Connectivity check: ok");
    expect(
      runtime.log.mock.calls.map(([line]) => line).filter((line) => line.startsWith("Capability:")),
    ).toEqual(["Capability: write-capable"]);
    expect(output(runtime.error)).not.toContain("doctor --fix");
  });

  it("reports clipped config diagnostics without implying a full list", () => {
    const issues = Array.from({ length: 6 }, (_, i) => ({ path: "field", message: `issue ${i}` }));
    const warnings = Array.from({ length: 7 }, (_, i) => ({
      path: "field",
      message: `warning ${i}`,
    }));
    printDaemonStatus({
      config: {
        cli: { path: "cli.json", exists: true, valid: false, issues },
        daemon: { path: "service.json", exists: true, valid: true, warnings },
      },
    });
    const text = output(runtime.error);
    expect(text).toContain("issue 4");
    expect(text).not.toContain("issue 5");
    expect(text).toContain("Showing 5 of 6 config issues");
    expect(text).toContain("warning 4");
    expect(text).not.toContain("warning 5");
    expect(text).toContain("Showing 5 of 7 config warnings");
  });

  it("does not mark a complete list at the display limit as clipped", () => {
    const warnings = Array.from({ length: 5 }, () => ({ path: "field", message: "check value" }));
    printDaemonStatus({
      config: { cli: { path: "cli.json", exists: true, valid: true, warnings } },
    });
    expect(output(runtime.error)).not.toContain("Showing 5");
  });

  it("passes daemon TLS state to dashboard link rendering", () => {
    printDaemonStatus({
      service: runningService,
      config: {
        cli: {
          path: "/tmp/openclaw-cli/openclaw.json",
          exists: true,
          valid: true,
        },
        daemon: {
          path: "/tmp/openclaw-daemon/openclaw.json",
          exists: true,
          valid: true,
          controlUi: { basePath: "/ui" },
        },
        mismatch: true,
      },
      gateway: {
        bindMode: "lan",
        bindHost: "0.0.0.0",
        port: 19001,
        portSource: "service args",
        probeUrl: "wss://127.0.0.1:19001",
        tlsEnabled: true,
      },
      rpc: {
        ok: true,
        kind: "connect",
        capability: "write_capable",
        url: "wss://127.0.0.1:19001",
      },
    });

    expect(resolveControlUiLinksMock).toHaveBeenCalledWith({
      port: 19001,
      bind: "lan",
      customBindHost: undefined,
      basePath: "/ui",
      tlsEnabled: true,
    });
  });

  it.each([undefined, "external", " ExTeRnAl "])(
    "prints extra gateways with scoped cleanup and supervision-appropriate advice (%s)",
    (mode) =>
      withEnv({ OPENCLAW_SUPERVISOR_MODE: mode }, () => {
        const extraService = {
          platform: "darwin" as const,
          label: "com.example.openclaw-gateway",
          scope: "user" as const,
          detail: "plist: /Users/test/Library/LaunchAgents/com.example.openclaw-gateway.plist",
        };
        renderGatewayServiceCleanupHintsMock.mockReturnValue([
          "launchctl bootout gui/$UID/com.example.openclaw-gateway",
          "rm /Users/test/Library/LaunchAgents/com.example.openclaw-gateway.plist",
        ]);
        printDaemonStatus({ service: runningService, extraServices: [extraService] });
        expect(runtime.error).not.toHaveBeenCalled();
        expectMockLineContains(runtime.log, "Other gateway-like services detected");
        expect(renderGatewayServiceCleanupHintsMock).toHaveBeenCalledWith([extraService]);
        expectMockLineContains(
          runtime.log,
          "Cleanup hint: launchctl bootout gui/$UID/com.example.openclaw-gateway",
        );
        expect(output()).not.toContain("ai.openclaw.gateway");
        expect(output().includes("Recommendation: run a single gateway per machine")).toBe(!mode);
        expect(output().includes("If you need multiple gateways")).toBe(!mode);
      }),
  );
  registerServiceInspectionHintTests({
    renderHints: renderGatewayServiceCleanupHintsMock,
    output,
    errors: () => output(runtime.error),
    jsonValue: () => runtime.writeJson.mock.calls.at(-1)?.[0],
  });

  it.each([
    { lastExitStatus: undefined, exhausted: true },
    { lastExitStatus: 78, exhausted: false },
  ])(
    "distinguishes systemd crash exhaustion from config exit $lastExitStatus",
    ({ lastExitStatus, exhausted }) => {
      withMockedPlatform("linux", () => {
        printDaemonStatus({
          service: {
            label: "systemd",
            runtime: {
              status: "stopped",
              state: "failed",
              lastExitStatus,
              systemd: { result: "exit-code", nRestarts: 5, startLimitBurst: 5 },
            },
          },
        });
      });
      const errors = output(runtime.error);
      expect(errors.includes("systemd stopped restarting the gateway after repeated crashes")).toBe(
        exhausted,
      );
      expect(
        errors.includes("Service is loaded but not running (likely exited immediately)."),
      ).toBe(!exhausted);
    },
  );

  function printDrift(entry: NonNullable<DaemonStatus["pluginVersionDrift"]>["drifts"][number]) {
    printDaemonStatus(
      {
        service: runningService,
        pluginVersionDrift: { gatewayVersion: entry.gatewayVersion, drifts: [entry] },
      },
      { json: false, deep: true },
    );
  }

  function printClawHubDrift(
    status: "resolved" | "registry-current",
    installedVersion: string,
    requestedTarget: string,
  ) {
    printDrift({
      pluginId: "whatsapp",
      installedVersion,
      gatewayVersion: "2026.9.4",
      source: "clawhub",
      targetResolution: {
        status,
        requestedTarget,
        packageName: "@openclaw/whatsapp",
        version: "2026.9.3",
      },
    });
  }

  it("prints the confirmed ClawHub target instead of the host version in deep mode", () => {
    printClawHubDrift("resolved", "2026.9.2", "latest");

    expectMockLineContains(runtime.log, "- whatsapp: 2026.9.2 (clawhub)");
    expectMockLineContains(
      runtime.log,
      "expected 2026.9.3; clawhub target @openclaw/whatsapp@2026.9.3",
    );
    expect(output()).not.toContain("expected 2026.9.4");
    expectMockLineContains(
      runtime.log,
      `Fix: Stop the Gateway, run \`${formatCliCommand("openclaw plugins update whatsapp")}\`, then start the Gateway again, even if the update fails.`,
    );
  });

  it("explains a registry-current ClawHub target without a repair command in deep mode", () => {
    printClawHubDrift("registry-current", "2026.9.3", "2026.9.4");

    expectMockLineContains(runtime.log, "- whatsapp: 2026.9.3 (clawhub) → expected 2026.9.4");
    expectMockLineContains(
      runtime.log,
      "registry version 2026.9.3 is already installed; no release reaches 2026.9.4 yet",
    );
    const logged = output();
    expect(logged).not.toContain("openclaw plugins update");
    expect(output(runtime.error)).not.toContain("Plugin repair target resolution failed");
  });

  it("fails loudly without an install command when npm cannot resolve a pinned target", () => {
    printDrift({
      pluginId: "brave",
      installedVersion: "2026.7.1-beta.2",
      gatewayVersion: "2026.7.1-2",
      source: "npm",
      packageName: "@openclaw/brave-plugin",
      spec: "@openclaw/brave-plugin@2026.7.1-beta.2",
      targetResolution: {
        status: "unresolved",
        packageName: "@openclaw/brave-plugin",
        requestedTarget: "2026.7.1",
        error: "npm registry did not resolve @openclaw/brave-plugin@2026.7.1: HTTP 404",
      },
    });

    expectMockLineContains(runtime.error, "Plugin repair target resolution failed");
    expectMockLineContains(runtime.error, "HTTP 404");
    const combinedOutput = [output(), output(runtime.error)].join("\n");
    expect(combinedOutput).not.toContain("openclaw plugins update");
    expect(combinedOutput).not.toContain("openclaw gateway stop");
  });
  it("withholds the stop procedure while another drift target is unresolved", () => {
    printDaemonStatus(
      {
        service: runningService,
        pluginVersionDrift: {
          gatewayVersion: "2026.9.4",
          drifts: [
            {
              pluginId: "whatsapp",
              installedVersion: "2026.9.2",
              gatewayVersion: "2026.9.4",
              source: "clawhub",
              targetResolution: {
                status: "resolved",
                requestedTarget: "latest",
                packageName: "@openclaw/whatsapp",
                version: "2026.9.4",
              },
            },
            {
              pluginId: "brave",
              installedVersion: "2026.9.1-beta.2",
              gatewayVersion: "2026.9.4",
              source: "npm",
              packageName: "@openclaw/brave-plugin",
              spec: "@openclaw/brave-plugin@2026.9.1-beta.2",
              targetResolution: {
                status: "unresolved",
                packageName: "@openclaw/brave-plugin",
                requestedTarget: "2026.9.4",
                error: "npm registry did not resolve @openclaw/brave-plugin@2026.9.4: HTTP 404",
              },
            },
          ],
        },
      },
      { json: false, deep: true },
    );

    expectMockLineContains(runtime.error, "Plugin repair target resolution failed");
    expectMockLineContains(runtime.log, formatCliCommand("openclaw plugins update whatsapp"));
    const combinedOutput = [output(), output(runtime.error)].join("\n");
    expect(combinedOutput).not.toContain("openclaw gateway stop");
    expect(combinedOutput).not.toContain("openclaw gateway start");
  });
  it("reports an admitted probe timeout as event-loop saturation instead of failed connectivity", () => {
    printDaemonStatus(
      {
        service: runningService,
        rpc: {
          ok: false,
          kind: "read",
          gatewayReached: true,
          timedOut: true,
          error: "gateway timeout after 5000ms",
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
        health: { healthy: true, staleGatewayPids: [] },
      },
      { json: false, deep: true },
    );

    const errors = output(runtime.error);
    const logs = output();
    expect(errors).toContain("Read check: timed out under event-loop load");
    expect(errors).toContain("Gateway event loop: degraded max=5100ms p99=5079ms util=1 cpu=0.94");
    expect(logs).toContain("Gateway accepted the connection");
    expect(errors).not.toContain("Connectivity check: failed");
    expect(logs).not.toContain("not a warm-up delay");
  });
  it("does not recommend reinstalling an overridden launcher for a reachable newer Gateway", () => {
    const status = {
      cli: { version: "2026.11.1" },
      gateway: { ...gateway, version: "2026.11.2" },
      service: {
        command: {
          programArguments: ["node", "/service/dist/index.js", "gateway"],
          managedOverrides: { launcher: "command" },
        },
      },
    } satisfies StatusFixture;
    for (const [platform, lookupCommand] of [
      ["linux", "which openclaw"],
      ["win32", "where.exe openclaw"],
    ] as const) {
      runtime.error.mockClear();
      withMockedPlatform(platform, () => printDaemonStatus(status));
      const errors = output(runtime.error);
      expect(errors).toContain("running Gateway is version 2026.11.2");
      expect(errors).not.toContain("or reinstall the Gateway service");
      expect(errors).toContain("CLI matching the running Gateway");
      expect(errors).toContain(
        `Check \`openclaw --version\`, \`${lookupCommand}\`, and \`openclaw gateway status --deep\`; use the CLI matching the running Gateway before repairing shared config or plugins.`,
      );
    }
  });
  it("does not warn about the service install when it matches the CLI version", () => {
    printDaemonStatus({
      cli: { version: "2026.6.35", entrypoint: "/home/ops/.local/bin/openclaw" },
      service: {
        layout: {
          execStart:
            "/usr/bin/node /home/ops/.local/lib/node_modules/openclaw/dist/index.js gateway",
          packageRoot: "/home/ops/.local/lib/node_modules/openclaw",
          packageVersion: "2026.6.35",
        },
      },
    });
    expectMockLineContains(runtime.log, "Gateway service version: 2026.6.35");
    expect(output(runtime.error)).not.toContain("installed Gateway service is version");
  });
  it("prints recorded crashes even when the successor is running", () => {
    const crash: GatewayCrashRecord = {
      bootId: "previous-run",
      pid: 42,
      startedAtMs: 1_000,
      detectedAtMs: 3_000,
      signal: "SIGSEGV",
      version: "2026.11.6",
    };
    printDaemonStatus({ service: runningService, gateway: { ...gateway, recentCrashes: [crash] } });
    expect(output(runtime.error)).toContain("Previous Gateway run ended unexpectedly");
    expect(output(runtime.error)).toContain("SIGSEGV");
    expect(output(runtime.error)).toContain("2026.11.6");
    printDaemonStatus(
      { service: runningService, gateway: { ...gateway, recentCrashes: [crash] } },
      { json: true },
    );
    expect(runtime.writeJson).toHaveBeenCalledWith(
      expect.objectContaining({ gateway: expect.objectContaining({ recentCrashes: [crash] }) }),
    );
  });
});
