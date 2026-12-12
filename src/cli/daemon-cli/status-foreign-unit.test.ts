import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { SystemdServiceReadTarget } from "../../daemon/service-types.js";
import {
  createMockGatewayService,
  mockSystemAccountHome,
} from "../../daemon/service.test-helpers.js";
import { captureEnv, deleteTestEnvValue, setTestEnvValue } from "../../test-utils/env.js";

const SERVICE_PORT = 29171;
const CALLER_PORT = 29172;
const CALLER_TOKEN = "test-token-own";
const UNIT = "openclaw-gateway.service";
const dirs = useAutoCleanupTempDirTracker(afterEach);
const target: SystemdServiceReadTarget = { scope: "system", unitName: UNIT, unitPath: "" };
const statusProbes: Array<{ host: string; port: number; hasCallerToken: boolean }> = [];
const healthPorts: number[] = [];
const systemBus = vi.hoisted(() =>
  vi.fn<typeof import("../../daemon/systemd-exec.js").execBusctlSystem>(),
);

vi.mock("../../daemon/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../daemon/service.js")>()),
  resolveGatewayService: vi.fn(),
}));

// mock-isolation: The service audit reads host unit files that this fixture does not provide.
vi.mock("../../daemon/service-audit.js", async (importOriginal) => ({
  reportableDefinitionError: (
    await importOriginal<typeof import("../../daemon/service-audit.js")>()
  ).reportableDefinitionError,
  auditGatewayServiceConfig: async () => ({ ok: true, issues: [] }),
}));

vi.mock("../../daemon/systemd-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../daemon/systemd-scope.js")>()),
  findSystemdGatewayInstallation: async () => ({ kind: "system", system: target }),
  findInstalledSystemdGatewayScope: async () => target,
}));

vi.mock("../../daemon/systemd-exec.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../daemon/systemd-exec.js")>()),
  execBusctlSystem: systemBus,
  execBusctlUser: async () => {
    throw new Error("unexpected user manager query");
  },
}));

// mock-isolation: Port diagnostics must never touch a host listener.
vi.mock("../../infra/ports-inspect.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../infra/ports-inspect.js")>();
  const free = (port: number) => ({
    port,
    status: "free" as const,
    listeners: [],
    hints: [],
    errors: [],
  });
  return {
    ...original,
    inspectPortUsage: async (port: number) => free(port),
    inspectPortUsages: async (ports: readonly number[]) =>
      new Map(ports.map((port) => [port, free(port)])),
  };
});

// mock-isolation: The test records the probe target and credential instead of opening a socket.
vi.mock("./probe.js", () => ({
  probeGatewayStatus: async ({
    url,
    token,
  }: Parameters<typeof import("./probe.js").probeGatewayStatus>[0]) => {
    const endpoint = new URL(url);
    statusProbes.push({
      host: endpoint.hostname,
      port: Number(endpoint.port),
      hasCallerToken: token === CALLER_TOKEN,
    });
    return { ok: false, error: "fixture probe failure" };
  },
}));

// mock-isolation: The test records the restart-health port instead of inspecting host listeners.
vi.mock("./restart-health.js", () => ({
  inspectGatewayRestart: async ({
    port,
  }: Parameters<typeof import("./restart-health.js").inspectGatewayRestart>[0]) => {
    healthPorts.push(port);
    return { healthy: false, staleGatewayPids: [] };
  },
}));

const property = (type: string, data: unknown) => JSON.stringify({ type, data });

async function mockSystemManager(serviceUser: string, home: string, programArguments: string[]) {
  const { nativeExit } = await import("../../daemon/systemd-exec.test-support.js");
  const properties: Record<string, string> = {
    FragmentPath: property("s", target.unitPath),
    DropInPaths: property("as", []),
    NeedDaemonReload: property("b", false),
    LoadState: property("s", "loaded"),
    UnitFileState: property("s", "enabled"),
    ActiveState: property("s", "active"),
    CanStart: property("b", true),
    RefuseManualStart: property("b", false),
    ExecStart: property("a(sasbttttuii)", [
      [programArguments[0], programArguments, false, 0, 0, 0, 0, 0, 0, 0],
    ]),
    WorkingDirectory: property("s", home),
    Environment: property("as", [`HOME=${home}`]),
    EnvironmentFiles: property("a(sb)", []),
    UnsetEnvironment: property("as", []),
    User: property("s", serviceUser),
  };
  systemBus.mockImplementation(async (args) => {
    if (args.includes("GetNameOwner")) {
      return nativeExit(property("s", [":1.42"]));
    }
    if (args.includes("GetConnectionUnixUser")) {
      return nativeExit(property("u", [0]));
    }
    if (args.includes("GetUnit") || args.includes("LoadUnit")) {
      expect(args.at(-1)).toBe(UNIT);
      return nativeExit(property("o", ["/org/freedesktop/systemd1/unit/openclaw_2egateway"]));
    }
    const index = args.findIndex((arg) => /\.(Unit|Service)$/.test(arg));
    if (index < 0) {
      throw new Error("unexpected system manager query");
    }
    expect(args).toContain(":1.42");
    return nativeExit(
      args
        .slice(index + 1)
        .map((name) => properties[name])
        .join("\n"),
    );
  });
}

const clearedEnv = [
  "OPENCLAW_HOME",
  "OPENCLAW_PROFILE",
  "OPENCLAW_SYSTEMD_UNIT",
  "OPENCLAW_SERVICE_KIND",
  "OPENCLAW_SUPERVISOR_MODE",
  "OPENCLAW_GATEWAY_PASSWORD",
  "OPENCLAW_GATEWAY_URL",
  "OPENCLAW_LOG_FILE",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
];

it.skipIf(process.platform !== "linux").each([
  { name: "another account in the default context", foreign: true, profile: undefined },
  { name: "the same account in the default context", foreign: false, profile: undefined },
  { name: "the same account outside the native profile context", foreign: false, profile: "alt" },
])(
  "selects the status target for $name",
  async ({ foreign, profile }) => {
    const home = dirs.make("openclaw-status-");
    const state = path.join(home, ".openclaw");
    const configPath = path.join(state, "openclaw.json");
    const env = captureEnv([
      ...clearedEnv,
      "HOME",
      "USERPROFILE",
      "OPENCLAW_STATE_DIR",
      "OPENCLAW_CONFIG_PATH",
      "OPENCLAW_GATEWAY_PORT",
      "OPENCLAW_GATEWAY_TOKEN",
    ]);
    onTestFinished(() => {
      env.restore();
      vi.restoreAllMocks();
    });
    statusProbes.length = 0;
    healthPorts.length = 0;
    systemBus.mockReset();
    for (const key of clearedEnv) {
      deleteTestEnvValue(key);
    }
    setTestEnvValue("HOME", home);
    setTestEnvValue("USERPROFILE", home);
    setTestEnvValue("OPENCLAW_STATE_DIR", state);
    setTestEnvValue("OPENCLAW_CONFIG_PATH", configPath);
    setTestEnvValue("OPENCLAW_GATEWAY_PORT", String(CALLER_PORT));
    setTestEnvValue("OPENCLAW_GATEWAY_TOKEN", CALLER_TOKEN);
    mockSystemAccountHome();
    // The reader exempts root, so pin a complete non-root account instead of the runner's own.
    vi.spyOn(os, "userInfo").mockReturnValue({
      username: "test-caller",
      uid: 2001,
      gid: 2001,
      homedir: home,
      shell: "/bin/sh",
    });
    if (profile) {
      setTestEnvValue("OPENCLAW_PROFILE", profile);
    }
    const { isDefaultInstallIdentity } = await import("../../config/paths.js");
    expect(isDefaultInstallIdentity()).toBe(profile === undefined);

    const caller = os.userInfo().username;
    const serviceUser = foreign ? `${caller}-other` : caller;
    const programArguments = [
      "/usr/bin/node",
      path.join(home, "dist", "index.js"),
      "gateway",
      "--port",
      String(SERVICE_PORT),
    ];
    target.unitPath = path.join(home, UNIT);
    await fs.writeFile(
      target.unitPath,
      `[Service]\nUser=${serviceUser}\nExecStart=${programArguments.join(" ")}\n`,
    );
    await mockSystemManager(serviceUser, home, programArguments);
    const { resolveGatewayService } = await import("../../daemon/service.js");
    const { readSystemdServiceExecStart } = await import("../../daemon/systemd.js");
    vi.mocked(resolveGatewayService).mockReturnValue(
      createMockGatewayService({
        label: "systemd",
        isLoaded: async () => true,
        readCommand: readSystemdServiceExecStart,
        readRuntime: async () => ({ status: "running", systemd: { scope: "system", unit: UNIT } }),
      }),
    );

    const { gatherDaemonStatus } = await import("./status.gather.js");
    const status = await gatherDaemonStatus({ rpc: { json: true }, probe: true });
    expect(status.service).toMatchObject({
      loaded: true,
      command: { programArguments, sourcePath: target.unitPath },
      runtime: { systemd: { scope: "system", unit: UNIT } },
    });
    expect(status.config?.cli.path).toBe(configPath);

    if (!foreign && !profile) {
      expect.soft(status.service.targetRole).toBe("target");
      expect.soft(status.gateway).toMatchObject({ port: SERVICE_PORT, portSource: "service args" });
      expect
        .soft(statusProbes)
        .toEqual([{ host: "127.0.0.1", port: SERVICE_PORT, hasCallerToken: true }]);
      expect.soft(healthPorts).toEqual([SERVICE_PORT]);
      return;
    }

    expect.soft(status.service.targetRole).toBe("diagnostic-only");
    expect.soft(status.gateway).toMatchObject({ port: CALLER_PORT, portSource: "env/config" });
    expect.soft(statusProbes.filter(({ port }) => port === SERVICE_PORT)).toEqual([]);
    expect.soft(healthPorts).toEqual([]);
  },
  15_000,
);
