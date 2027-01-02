import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Command } from "commander";
import type { DaemonRuntimePinSnapshot } from "../../daemon/runtime-pin-types.js";
import { resolveNodeGatewayOptions } from "./gateway-options.js";
const pinSnapshotMock = vi.hoisted(() =>
  vi.fn<() => DaemonRuntimePinSnapshot>(() => ({ revision: "empty", stored: false })),
);
const pinMigrationMock = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../../daemon/runtime-pin-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../daemon/runtime-pin-state.js")>()),
  withDaemonRuntimePinMigration: async <T>(_env: NodeJS.ProcessEnv, run: () => T) => {
    await pinMigrationMock();
    return run();
  },
  readDaemonRuntimePinForInstall: pinSnapshotMock,
}));
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { resolveNodeStartupTlsEnvironment } from "../../bootstrap/node-startup-env.js";
import type { GatewayServiceRuntime } from "../../daemon/service-runtime.js";
import type {
  GatewayServiceCommandConfig,
  GatewayServiceInstallArgs,
} from "../../daemon/service-types.js";
import { distroboxTestEnv, setHostUserRuntime } from "../../test-utils/container-host-fs.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { restoreMocksAndEnvs } from "../../test-utils/mock-cleanup.js";
import { quoteCliArg } from "../quote-cli-arg.js";
import {
  findNodeServiceConfigMismatch,
  runNodeDaemonInstall,
  runNodeDaemonLifecycle,
  runNodeDaemonStatus,
} from "./daemon.js";

const TLS_FINGERPRINT = "ab".repeat(32);
const runtimePath = (runtime: "node" | "bun") =>
  path.join(
    path.dirname(process.execPath),
    process.platform === "win32" ? `${runtime}.exe` : runtime,
  );
const NODE_RUNTIME_PATH = runtimePath("node");

const mocks = vi.hoisted(() => {
  const service = {
    label: "Node service",
    loadedText: "loaded",
    notLoadedText: "not loaded",
    install: vi.fn<(args: GatewayServiceInstallArgs) => Promise<void>>(),
    isLoaded: vi.fn<() => Promise<boolean>>(),
    readCommand: vi.fn<() => Promise<GatewayServiceCommandConfig | null>>(),
    readRuntime: vi.fn<() => Promise<GatewayServiceRuntime>>(),
  };
  return {
    runtime: {
      log: vi.fn<(line: string) => void>(),
      error: vi.fn<(line: string) => void>(),
      writeJson: vi.fn(),
      exit: vi.fn(),
    },
    service,
    emitNodeRuntimeWarning:
      vi.fn<
        typeof import("../../commands/daemon-install-runtime-warning.js").emitNodeRuntimeWarning
      >(),
    loadNodeHostConfig: vi.fn(),
    gatewayTlsEnabled: false,
    isSystemdUserServiceAvailable: vi.fn<() => Promise<boolean>>(),
    resolveSystemdUserServiceAccount:
      vi.fn<typeof import("../../daemon/systemd.js").resolveSystemdUserServiceAccount>(),
    readSystemdUserLingerStatus:
      vi.fn<typeof import("../../daemon/systemd.js").readSystemdUserLingerStatus>(),
    runServiceRestart: vi.fn(),
    runServiceStart: vi.fn(),
    runServiceStop: vi.fn(),
    runServiceUninstall: vi.fn(),
    runExec: vi.fn(),
  };
});

vi.mock("../../process/exec.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../process/exec.js")>()),
  runExec: mocks.runExec,
}));
vi.mock("../../runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime.js")>()),
  defaultRuntime: mocks.runtime,
}));
vi.mock("../../daemon/node-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../daemon/node-service.js")>()),
  resolveNodeService: () => mocks.service,
}));
vi.mock("../../commands/daemon-install-runtime-warning.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../commands/daemon-install-runtime-warning.js")>()),
  emitNodeRuntimeWarning: mocks.emitNodeRuntimeWarning,
}));
vi.mock("node:fs", async (importOriginal) =>
  (await import("../../test-utils/container-host-fs.js")).withHostUserRuntime(
    await importOriginal<typeof import("node:fs")>(),
  ),
);
vi.mock("../../daemon/systemd-user-transport.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../daemon/systemd-user-transport.js")>()),
  resolveSystemdUserTransport: (await import("../../test-utils/container-host-fs.js"))
    .selectTestTransport,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    default: {
      ...actual,
      access: async () => {},
      stat: async () => ({ isFile: () => true }),
      realpath: async (value: string) => value,
    },
  };
});
vi.mock("../../infra/device-identity-async.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/device-identity-async.js")>()),
  loadDeviceIdentityIfPresentAsync: async () => null,
}));
vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  captureRuntimeConfigAsyncReader: () => async () => ({
    gateway: { tls: { enabled: mocks.gatewayTlsEnabled } },
  }),
}));
vi.mock("../../node-host/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../node-host/config.js")>()),
  loadNodeHostConfig: mocks.loadNodeHostConfig,
}));
vi.mock("../daemon-cli/lifecycle-core.js", () => ({
  runServiceRestart: mocks.runServiceRestart,
  runServiceStart: mocks.runServiceStart,
  runServiceStop: mocks.runServiceStop,
  runServiceUninstall: mocks.runServiceUninstall,
}));
vi.mock("../../daemon/systemd.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../daemon/systemd.js")>()),
  isSystemdUserServiceAvailable: mocks.isSystemdUserServiceAvailable,
  resolveSystemdUserServiceAccount: mocks.resolveSystemdUserServiceAccount,
  readSystemdUserLingerStatus: mocks.readSystemdUserLingerStatus,
}));

const installedCommand = () => installedPlan().programArguments;
const launcherDirs = useAutoCleanupTempDirTracker(afterEach);

function installedPlan() {
  expect(mocks.service.install).toHaveBeenCalledOnce();
  expect(mocks.runtime.error).not.toHaveBeenCalled();
  return mocks.service.install.mock.calls[0]![0];
}

const useLinuxPlatform = () => vi.spyOn(process, "platform", "get").mockReturnValue("linux");

function runtimeProbe(bunVersion: string | null) {
  return {
    stdout: JSON.stringify({
      nodeVersion: "26.12.1",
      bunVersion,
      sqliteVersion: "3.53.4",
      sqliteProbe: { available: true, version: "3.53.4", text: true, blob: true, json: true },
    }),
    stderr: "",
  };
}

function runtimePin(executable: string): DaemonRuntimePinSnapshot {
  return { revision: "prior", stored: true, pin: { runtime: "node", path: executable } };
}

function expectJson(payload: object) {
  expect(mocks.runtime.writeJson).toHaveBeenCalledWith(expect.objectContaining(payload));
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.gatewayTlsEnabled = false;
  pinSnapshotMock.mockReturnValue({ revision: "empty", stored: false });
});

afterEach(restoreMocksAndEnvs);

describe("runNodeDaemonInstall", () => {
  const originalArgv = process.argv;
  afterEach(() => {
    process.argv = originalArgv;
  });
  beforeEach(() => {
    pinMigrationMock.mockResolvedValue(undefined);
    vi.stubEnv("OPENCLAW_NIX_MODE", undefined);
    vi.stubEnv("OPENCLAW_WRAPPER", undefined);
    mocks.runExec.mockImplementation(async (executable: string) =>
      runtimeProbe(/(?:^|[/\\])bun(?:\.exe)?$/i.test(executable) ? "1.4.4" : null),
    );
    mocks.service.readCommand.mockResolvedValue(null);
    mocks.service.install.mockResolvedValue(undefined);
    mocks.service.isLoaded.mockImplementation(
      async () => mocks.service.install.mock.calls.length > 0,
    );
    mocks.emitNodeRuntimeWarning.mockResolvedValue(undefined);
    process.argv = [process.execPath, "/opt/openclaw/dist/index.js"];
    mocks.loadNodeHostConfig.mockResolvedValue({
      gateway: {
        host: "saved-gateway.local",
        port: 18789,
        contextPath: "/saved",
        tls: true,
        tlsFingerprint: TLS_FINGERPRINT,
      },
      commands: ["fixture.read"],
    });
    mocks.isSystemdUserServiceAvailable.mockResolvedValue(true);
    mocks.resolveSystemdUserServiceAccount.mockResolvedValue("pi");
    mocks.readSystemdUserLingerStatus.mockResolvedValue({ user: "pi", linger: "no" });
  });

  describe("inside a distrobox container", () => {
    beforeEach(() => {
      useLinuxPlatform();
      setHostUserRuntime("shared");
      for (const [key, value] of Object.entries(distroboxTestEnv)) {
        vi.stubEnv(key, value);
      }
    });

    afterEach(() => {
      setHostUserRuntime("absent");
    });

    it("refuses a new node service before writing it", async () => {
      await runNodeDaemonInstall({});

      expect(mocks.runtime.error).toHaveBeenCalledWith(
        expect.stringContaining(
          'Node install blocked: OpenClaw is running inside the distrobox container "dev-box"',
        ),
      );
      expect(pinMigrationMock).not.toHaveBeenCalled();
      expect(mocks.service.install).not.toHaveBeenCalled();
    });

    it("names the container refusal in JSON output", async () => {
      await runNodeDaemonInstall({ json: true });

      expectJson({ ok: false, result: "container-shares-host-manager" });
      expect(mocks.runtime.exit).toHaveBeenCalledWith(1);
      expect(mocks.service.install).not.toHaveBeenCalled();
    });

    it.each([
      ["a wrapper starts it", { OPENCLAW_WRAPPER: "/home/test/.local/bin/openclaw-dev-box" }, null],
      ["the service already exists", {}, { programArguments: ["/opt/node", "node", "run"] }],
    ])("installs when %s", async (_case, env, existing) => {
      for (const [key, value] of Object.entries(env)) {
        vi.stubEnv(key, value);
      }
      mocks.service.readCommand.mockResolvedValue(existing);

      await runNodeDaemonInstall({ force: true });

      expect(installedCommand().length).toBeGreaterThan(0);
    });
  });

  it.each([
    { recorded: "node", runtime: undefined, probe: "supported" },
    { recorded: "bun", runtime: undefined, probe: "supported" },
    { recorded: "bun", runtime: "node", probe: "supported" },
    { recorded: "bun", runtime: "bun", probe: "supported" },
    { recorded: "bun", runtime: undefined, probe: "unsupported" },
  ] as const)(
    "reinstalls recorded $recorded ($probe) with runtime=$runtime without a pin",
    async ({ recorded, runtime, probe }) => {
      const recordedPath = `/opt/recorded/bin/${recorded}`;
      if (probe === "unsupported") {
        mocks.runExec.mockImplementation(async (executable: string) =>
          runtimeProbe(executable === recordedPath ? "1.3.0" : null),
        );
      }
      mocks.service.isLoaded.mockResolvedValue(true);
      mocks.service.readCommand.mockResolvedValue({ programArguments: [recordedPath] });
      await runNodeDaemonInstall({ force: true, runtime });
      const retained = runtime === undefined && probe === "supported";
      const command = installedCommand();
      if (retained) {
        expect(command[0]).toBe(recordedPath);
      } else {
        expect(command[0]).not.toBe(recordedPath);
        expect(command[0]).toMatch(runtime === "bun" ? /bun(?:\.exe)?$/ : /node(?:\.exe)?$/);
      }
      expect(installedPlan().runtimePinUpdate).toEqual({
        expected: { revision: "empty", stored: false },
        pin: undefined,
      });
    },
  );

  it.each(["preserve", "replace", "reset"] as const)(
    "handles a runtime pin during %s node reinstall",
    async (mode) => {
      const runtime = mode === "replace" ? "bun" : "node";
      const pin = runtimePath(runtime);
      const snapshot = runtimePin(mode === "preserve" ? pin : "/removed/node");
      mocks.service.isLoaded.mockResolvedValueOnce(false).mockResolvedValue(true);
      pinSnapshotMock.mockReturnValue(snapshot);
      await runNodeDaemonInstall({
        force: true,
        ...(mode === "replace" ? { runtime, runtimePath: pin } : {}),
        ...(mode === "reset" ? { runtime: "node" } : {}),
      });
      if (mode === "reset") {
        expect(installedCommand()[0]).not.toBe("/removed/node");
        expect(installedCommand()[0]).toMatch(/node(?:\.exe)?$/);
      } else {
        expect(installedCommand()[0]).toBe(pin);
      }
      expect(installedPlan().runtimePinUpdate).toEqual({
        expected: runtimePin(mode === "preserve" ? pin : "/removed/node"),
        pin: mode === "reset" ? undefined : { runtime, path: pin },
      });
      if (mode !== "reset" && process.platform !== "win32") {
        expect(installedPlan().environment?.PATH?.split(":")[0]).toBe(path.dirname(pin));
      }
    },
  );

  it.each([
    [undefined, "/managed/wrapper"],
    ["", "/managed/wrapper"],
    ["/invoked/wrapper", "/managed/wrapper"],
    ["./relative/wrapper", undefined],
    [undefined, undefined],
  ])("selects wrapper %s with managed wrapper %s", async (wrapper, managed) => {
    vi.stubEnv("OPENCLAW_WRAPPER", wrapper);
    mocks.loadNodeHostConfig.mockResolvedValue(null);
    mocks.gatewayTlsEnabled = true;
    mocks.service.isLoaded.mockResolvedValue(true);
    mocks.service.readCommand.mockResolvedValue({
      programArguments: ["/override/wrapper", "node", "run"],
      environment: { OPENCLAW_WRAPPER: "/override/wrapper" },
      managedDefinition: {
        programArguments: [managed ?? "node", "node", "run"],
        environment: managed ? { OPENCLAW_WRAPPER: managed } : {},
      },
    });
    if (managed) {
      pinSnapshotMock.mockReturnValue(runtimePin(NODE_RUNTIME_PATH));
    }
    await runNodeDaemonInstall({ force: true });
    const selected = wrapper ?? managed;
    if (selected === undefined) {
      expect(installedCommand()[0]).not.toBe("/override/wrapper");
    } else {
      expect(installedCommand()[0]).toBe(
        selected === "" ? NODE_RUNTIME_PATH : path.resolve(selected),
      );
    }
    expect(installedCommand()).toContain(selected ? "--no-tls" : "--tls");
    expect(installedPlan().env.OPENCLAW_WRAPPER).toBe(selected);
    expect(installedPlan().environment?.OPENCLAW_WRAPPER).toBe(
      selected ? path.resolve(selected) : undefined,
    );
  });

  const directLaunch = [process.execPath, "/opt/openclaw/dist/index.js", "node", "run"];
  const wrapperLaunch = () => [
    path.join(launcherDirs.make("openclaw-node-launcher-"), "openclaw"),
    "node",
    "run",
  ];
  const relativeService = (
    base?: string,
    effective: string | null = base ?? null,
    launcher?: "working-directory",
  ) => {
    const definition = {
      programArguments: directLaunch,
      environment: { OPENCLAW_CONFIG_PATH: "./node.json" },
      workingDirectory: base && path.resolve(base),
    };
    return {
      ...definition,
      workingDirectory: effective ? path.resolve(effective) : undefined,
      managedDefinition: definition,
      ...(launcher ? { managedOverrides: { launcher } } : {}),
    };
  };

  it.each([
    [undefined, path.resolve("node.json")],
    ["/opt/wrap/openclaw-node", "./node.json"],
  ])("saves the config path for a new service with wrapper %s", async (wrapper, expected) => {
    vi.stubEnv("OPENCLAW_WRAPPER", wrapper);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", "./node.json");
    await runNodeDaemonInstall({ force: true });
    expect(installedPlan().environment?.OPENCLAW_CONFIG_PATH).toBe(expected);
  });

  function useRelativeDotEnvConfig() {
    const stateDir = launcherDirs.make("openclaw-node-dotenv-");
    writeFileSync(path.join(stateDir, ".env"), "OPENCLAW_CONFIG_PATH=./node.json\n");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", "./node.json");
    return stateDir;
  }

  it("keeps the absolute path in the managed env file over a relative path in .env", async () => {
    const stateDir = useRelativeDotEnvConfig();
    const config = path.resolve("node.json");
    mocks.service.isLoaded.mockResolvedValue(true);
    mocks.service.readCommand.mockResolvedValue({
      programArguments: directLaunch,
      environment: { OPENCLAW_STATE_DIR: stateDir, OPENCLAW_CONFIG_PATH: config },
      environmentValueSources: { OPENCLAW_CONFIG_PATH: "file" },
    });
    await runNodeDaemonInstall({ force: true });
    const plan = installedPlan();
    expect(plan.environment?.OPENCLAW_CONFIG_PATH).toBe(config);
    expect(plan.environmentValueSources?.OPENCLAW_CONFIG_PATH).toBe("file");
    expect(plan.env.OPENCLAW_CONFIG_PATH).toBe("./node.json");
  });

  it("keeps the relative config path supplied by the state directory's .env", async () => {
    useRelativeDotEnvConfig();
    await runNodeDaemonInstall({ force: true });
    expect(installedPlan().environment?.OPENCLAW_CONFIG_PATH).toBe("./node.json");
  });

  it.each([undefined, "/opt/wrap/openclaw-node"])(
    "leaves a config path from the state directory's .env out of the update command (wrapper: %s)",
    async (wrapper) => {
      useRelativeDotEnvConfig();
      vi.stubEnv("OPENCLAW_WRAPPER", wrapper);
      await runNodeDaemonInstall({ force: true });
      installedPlan();
      const output = mocks.runtime.log.mock.calls.join("\n");
      expect(output).toContain("Update this node: ");
      expect(output).not.toContain("OPENCLAW_CONFIG_PATH");
    },
  );

  it("restores the PowerShell config path even if the node update fails", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const config = path.resolve("custom", "node.json");
    vi.stubEnv("OPENCLAW_CONFIG_PATH", config);
    await runNodeDaemonInstall({ force: true });
    installedPlan();
    expect(mocks.runtime.log.mock.calls.join("\n")).toContain(
      `Update this node: & { $previous=$env:OPENCLAW_CONFIG_PATH; try { $env:OPENCLAW_CONFIG_PATH='${config}'; npx -y openclaw@latest node install --force } finally { $env:OPENCLAW_CONFIG_PATH=$previous } }`,
    );
  });

  it("prints a default config path that overrides the state directory's .env", async () => {
    const stateDir = launcherDirs.make("openclaw-node-dotenv-");
    writeFileSync(path.join(stateDir, ".env"), "OPENCLAW_CONFIG_PATH=/srv/node/openclaw.json\n");
    const defaultConfig = path.join(stateDir, "openclaw.json");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", defaultConfig);
    await runNodeDaemonInstall({ force: true });
    installedPlan();
    expect(mocks.runtime.log.mock.calls.join("\n")).toContain(
      `OPENCLAW_CONFIG_PATH=${quoteCliArg(defaultConfig)} npx -y openclaw@latest node install --force`,
    );
  });

  it("leaves a state directory mismatch to node install before connect pairs", async () => {
    vi.stubEnv("OPENCLAW_STATE_DIR", undefined);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", undefined);
    mocks.service.readCommand.mockResolvedValue({
      programArguments: directLaunch,
      environment: { OPENCLAW_STATE_DIR: path.resolve("/srv/oc") },
    });
    await expect(findNodeServiceConfigMismatch()).resolves.toBeUndefined();
  });

  it.each([true, false])(
    "names the service config file in the pairing tip (working directory confirmed: %s)",
    async (namesConfig) => {
      const workingDirectory = namesConfig
        ? launcherDirs.make("openclaw-node-working-")
        : undefined;
      vi.stubEnv("OPENCLAW_STATE_DIR", undefined);
      vi.stubEnv("OPENCLAW_CONFIG_PATH", undefined);
      const stateDir = path.join(path.parse(process.cwd()).root, "srv", "node-state");
      const environment = {
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_CONFIG_PATH: "./node.json",
      };
      const definition = { programArguments: directLaunch, environment, workingDirectory };
      mocks.service.isLoaded.mockResolvedValue(true);
      mocks.service.readCommand.mockResolvedValue({
        ...definition,
        managedDefinition: definition,
      });
      await runNodeDaemonInstall({ force: true });
      expect(mocks.service.install).not.toHaveBeenCalled();
      const output = [...mocks.runtime.error.mock.calls, ...mocks.runtime.log.mock.calls].join(
        "\n",
      );
      expect(output).not.toContain(path.resolve("node.json"));
      if (namesConfig && workingDirectory) {
        expect(output).toContain(
          `To keep the current pairing, reinstall the node with OPENCLAW_STATE_DIR=${quoteCliArg(stateDir)} set`,
        );
        expect(output).toContain(
          `OPENCLAW_CONFIG_PATH=${quoteCliArg(path.join(realpathSync(workingDirectory), "node.json"))} set`,
        );
      } else {
        expect(output).not.toContain("OPENCLAW_CONFIG_PATH=");
        expect(output).toContain(
          `first verify the config file the service reads, then reinstall the node with OPENCLAW_STATE_DIR=${quoteCliArg(stateDir)} set and OPENCLAW_CONFIG_PATH set to that verified absolute path`,
        );
        expect(output).toContain("Do not reinstall with the state settings alone");
      }
    },
  );

  it("resolves a literal ~node.json config from the service working directory in the pairing tip", async () => {
    const workingDirectory = launcherDirs.make("openclaw-node-working-");
    const stateDir = path.join(path.parse(process.cwd()).root, "srv", "node-state");
    vi.stubEnv("OPENCLAW_STATE_DIR", undefined);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", undefined);
    const definition = {
      programArguments: directLaunch,
      environment: { OPENCLAW_STATE_DIR: stateDir, OPENCLAW_CONFIG_PATH: "~node.json" },
      workingDirectory,
    };
    mocks.service.isLoaded.mockResolvedValue(true);
    mocks.service.readCommand.mockResolvedValue({
      ...definition,
      managedDefinition: definition,
    });
    await runNodeDaemonInstall({ force: true });
    expect(mocks.service.install).not.toHaveBeenCalled();
    const output = [...mocks.runtime.error.mock.calls, ...mocks.runtime.log.mock.calls].join("\n");
    expect(output).toContain(
      `OPENCLAW_CONFIG_PATH=${quoteCliArg(path.join(realpathSync(workingDirectory), "~node.json"))} set`,
    );
    expect(output).not.toContain(path.resolve("~node.json"));
  });

  it.each([true, false])(
    "names the default config in the pairing tip when the state .env selects another file (selects service file: %s)",
    async (envSelectsServiceFile) => {
      const stateDir = launcherDirs.make("openclaw-node-state-");
      const serviceConfig = path.join(realpathSync(stateDir), "openclaw.json");
      writeFileSync(
        path.join(stateDir, ".env"),
        `OPENCLAW_CONFIG_PATH=${envSelectsServiceFile ? serviceConfig : "/srv/node/other.json"}\n`,
      );
      vi.stubEnv("OPENCLAW_STATE_DIR", undefined);
      vi.stubEnv("OPENCLAW_CONFIG_PATH", undefined);
      const definition = {
        programArguments: directLaunch,
        environment: { OPENCLAW_STATE_DIR: stateDir, OPENCLAW_CONFIG_PATH: "./openclaw.json" },
        workingDirectory: stateDir,
      };
      mocks.service.isLoaded.mockResolvedValue(true);
      mocks.service.readCommand.mockResolvedValue({
        ...definition,
        managedDefinition: definition,
      });
      await runNodeDaemonInstall({ force: true });
      expect(mocks.service.install).not.toHaveBeenCalled();
      const output = [...mocks.runtime.error.mock.calls, ...mocks.runtime.log.mock.calls].join(
        "\n",
      );
      expect(output).toContain(`OPENCLAW_STATE_DIR=${quoteCliArg(stateDir)} set`);
      if (envSelectsServiceFile) {
        expect(output).not.toContain("OPENCLAW_CONFIG_PATH=");
      } else {
        expect(output).toContain(`OPENCLAW_CONFIG_PATH=${quoteCliArg(serviceConfig)} set`);
      }
    },
  );

  it("names the verified config in the pairing tip when the shell exports a competing config", async () => {
    const stateDir = launcherDirs.make("openclaw-node-state-");
    const serviceConfig = path.join(realpathSync(stateDir), "openclaw.json");
    writeFileSync(path.join(stateDir, ".env"), `OPENCLAW_CONFIG_PATH=${serviceConfig}\n`);
    vi.stubEnv("OPENCLAW_STATE_DIR", undefined);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", "/srv/node/other.json");
    const definition = {
      programArguments: directLaunch,
      environment: { OPENCLAW_STATE_DIR: stateDir, OPENCLAW_CONFIG_PATH: "./openclaw.json" },
      workingDirectory: stateDir,
    };
    mocks.service.isLoaded.mockResolvedValue(true);
    mocks.service.readCommand.mockResolvedValue({
      ...definition,
      managedDefinition: definition,
    });
    await runNodeDaemonInstall({ force: true });
    expect(mocks.service.install).not.toHaveBeenCalled();
    const output = [...mocks.runtime.error.mock.calls, ...mocks.runtime.log.mock.calls].join("\n");
    expect(output).toContain(`OPENCLAW_STATE_DIR=${quoteCliArg(stateDir)} set`);
    expect(output).toContain(`OPENCLAW_CONFIG_PATH=${quoteCliArg(serviceConfig)} set`);
  });

  it("names the config in the pairing tip when this process loaded it from the shell state .env", async () => {
    const stateDir = launcherDirs.make("openclaw-node-state-");
    const serviceConfig = path.join(realpathSync(stateDir), "svc", "node.json");
    vi.stubEnv("OPENCLAW_STATE_DIR", undefined);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", serviceConfig);
    const definition = {
      programArguments: directLaunch,
      environment: {
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_CONFIG_PATH: serviceConfig,
        OPENCLAW_WRAPPER: path.join(realpathSync(stateDir), "wrapper"),
      },
    };
    mocks.service.isLoaded.mockResolvedValue(true);
    mocks.service.readCommand.mockResolvedValue({
      ...definition,
      managedDefinition: definition,
    });
    await runNodeDaemonInstall({ force: true });
    expect(mocks.service.install).not.toHaveBeenCalled();
    const output = [...mocks.runtime.error.mock.calls, ...mocks.runtime.log.mock.calls].join("\n");
    expect(output).toContain(`OPENCLAW_STATE_DIR=${quoteCliArg(stateDir)} set`);
    expect(output).toContain(`OPENCLAW_CONFIG_PATH=${quoteCliArg(serviceConfig)} set`);
  });

  it.each([true, false])(
    "treats a relative config under a saved wrapper as unverified in the pairing tip (saved: %s)",
    async (savedWrapper) => {
      vi.stubEnv("OPENCLAW_STATE_DIR", undefined);
      vi.stubEnv("OPENCLAW_CONFIG_PATH", undefined);
      const root = path.parse(process.cwd()).root;
      const workingDirectory = launcherDirs.make("openclaw-node-working-");
      const environment = {
        OPENCLAW_STATE_DIR: path.join(root, "srv", "node-state"),
        OPENCLAW_CONFIG_PATH: "./node.json",
        OPENCLAW_WRAPPER: path.join(root, "srv", "node-config", "wrapper"),
      };
      const definition = { programArguments: directLaunch, environment, workingDirectory };
      const managedDefinition = savedWrapper
        ? definition
        : {
            programArguments: directLaunch,
            environment: {
              OPENCLAW_STATE_DIR: environment.OPENCLAW_STATE_DIR,
              OPENCLAW_CONFIG_PATH: "./node.json",
            },
            workingDirectory,
          };
      mocks.service.isLoaded.mockResolvedValue(true);
      mocks.service.readCommand.mockResolvedValue({
        ...definition,
        managedDefinition,
      });
      await runNodeDaemonInstall({ force: true });
      expect(mocks.service.install).not.toHaveBeenCalled();
      const output = [...mocks.runtime.error.mock.calls, ...mocks.runtime.log.mock.calls].join(
        "\n",
      );
      if (savedWrapper) {
        expect(output).not.toContain(
          `OPENCLAW_CONFIG_PATH=${quoteCliArg(path.join(realpathSync(workingDirectory), "node.json"))}`,
        );
        expect(output).toContain("set to that verified absolute path");
      } else {
        expect(output).toContain(
          `OPENCLAW_CONFIG_PATH=${quoteCliArg(path.join(realpathSync(workingDirectory), "node.json"))} set`,
        );
        expect(output).not.toContain("set to that verified absolute path");
      }
    },
  );

  it("refuses a config mismatch when only a drop-in sets OPENCLAW_WRAPPER", async () => {
    const stateDir = launcherDirs.make("openclaw-node-state-");
    const root = path.parse(process.cwd()).root;
    const workingDirectory = launcherDirs.make("openclaw-node-working-");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", undefined);
    mocks.service.isLoaded.mockResolvedValue(true);
    mocks.service.readCommand.mockResolvedValue({
      programArguments: directLaunch,
      environment: {
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_CONFIG_PATH: "./node.json",
        OPENCLAW_WRAPPER: path.join(root, "srv", "node-config", "wrapper"),
      },
      workingDirectory,
      managedDefinition: {
        programArguments: directLaunch,
        environment: {
          OPENCLAW_STATE_DIR: stateDir,
          OPENCLAW_CONFIG_PATH: "./node.json",
        },
        workingDirectory,
      },
    });
    await runNodeDaemonInstall({ force: true });
    expect(mocks.service.install).not.toHaveBeenCalled();
    const output = [...mocks.runtime.error.mock.calls, ...mocks.runtime.log.mock.calls].join("\n");
    expect(output).toContain(
      `reads its config from ${path.join(realpathSync(workingDirectory), "node.json")}`,
    );
  });

  it("resolves a parent-relative config from the physical working directory", async () => {
    vi.stubEnv("OPENCLAW_STATE_DIR", undefined);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", undefined);
    const root = path.parse(process.cwd()).root;
    const releases = launcherDirs.make("openclaw-node-releases-");
    const physicalWorkingDirectory = path.join(releases, "r42");
    mkdirSync(physicalWorkingDirectory);
    const linkParent = launcherDirs.make("openclaw-node-current-");
    const workingDirectory = path.join(linkParent, "current");
    symlinkSync(physicalWorkingDirectory, workingDirectory);
    const stateDir = path.join(root, "srv", "node-state");
    const definition = {
      programArguments: directLaunch,
      environment: {
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_CONFIG_PATH: "../node.json",
      },
      workingDirectory,
    };
    mocks.service.isLoaded.mockResolvedValue(true);
    mocks.service.readCommand.mockResolvedValue({
      ...definition,
      managedDefinition: definition,
    });
    await runNodeDaemonInstall({ force: true });
    expect(mocks.service.install).not.toHaveBeenCalled();
    const output = [...mocks.runtime.error.mock.calls, ...mocks.runtime.log.mock.calls].join("\n");
    expect(output).toContain(
      `OPENCLAW_CONFIG_PATH=${quoteCliArg(path.join(realpathSync(releases), "node.json"))} set`,
    );
    expect(output).not.toContain(path.join(linkParent, "node.json"));
  });

  it("refuses a relative config when the service working directory is missing", async () => {
    const stateDir = launcherDirs.make("openclaw-node-state-");
    const workingDirectory = path.join(launcherDirs.make("openclaw-node-working-"), "mnt");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", undefined);
    const definition = {
      programArguments: directLaunch,
      environment: {
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_CONFIG_PATH: "./node.json",
      },
      workingDirectory,
    };
    mocks.service.isLoaded.mockResolvedValue(true);
    mocks.service.readCommand.mockResolvedValue({
      ...definition,
      managedDefinition: definition,
    });
    await runNodeDaemonInstall({ force: true });
    expect(mocks.service.install).not.toHaveBeenCalled();
    const output = [...mocks.runtime.error.mock.calls, ...mocks.runtime.log.mock.calls].join("\n");
    expect(output).toContain(`its working directory ${workingDirectory} could not be confirmed`);
    expect(output).toContain("The service was not changed.");
    expect(output).toContain("set to that verified absolute path");
    expect(output).toContain(
      `restore access to the configured working directory ${workingDirectory} before retrying`,
    );
  });

  it("keeps the saved absolute config in the pairing tip when the state .env selector is relative", async () => {
    const stateDir = launcherDirs.make("openclaw-node-state-");
    writeFileSync(path.join(stateDir, ".env"), "OPENCLAW_CONFIG_PATH=./node.json\n");
    const serviceConfig = path.resolve("node.json");
    vi.stubEnv("OPENCLAW_STATE_DIR", undefined);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", undefined);
    const definition = {
      programArguments: directLaunch,
      environment: {
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_CONFIG_PATH: serviceConfig,
        OPENCLAW_WRAPPER: path.join(realpathSync(stateDir), "wrapper"),
      },
    };
    mocks.service.isLoaded.mockResolvedValue(true);
    mocks.service.readCommand.mockResolvedValue({
      ...definition,
      managedDefinition: definition,
    });
    await runNodeDaemonInstall({ force: true });
    expect(mocks.service.install).not.toHaveBeenCalled();
    const output = [...mocks.runtime.error.mock.calls, ...mocks.runtime.log.mock.calls].join(
      "\n",
    );
    expect(output).toContain(`OPENCLAW_CONFIG_PATH=${quoteCliArg(serviceConfig)} set`);
  });

  it("names the exact verified file in the pairing tip when the working directory is missing", async () => {
    const stateDir = launcherDirs.make("openclaw-node-state-");
    const workingDirectory = path.join(launcherDirs.make("openclaw-node-working-"), "mnt");
    vi.stubEnv("OPENCLAW_STATE_DIR", undefined);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", undefined);
    const definition = {
      programArguments: directLaunch,
      environment: {
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_CONFIG_PATH: "../node.json",
      },
      workingDirectory,
    };
    mocks.service.isLoaded.mockResolvedValue(true);
    mocks.service.readCommand.mockResolvedValue({
      ...definition,
      managedDefinition: definition,
    });
    await runNodeDaemonInstall({ force: true });
    expect(mocks.service.install).not.toHaveBeenCalled();
    const output = [...mocks.runtime.error.mock.calls, ...mocks.runtime.log.mock.calls].join(
      "\n",
    );
    expect(output).toContain(
      `if it is not ${path.resolve(workingDirectory, "../node.json")}, restore access to the configured working directory ${workingDirectory} before retrying`,
    );
    expect(output).not.toContain("not under the configured working directory");
  });

  it("names the service-only settings a fresh install would drop", async () => {
    vi.stubEnv("OPENCLAW_CONFIG_PATH", undefined);
    mocks.service.isLoaded.mockResolvedValue(true);
    mocks.service.readCommand.mockResolvedValue({
      programArguments: directLaunch,
      environment: {
        OPENCLAW_CONFIG_PATH: "/srv/node/openclaw.json",
        OPENCLAW_ALLOW_INSECURE_PRIVATE_WS: "1",
        CF_ACCESS_CLIENT_ID: "installed-id",
        CF_ACCESS_CLIENT_SECRET: "installed-secret",
      },
    });
    await runNodeDaemonInstall({ force: true });
    expect(mocks.service.install).not.toHaveBeenCalled();
    const output = mocks.runtime.log.mock.calls.join("\n");
    expect(output).toContain(
      "set CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET in this shell, then run openclaw node uninstall",
    );
    expect(output).not.toMatch(/installed-id|installed-secret/u);
    expect(output).toContain("openclaw node install with OPENCLAW_ALLOW_INSECURE_PRIVATE_WS=1 set");
  });

  it("gives PowerShell and Command Prompt forms in the Windows refusal", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const config = path.resolve("Node Data", "openclaw.json");
    vi.stubEnv("OPENCLAW_CONFIG_PATH", undefined);
    mocks.service.isLoaded.mockResolvedValue(true);
    mocks.service.readCommand.mockResolvedValue({
      programArguments: [process.execPath, "/opt/openclaw/dist/index.js", "node", "run"],
      environment: { OPENCLAW_CONFIG_PATH: config },
    });
    await runNodeDaemonInstall({ force: true });
    expect(mocks.service.install).not.toHaveBeenCalled();
    const output = [...mocks.runtime.error.mock.calls, ...mocks.runtime.log.mock.calls].join("\n");
    expect(output).toContain(`$env:OPENCLAW_CONFIG_PATH = '${config}'`);
    expect(output).toContain(`set "OPENCLAW_CONFIG_PATH=${config}"`);
  });

  it.each<[string, () => { shell?: string; command: Partial<GatewayServiceCommandConfig> }]>([
    [
      "the service reaches the shell's state directory through a symlink",
      () => {
        const stateDir = launcherDirs.make("openclaw-node-state-");
        const link = path.join(launcherDirs.make("openclaw-node-link-"), "state");
        symlinkSync(stateDir, link);
        vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
        return {
          shell: "",
          command: { programArguments: directLaunch, environment: { OPENCLAW_STATE_DIR: link } },
        };
      },
    ],
    [
      "the unit names the shell's config file through a symlink",
      () => {
        const dir = launcherDirs.make("openclaw-node-config-");
        writeFileSync(path.join(dir, "live.json"), "{}");
        symlinkSync(path.join(dir, "live.json"), path.join(dir, "seed.json"));
        return {
          shell: path.join(dir, "live.json"),
          command: {
            programArguments: directLaunch,
            environment: { OPENCLAW_CONFIG_PATH: path.join(dir, "seed.json") },
          },
        };
      },
    ],
    [
      "a saved wrapper may replace the unit's config path",
      () => ({
        command: {
          environment: {
            OPENCLAW_WRAPPER: "/opt/wrap/openclaw-node",
            OPENCLAW_CONFIG_PATH: "/srv/node/seed.json",
          },
        },
      }),
    ],
    [
      "a drop-in may replace the launch line",
      () => ({
        command: {
          environment: { OPENCLAW_CONFIG_PATH: "/srv/node/seed.json" },
          managedOverrides: { launcher: "command" },
        },
      }),
    ],
    [
      "a drop-in launches a wrapper",
      () => ({
        command: {
          programArguments: wrapperLaunch(),
          managedDefinition: { programArguments: directLaunch },
        },
      }),
    ],
    ["a relative config path has no working directory", () => ({ command: relativeService() })],
    [
      "the same relative path has no confirmed service directory",
      () => ({ shell: "./node.json", command: relativeService() }),
    ],
    [
      "a drop-in clears the working directory of a relative config path",
      () => ({ command: relativeService("/srv/base", null) }),
    ],
    [
      "a drop-in moves the working directory of a relative config path",
      () => ({ command: relativeService("/srv/base", "/srv/live") }),
    ],
    [
      "drop-ins may change the working directory of a relative config path",
      () => ({ command: relativeService("/srv/base", "/srv/base", "working-directory") }),
    ],
    [
      "the service resolves its relative config path to the shell's file",
      () => ({ shell: path.resolve("/home/pi/node.json"), command: relativeService("/home/pi") }),
    ],
    [
      "the shell names the file a relative config resolves to from a missing working directory",
      () => {
        const workingDirectory = path.join(launcherDirs.make("openclaw-node-working-"), "mnt");
        return {
          shell: path.join(workingDirectory, "node.json"),
          command: relativeService(workingDirectory),
        };
      },
    ],
    [
      "the state directory's .env sets the home for a home-relative path",
      () => {
        const stateDir = launcherDirs.make("openclaw-node-dotenv-");
        const home = launcherDirs.make("openclaw-node-home-");
        writeFileSync(
          path.join(stateDir, ".env"),
          `OPENCLAW_HOME=${home}\nOPENCLAW_CONFIG_PATH=~/node.json\n`,
        );
        vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
        vi.stubEnv("OPENCLAW_HOME", home);
        return {
          shell: "~/node.json",
          command: {
            programArguments: directLaunch,
            environment: { OPENCLAW_STATE_DIR: stateDir },
          },
        };
      },
    ],
    [
      "gateway.env sets the config path",
      () => {
        const home = launcherDirs.make("openclaw-node-home-");
        mkdirSync(path.join(home, ".config", "openclaw"), { recursive: true });
        writeFileSync(
          path.join(home, ".config", "openclaw", "gateway.env"),
          "OPENCLAW_CONFIG_PATH=/srv/node/live.json\n",
        );
        vi.stubEnv("HOME", home);
        vi.stubEnv("OPENCLAW_HOME", undefined);
        vi.stubEnv("OPENCLAW_STATE_DIR", undefined);
        return {
          command: { programArguments: directLaunch, environment: { HOME: home } },
        };
      },
    ],
  ])("reinstalls with the shell's config path when %s", async (_case, setup) => {
    const { shell = "/srv/node/live.json", command } = setup();
    vi.stubEnv("OPENCLAW_CONFIG_PATH", shell || undefined);
    pinSnapshotMock.mockReturnValue(runtimePin(NODE_RUNTIME_PATH));
    mocks.service.isLoaded.mockResolvedValue(true);
    mocks.service.readCommand.mockResolvedValue({
      programArguments: directLaunch,
      environment: {},
      ...command,
    });
    await runNodeDaemonInstall({ force: true });
    expect(installedPlan().environment?.OPENCLAW_CONFIG_PATH).toBe(shell || undefined);
  });

  const plaintextGateway = ["--host", "gateway.internal", "--port", "18789", "--no-tls"];
  it.each([
    ["keeps it for the same Gateway", undefined, "1", plaintextGateway, "1", undefined],
    ["removes it for an empty value", "", "1", plaintextGateway, undefined, undefined],
    [
      "drops it for another host",
      undefined,
      "1",
      ["--host", "other.internal", "--port", "18789", "--no-tls"],
      undefined,
      undefined,
    ],
    [
      "drops it for another path",
      undefined,
      "1",
      [...plaintextGateway, "--context-path", "/old"],
      undefined,
      undefined,
    ],
    [
      "drops it for an endpoint it cannot read",
      undefined,
      "1",
      [...plaintextGateway, "--context-path=/old"],
      undefined,
      undefined,
    ],
    ["keeps an inactive value inactive", undefined, " 1", plaintextGateway, undefined, undefined],
    [
      "adds nothing when it was not set",
      undefined,
      undefined,
      plaintextGateway,
      undefined,
      undefined,
    ],
    ["keeps it in its environment file", undefined, "1", plaintextGateway, "1", "file"],
  ] as const)(
    "private plaintext Gateway opt-in: %s",
    async (_case, shell, installed, endpoint, expected, source) => {
      vi.stubEnv("OPENCLAW_ALLOW_INSECURE_PRIVATE_WS", shell);
      mocks.loadNodeHostConfig.mockResolvedValue({
        gateway: { host: "gateway.internal", port: 18789, tls: false },
      });
      mocks.service.isLoaded.mockResolvedValue(true);
      mocks.service.readCommand.mockResolvedValue({
        programArguments: [
          NODE_RUNTIME_PATH,
          "/opt/openclaw/dist/index.js",
          "node",
          "run",
          ...endpoint,
        ],
        environment: installed ? { OPENCLAW_ALLOW_INSECURE_PRIVATE_WS: installed } : {},
        ...(source
          ? { environmentValueSources: { OPENCLAW_ALLOW_INSECURE_PRIVATE_WS: source } }
          : {}),
      });
      await runNodeDaemonInstall({ force: true });
      const plan = installedPlan();
      expect(plan.environment?.OPENCLAW_ALLOW_INSECURE_PRIVATE_WS).toBe(expected);
      expect(plan.environmentValueSources?.OPENCLAW_ALLOW_INSECURE_PRIVATE_WS).toBe(source);
    },
  );

  it.each([
    ["keeps a wrapper", "wrapper", {}],
    ["keeps a wrapper under an explicit runtime", "wrapper", { runtime: "node" as const }],
    ["does not save a standalone build", "standalone", {}],
    ["refuses a missing launcher", "missing", {}],
    ["installs a chosen runtime over a missing launcher", "missing", { runtime: "node" as const }],
    ["refuses an unidentified launcher", "bad-manifest", {}],
    ["clears an unidentified launcher", "cleared", {}],
    ["clears a wrapper named like a runtime", "cleared-node", {}],
  ] as const)("%s from an earlier install", async (_case, kind, opts) => {
    const dir = launcherDirs.make("openclaw-node-launcher-");
    const launcher = path.join(dir, kind === "cleared-node" ? "node" : "openclaw");
    if (kind === "standalone" || kind === "bad-manifest" || kind === "cleared") {
      writeFileSync(
        path.join(dir, "manifest.json"),
        kind !== "standalone"
          ? "{}"
          : JSON.stringify({
              schemaVersion: 1,
              mode: "jit",
              executable: { path: "openclaw" },
              runtime: { path: "runtime" },
              openclaw: { version: "2026.12.21" },
              bun: { version: "1.4.4" },
            }),
      );
    }
    if (kind === "missing") {
      vi.spyOn(fs, "stat").mockRejectedValueOnce(new Error("ENOENT"));
    }
    if (kind === "cleared" || kind === "cleared-node") {
      vi.stubEnv("OPENCLAW_WRAPPER", "");
    }
    mocks.service.isLoaded.mockResolvedValue(true);
    mocks.service.readCommand.mockResolvedValue({
      programArguments: [launcher, "node", "run", "--host", "gateway.local"],
      environment: {},
    });
    await runNodeDaemonInstall({ force: true, ...opts });
    if ((kind === "missing" && !("runtime" in opts)) || kind === "bad-manifest") {
      expect(mocks.runtime.error).toHaveBeenCalledWith(
        expect.stringContaining(
          `starts through ${launcher}, which ${kind === "missing" ? "is no longer an executable file" : "could not be identified"}`,
        ),
      );
      expect(mocks.service.install).not.toHaveBeenCalled();
      return;
    }
    if (kind !== "standalone") {
      expect(installedCommand()[0] === launcher).toBe(kind === "wrapper");
    }
    expect(installedPlan().environment?.OPENCLAW_WRAPPER).toBe(
      kind === "wrapper" ? launcher : undefined,
    );
  });

  it.each([undefined, "fixture-secret"])(
    "installed OpenClaw ID service ignores Cloudflare env (secret=%s)",
    async (secret) => {
      vi.stubEnv("CF_ACCESS_CLIENT_ID", "fixture-client");
      vi.stubEnv("CF_ACCESS_CLIENT_SECRET", secret);
      vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", "fixture-token");
      vi.stubEnv("OPENCLAW_GATEWAY_PASSWORD", "fixture-password");
      const target = { kind: "openclaw-id" as const };
      const config = { version: 1 as const, nodeId: "node-test", gateway: target };
      mocks.loadNodeHostConfig.mockResolvedValue(config);
      await runNodeDaemonInstall({ force: true });
      const command = installedCommand();
      const args = command.slice(command.indexOf("run") + 1);
      const parser = new Command()
        .option("--host <host>")
        .option("--port <port>")
        .option("--tls")
        .option("--no-tls")
        .allowUnknownOption();
      parser.parse(args, { from: "user" });
      expect(args).not.toContain("--host");
      expect(args).not.toContain("--no-tls");
      const resumed = resolveNodeGatewayOptions(parser.opts(), config);
      expect(resumed.gatewayTarget).toBe(target);
      expect(resumed.cloudflareAccess).toBeUndefined();
      for (const key of [
        "CF_ACCESS_CLIENT_ID",
        "CF_ACCESS_CLIENT_SECRET",
        "OPENCLAW_GATEWAY_TOKEN",
        "OPENCLAW_GATEWAY_PASSWORD",
      ]) {
        expect(installedPlan().environment?.[key]).toBeUndefined();
      }
    },
  );

  it.each([false, true])("forwards saved TLS and command selection (all=%s)", async (all) => {
    await runNodeDaemonInstall({
      force: true,
      ...(all ? { allCommands: true } : { commands: ["fixture.list"] }),
    });
    const command = installedCommand();
    const endpoint = ["--host", "saved-gateway.local", "--port", "18789"];
    const selection = all ? ["--all-commands"] : ["--commands", "fixture.list"];
    expect(command).toEqual(
      expect.arrayContaining([
        ...endpoint,
        ...selection,
        "--tls",
        "--tls-fingerprint",
        TLS_FINGERPRINT,
        "--context-path",
        "/saved",
      ]),
    );
    if (all) {
      expect(command).not.toContain("--commands");
    } else {
      expect(command).not.toContain("--all-commands");
    }
  });

  it.each([
    [undefined, undefined, ["--no-tls"]],
    [true, undefined, ["--tls"]],
    [false, undefined, ["--no-tls"]],
    [undefined, ["--host", "gateway.internal", "--port", "18789", "--no-tls"], ["--no-tls"]],
    [undefined, ["--host", "gateway.internal", "--port", "18789", "--tls"], ["--tls"]],
    [undefined, ["--host", "other.internal", "--port", "18789", "--tls"], ["--no-tls"]],
    [true, ["--host", "gateway.internal", "--port", "18789", "--no-tls"], ["--tls"]],
  ] as const)(
    "records TLS only when chosen or already installed (tls=%s, installed=%j)",
    async (tls, installed, flags) => {
      vi.stubEnv("OPENCLAW_ALLOW_INSECURE_PRIVATE_WS", undefined);
      mocks.loadNodeHostConfig.mockResolvedValue(
        installed ? { gateway: { host: "gateway.internal", port: 18789 } } : null,
      );
      if (installed) {
        mocks.service.isLoaded.mockResolvedValue(true);
        mocks.service.readCommand.mockResolvedValue({
          programArguments: [
            NODE_RUNTIME_PATH,
            "/opt/openclaw/dist/index.js",
            "node",
            "run",
            ...installed,
          ],
          environment: { OPENCLAW_ALLOW_INSECURE_PRIVATE_WS: "1" },
        });
      }
      await runNodeDaemonInstall({ host: "gateway.internal", port: "18789", tls, force: true });
      const command = installedCommand();
      const endpoint = ["--host", "gateway.internal", "--port", "18789", ...flags];
      expect(command.slice(command.indexOf("run") + 1)).toEqual(endpoint);
      if (installed) {
        expect(installedPlan().environment?.OPENCLAW_ALLOW_INSECURE_PRIVATE_WS).toBe(
          JSON.stringify(endpoint) === JSON.stringify(installed) ? "1" : undefined,
        );
      }
    },
  );

  it.each([
    { installed: { host: "::1", contextPath: undefined }, reinstall: { host: "0:0:0:0:0:0:0:1" } },
    { installed: { host: "localhost", contextPath: undefined }, reinstall: { host: "LOCALHOST" } },
    {
      installed: { host: "gateway.internal", contextPath: "gw" },
      reinstall: { host: "gateway.internal", contextPath: "/gw" },
    },
  ])(
    "keeps the installed TLS flag for another spelling of the same endpoint ($reinstall.host)",
    async ({ installed, reinstall }) => {
      mocks.loadNodeHostConfig.mockResolvedValue({ gateway: { ...installed, port: 18790 } });
      mocks.service.isLoaded.mockResolvedValue(true);
      mocks.service.readCommand.mockResolvedValue({
        programArguments: [
          NODE_RUNTIME_PATH,
          "/opt/openclaw/dist/index.js",
          "node",
          "run",
          "--host",
          installed.host,
          "--port",
          "18790",
          ...(installed.contextPath ? ["--context-path", installed.contextPath] : []),
          "--no-tls",
        ],
      });
      await runNodeDaemonInstall({ ...reinstall, port: "18790", force: true });
      expect(installedCommand()).toContain("--no-tls");
    },
  );

  it("writes --tls for a new Gateway when the local Gateway uses TLS", async () => {
    mocks.gatewayTlsEnabled = true;
    mocks.loadNodeHostConfig.mockResolvedValue(null);
    await runNodeDaemonInstall({ host: "gateway.internal", port: "18789", force: true });
    const command = installedCommand();
    expect(command.slice(command.indexOf("run") + 1)).toEqual([
      "--host",
      "gateway.internal",
      "--port",
      "18789",
      "--tls",
    ]);
  });

  it.each([
    {
      name: "the pin a newer enrollment saved over the installed pin",
      installed: ["--tls", "--tls-fingerprint", "cd".repeat(32)],
    },
    { name: "the saved pin for an installed --tls service without one", installed: ["--tls"] },
  ])("writes $name", async ({ installed }) => {
    mocks.loadNodeHostConfig.mockResolvedValue({
      gateway: {
        host: "gateway.internal",
        port: 18789,
        tls: true,
        tlsFingerprint: TLS_FINGERPRINT,
      },
    });
    mocks.service.isLoaded.mockResolvedValue(true);
    mocks.service.readCommand.mockResolvedValue({
      programArguments: [
        NODE_RUNTIME_PATH,
        "/opt/openclaw/dist/index.js",
        "node",
        "run",
        "--host",
        "gateway.internal",
        "--port",
        "18789",
        ...installed,
      ],
    });
    await runNodeDaemonInstall({ force: true });
    const command = installedCommand();
    expect(command.slice(command.indexOf("run") + 1)).toEqual([
      "--host",
      "gateway.internal",
      "--port",
      "18789",
      "--tls",
      "--tls-fingerprint",
      TLS_FINGERPRINT,
    ]);
  });

  it("accepts Cloudflare Access when the local TLS default selects TLS", async () => {
    mocks.gatewayTlsEnabled = true;
    mocks.loadNodeHostConfig.mockResolvedValue(null);
    vi.stubEnv("CF_ACCESS_CLIENT_ID", "fixture-client");
    vi.stubEnv("CF_ACCESS_CLIENT_SECRET", "fixture-secret");
    await runNodeDaemonInstall({ host: "gateway.internal", port: "443", force: true });
    expect(installedCommand()).toContain("--tls");
  });

  it.each([
    { host: "GW.EXAMPLE", port: "443", flags: ["--tls", "--tls-fingerprint", TLS_FINGERPRINT] },
    { host: "gw.example", port: "80", flags: ["--no-tls"] },
  ])("scopes the saved TLS pin to its endpoint on reinstall at $host:$port", async (target) => {
    mocks.loadNodeHostConfig.mockResolvedValue({
      gateway: {
        host: "gw.example",
        port: 443,
        contextPath: "/gw",
        tls: true,
        tlsFingerprint: TLS_FINGERPRINT,
      },
    });
    await runNodeDaemonInstall({ host: target.host, port: target.port, force: true });
    const command = installedCommand();
    expect(command.slice(command.indexOf("run") + 1)).toEqual([
      "--host",
      target.host,
      "--port",
      target.port,
      ...target.flags,
    ]);
  });

  it("keeps an older loopback pairing without a saved host on plaintext", async () => {
    mocks.loadNodeHostConfig.mockResolvedValue({ gateway: { port: 18789 } });
    await runNodeDaemonInstall({ force: true });
    const command = installedCommand();
    expect(command.slice(command.indexOf("run") + 1)).toEqual([
      "--host",
      "127.0.0.1",
      "--port",
      "18789",
      "--no-tls",
    ]);
  });

  it("keeps the private plaintext opt-in when a flagless service is reinstalled", async () => {
    vi.stubEnv("OPENCLAW_ALLOW_INSECURE_PRIVATE_WS", undefined);
    mocks.loadNodeHostConfig.mockResolvedValue({
      gateway: { host: "gateway.internal", port: 18789, tls: false },
    });
    mocks.service.isLoaded.mockResolvedValue(true);
    mocks.service.readCommand.mockResolvedValue({
      programArguments: [
        NODE_RUNTIME_PATH,
        "/opt/openclaw/dist/index.js",
        "node",
        "run",
        "--host",
        "gateway.internal",
        "--port",
        "18789",
      ],
      environment: { OPENCLAW_ALLOW_INSECURE_PRIVATE_WS: "1" },
    });
    await runNodeDaemonInstall({ force: true });
    expect(installedCommand()).toContain("--no-tls");
    expect(installedPlan().environment?.OPENCLAW_ALLOW_INSECURE_PRIVATE_WS).toBe("1");
  });

  it("installs unpaired Gateway credentials with their file-backed source metadata", async () => {
    await withEnvAsync(
      { OPENCLAW_GATEWAY_TOKEN: "node-token", OPENCLAW_GATEWAY_PASSWORD: "node-password" },
      () => runNodeDaemonInstall({ force: true }),
    );
    const plan = installedPlan();
    expect(plan.environment?.OPENCLAW_GATEWAY_TOKEN).toBe("node-token");
    expect(plan.environment?.OPENCLAW_GATEWAY_PASSWORD).toBe("node-password");
    expect(plan.environmentValueSources).toEqual({
      OPENCLAW_GATEWAY_TOKEN: "file",
      OPENCLAW_GATEWAY_PASSWORD: "file", // pragma: allowlist secret
      CF_ACCESS_CLIENT_ID: "file",
      CF_ACCESS_CLIENT_SECRET: "file", // pragma: allowlist secret
    });
  });

  it.each([
    { name: "keeps credentials the saved Gateway still references", expected: "installed" },
    { name: "prefers credentials from the shell", shell: "rotated", expected: "rotated" },
    { name: "drops credentials the saved Gateway no longer references", removed: true },
    { name: "drops credentials installed for another Gateway", installedHost: "old host" },
  ])("on reinstall $name", async ({ shell, removed, installedHost, expected }) => {
    const env = (value?: string) => ({
      CF_ACCESS_CLIENT_ID: value && `${value}-id`,
      CF_ACCESS_CLIENT_SECRET: value && `${value}-secret`,
    });
    const ref = (id: string) => ({ source: "env", provider: "default", id });
    mocks.service.isLoaded.mockResolvedValue(true);
    mocks.service.readCommand.mockResolvedValue({
      programArguments: [
        NODE_RUNTIME_PATH,
        "node",
        "run",
        "--host",
        installedHost ?? "saved-gateway.local",
        "--port",
        "443",
        "--tls",
        "--display-name",
        "--port=8443",
      ],
      environment: {
        CF_ACCESS_CLIENT_ID: "installed-id",
        CF_ACCESS_CLIENT_SECRET: "installed-secret",
        OPENCLAW_GATEWAY_TOKEN: "stale-token",
      },
    });
    mocks.loadNodeHostConfig.mockResolvedValue({
      gateway: {
        host: "saved-gateway.local",
        port: 443,
        tls: true,
        ...(removed
          ? {}
          : {
              cloudflareAccess: {
                clientId: ref("CF_ACCESS_CLIENT_ID"),
                clientSecret: ref("CF_ACCESS_CLIENT_SECRET"),
              },
            }),
      },
    });

    await withEnvAsync({ ...env(shell), OPENCLAW_GATEWAY_TOKEN: undefined }, () =>
      runNodeDaemonInstall({ force: true }),
    );

    expect(installedPlan().environment).toMatchObject({
      ...env(expected),
      OPENCLAW_GATEWAY_TOKEN: undefined,
    });
  });

  it.each([
    { name: "keeps the installed CA", expected: "/opt/installed.pem" },
    { name: "prefers a CA from the shell", ca: "/opt/shell.pem", expected: "/opt/shell.pem" },
    {
      name: "stores a relative shell CA as an absolute path",
      ca: "./package.json",
      expected: path.resolve("package.json"),
    },
    {
      name: "keeps a relative CA loaded from .env as written",
      ca: "./package.json",
      fromDotEnv: true,
      expected: "./package.json",
    },
    {
      name: "drops the CA when the shell clears it",
      ca: "",
      expected: resolveNodeStartupTlsEnvironment({ env: {} }).NODE_EXTRA_CA_CERTS,
    },
    {
      name: "keeps the installed CA over the bundle the CLI added for nvm",
      ca: "/etc/ssl/certs/ca-certificates.crt",
      ready: "1",
      expected: "/opt/installed.pem",
    },
    {
      name: "keeps the installed CA over a Gateway egress proxy CA",
      ca: "/state/secret-egress-proxy/gateway-1/trust-bundle.pem",
      expected: "/opt/installed.pem",
    },
    {
      name: "keeps the installed CA in its environment file",
      source: "file" as const,
      expected: "/opt/installed.pem",
    },
  ])("on reinstall $name", async ({ ca, ready, source, fromDotEnv, expected }) => {
    mocks.service.isLoaded.mockResolvedValue(true);
    mocks.service.readCommand.mockResolvedValue({
      programArguments: [NODE_RUNTIME_PATH, "node", "run"],
      environment: { NODE_EXTRA_CA_CERTS: "/opt/installed.pem" },
      ...(source ? { environmentValueSources: { NODE_EXTRA_CA_CERTS: source } } : {}),
    });

    await withEnvAsync(
      { NODE_EXTRA_CA_CERTS: ca, OPENCLAW_NODE_EXTRA_CA_CERTS_READY: ready, NVM_DIR: undefined },
      () => runNodeDaemonInstall({ force: true, shellExtraCaCerts: fromDotEnv ? undefined : ca }),
    );

    expect(installedPlan().environment?.NODE_EXTRA_CA_CERTS).toBe(expected);
    expect(installedPlan().environmentValueSources?.NODE_EXTRA_CA_CERTS).toBe(source);
  });

  it.each([
    ["rotates inline URL", "inline", undefined, "http://gateway.local", undefined, false],
    ["rotates file URL", "file", undefined, "http://gateway.local", undefined, false],
    ["keeps the saved URL", "inline", undefined, "http://proxy.local", "inline", true],
    ["clears the saved URL", "inline", "", undefined, "inline", true],
    ["leaves the file alone", "file", undefined, undefined, undefined, true],
    ["replaces file URL", "file", "http://new.local", "http://new.local", "file", false],
    ["clears the URL in the file", "file", "", undefined, "file", true],
  ] as const)(
    "node proxy on reinstall: %s",
    async (_case, source, shell, expected, expectedSource, managed) => {
      useLinuxPlatform();
      vi.stubEnv("OPENCLAW_PROXY_URL", shell ?? "http://gateway.local");
      mocks.service.readCommand.mockResolvedValue({
        programArguments: [NODE_RUNTIME_PATH, "node", "run"],
        environment: {
          OPENCLAW_PROXY_URL: "http://proxy.local",
          ...(managed ? { OPENCLAW_SERVICE_MANAGED_ENV_KEYS: "OPENCLAW_PROXY_URL" } : {}),
        },
        environmentValueSources: { OPENCLAW_PROXY_URL: source },
      });

      await runNodeDaemonInstall({ force: true, shellProxyUrl: shell });

      const plan = installedPlan();
      expect(plan.environment?.OPENCLAW_PROXY_URL).toBe(expected);
      expect(plan.environmentValueSources?.OPENCLAW_PROXY_URL).toBe(expectedSource);
      expect(plan.environment?.OPENCLAW_SERVICE_MANAGED_ENV_KEYS).toBe(
        (shell ?? managed) ? "OPENCLAW_PROXY_URL" : undefined,
      );
    },
  );

  it("leaves a Linux proxy supplied by gateway.env out of the launcher", async () => {
    useLinuxPlatform();
    const home = launcherDirs.make("openclaw-node-proxy-");
    const dir = path.join(home, ".config", "openclaw");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "gateway.env"), "OPENCLAW_PROXY_URL=http://gateway.local\n");
    vi.stubEnv("HOME", home);
    vi.stubEnv("OPENCLAW_HOME", undefined);
    vi.stubEnv("OPENCLAW_STATE_DIR", undefined);
    vi.stubEnv("OPENCLAW_PROXY_URL", "http://gateway.local");

    await runNodeDaemonInstall({ force: true });

    expect(installedPlan().environment?.OPENCLAW_PROXY_URL).toBeUndefined();
  });

  it.each([
    ["darwin", "http://gateway.local"],
    ["win32", "http://gateway.local"],
    ["darwin", undefined],
    ["win32", undefined],
  ] as const)("uses the current proxy on %s when it is %s", async (platform, current) => {
    vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    vi.stubEnv(platform === "win32" ? "OpenClaw_Proxy_Url" : "OPENCLAW_PROXY_URL", current);
    mocks.service.readCommand.mockResolvedValue({
      programArguments: [NODE_RUNTIME_PATH, "node", "run"],
      environment: { OPENCLAW_PROXY_URL: "http://proxy.local" },
      environmentValueSources: { OPENCLAW_PROXY_URL: platform === "darwin" ? "file" : "inline" },
    });

    await runNodeDaemonInstall({ force: true });

    expect(installedPlan().environment?.OPENCLAW_PROXY_URL).toBe(current);
  });

  it.each<{
    name: string;
    platform?: NodeJS.Platform;
    shell?: string;
    fallback?: string;
    installed?: string | null;
    source?: "file";
    expected: string | undefined;
    expectedSource?: "file" | "inline";
  }>([
    { name: "keeps the installed system CA setting", expected: "1", expectedSource: "inline" },
    {
      name: "prefers a system CA setting from the shell",
      shell: "0",
      expected: "0",
      expectedSource: "inline",
    },
    {
      name: "prefers current system CA over the saved Linux setting",
      platform: "linux" as const,
      installed: "0",
      fallback: "1",
      expected: "1",
      expectedSource: "inline",
    },
    {
      name: "prefers current system CA disabling over the saved setting",
      installed: "1",
      fallback: "0",
      expected: "0",
      expectedSource: "inline",
    },
    {
      name: "prefers current empty CA over the saved setting",
      installed: "1",
      fallback: "",
      expected: "",
    },
    ...(["darwin", "win32"] as const).map((platform) => ({
      name: `keeps dotenv before the saved system CA choice on ${platform}`,
      platform,
      installed: "0",
      fallback: "1",
      expected: "1",
    })),
    {
      name: "ignores process-local system CA placeholders from the shell",
      shell: "oc-sent-v2.synthetic-fixture.end",
      expected: "1",
      expectedSource: "inline",
    },
    {
      name: "keeps the installed system CA setting in its environment file",
      source: "file" as const,
      expected: "1",
      expectedSource: "file" as const,
    },
    {
      name: "leaves an empty system CA setting in its environment file alone",
      installed: "",
      source: "file" as const,
      expected: "",
    },
    {
      name: "prefers current system CA over an empty saved file setting",
      installed: "",
      source: "file" as const,
      fallback: "1",
      expected: "1",
      expectedSource: "inline",
    },
    {
      name: "lets the shell override an empty saved system CA setting",
      installed: "",
      source: "file" as const,
      shell: "1",
      fallback: "0",
      expected: "1",
      expectedSource: "inline",
    },
    ...["0", "1"].map((fallback) => ({
      name: `leaves system CA fallback ${fallback} subject to dotenv filtering`,
      installed: null,
      fallback,
      expected: fallback,
    })),
    {
      name: "ignores a multiline system CA fallback when no choice is saved",
      installed: null,
      fallback: "1\n",
      expected: undefined,
    },
    {
      name: "keeps the saved system CA setting over a malformed fallback",
      fallback: "1\n",
      expected: "1",
      expectedSource: "inline",
    },
  ])(
    "$name",
    async ({
      platform = "linux",
      shell,
      fallback,
      installed = "1",
      source,
      expected,
      expectedSource,
    }) => {
      vi.spyOn(process, "platform", "get").mockReturnValue(platform);
      mocks.service.isLoaded.mockResolvedValue(true);
      mocks.service.readCommand.mockResolvedValue({
        programArguments: [NODE_RUNTIME_PATH, "node", "run"],
        environment: installed === null ? {} : { NODE_USE_SYSTEM_CA: installed },
        ...(source ? { environmentValueSources: { NODE_USE_SYSTEM_CA: source } } : {}),
      });

      await withEnvAsync({ NODE_USE_SYSTEM_CA: shell ?? fallback }, () =>
        runNodeDaemonInstall({ force: true, shellUseSystemCa: shell }),
      );

      expect(installedPlan().environment?.NODE_USE_SYSTEM_CA).toBe(expected);
      expect(installedPlan().environmentValueSources?.NODE_USE_SYSTEM_CA).toBe(expectedSource);
    },
  );

  it.each<{
    name: string;
    service?: Record<string, string>;
    shell?: Record<string, string>;
    stops?: boolean;
    keep?: string;
    force?: boolean;
  }>([
    {
      name: "stops when only the shell has a home",
      shell: { OPENCLAW_HOME: "b" },
      stops: true,
      keep: "reinstall the node with OPENCLAW_HOME unset",
    },
    {
      name: "stops when only the service has a home",
      service: { OPENCLAW_HOME: "b" },
      stops: true,
      keep: `reinstall the node with OPENCLAW_HOME=${quoteCliArg(path.resolve("b"))} set`,
    },
    {
      name: "stops when the service has a state directory and the shell a home",
      service: { OPENCLAW_STATE_DIR: "a/.openclaw" },
      shell: { OPENCLAW_HOME: "b" },
      stops: true,
      keep: `OPENCLAW_STATE_DIR=${quoteCliArg(path.resolve("a", ".openclaw"))} set and OPENCLAW_HOME unset`,
    },
    { name: "accepts the default home written out", shell: { OPENCLAW_HOME: "a" }, stops: false },
    {
      name: "accepts another home with the same state directory",
      service: { OPENCLAW_STATE_DIR: "b/.openclaw-work" },
      shell: { OPENCLAW_HOME: "b", OPENCLAW_STATE_DIR: "b/.openclaw-work" },
      stops: false,
    },
    {
      name: "stops when only the service has a config path",
      service: { OPENCLAW_CONFIG_PATH: "b/.openclaw/openclaw.json" },
      stops: true,
      keep: `set OPENCLAW_CONFIG_PATH=${quoteCliArg(path.resolve("b", ".openclaw", "openclaw.json"))} and run the command again`,
    },
    {
      name: "accepts the service's config path from the shell",
      service: { OPENCLAW_CONFIG_PATH: "b/.openclaw/openclaw.json" },
      shell: { OPENCLAW_CONFIG_PATH: "b/.openclaw/openclaw.json" },
      stops: false,
    },
    {
      name: "without --force leaves a loaded service alone",
      shell: { OPENCLAW_HOME: "b" },
      force: false,
    },
  ])("on reinstall $name", async ({ shell, service, stops, keep, force = true }) => {
    const env = (values: Record<string, string> = {}): Record<string, string> =>
      Object.fromEntries(
        Object.entries({ HOME: "a", ...values }).map(([key, value]) => [key, path.resolve(value)]),
      );
    mocks.service.isLoaded.mockResolvedValue(true);
    mocks.service.readCommand.mockResolvedValue({
      programArguments: [NODE_RUNTIME_PATH, "/opt/openclaw/dist/index.js", "node", "run"],
      environment: env(service),
      managedDefinition: {
        programArguments: [NODE_RUNTIME_PATH, "/opt/openclaw/dist/index.js", "node", "run"],
        environment: env(),
      },
    });

    await withEnvAsync(
      {
        OPENCLAW_HOME: undefined,
        OPENCLAW_STATE_DIR: undefined,
        OPENCLAW_CONFIG_PATH: undefined,
        ...env(shell),
      },
      () => runNodeDaemonInstall({ force }),
    );

    expect(mocks.service.install).toHaveBeenCalledTimes(stops === false ? 1 : 0);
    expect(mocks.runtime.exit).toHaveBeenCalledTimes(stops ? 1 : 0);
    if (stops) {
      const message = mocks.runtime.error.mock.calls.join("\n");
      expect(message).toContain(path.resolve("a", ".openclaw"));
      expect(message).toContain(path.resolve("b", ".openclaw"));
      expect(mocks.runtime.log.mock.calls.join("\n")).toContain(keep);
    }
  });

  it.each([
    [{ tls: false, tlsFingerprint: TLS_FINGERPRINT }, "--no-tls cannot be combined"],
    [{ tlsFingerprint: "sha256:abc123" }, "Invalid TLS fingerprint"],
    [{ port: "abc" }, "Invalid --port"],
    [{ runtime: "deno" }, "Invalid --runtime"],
    [{}, "Runtime pin inspection failed"],
    [{ tls: false }, "Cloudflare Access credentials require --tls"],
  ] as const)("rejects installation: %j / %s", async (opts, error) => {
    if (error === "Runtime pin inspection failed") {
      pinMigrationMock.mockRejectedValueOnce(
        new Error("Runtime pin migration pending; run openclaw doctor."),
      );
    }
    if (error === "Cloudflare Access credentials require --tls") {
      mocks.loadNodeHostConfig.mockResolvedValue({
        gateway: {
          host: "saved-gateway.local",
          port: 18789,
          cloudflareAccess: {
            clientId: "$CF_ACCESS_CLIENT_ID",
            clientSecret: "$CF_ACCESS_CLIENT_SECRET",
          },
        },
      });
    }
    await runNodeDaemonInstall({ ...opts, force: true });
    expect(mocks.runtime.error).toHaveBeenCalledWith(expect.stringContaining(error));
    expect(mocks.service.install).not.toHaveBeenCalled();
  });

  it.each([
    [{ OPENCLAW_NIX_MODE: "1" }, false, false],
    [{ OPENCLAW_NIX_MODE: "1" }, true, false],
    [{ OPENCLAW_SUPERVISOR_MODE: "external" }, true, true],
    [{ OPENCLAW_STATE_DIR: "/tmp/openclaw-node-custom-state" }, true, true],
  ] as const)("applies Node install policy for %j (json=%s)", async (env, json, allowed) => {
    await withEnvAsync(env, () => runNodeDaemonInstall({ json }));
    expect(mocks.service.install).toHaveBeenCalledTimes(allowed ? 1 : 0);
    if (!allowed) {
      expect(mocks.runtime.exit).toHaveBeenCalledWith(1);
    } else {
      expect(mocks.runtime.exit).not.toHaveBeenCalled();
    }
    if (json) {
      expectJson({ ok: allowed });
    } else {
      expect(mocks.runtime.error).toHaveBeenCalledWith(
        "Nix mode detected; service install is disabled.",
      );
    }
  });

  it.each(["enabled", "unavailable"])("omits linger warnings when %s", async (state) => {
    useLinuxPlatform();
    mocks.service.isLoaded.mockResolvedValue(true);
    if (state === "enabled") {
      mocks.readSystemdUserLingerStatus.mockResolvedValue({ user: "pi", linger: "yes" });
    } else {
      mocks.isSystemdUserServiceAvailable.mockResolvedValue(false);
    }
    await runNodeDaemonInstall({ force: true });
    expect(mocks.runtime.log).not.toHaveBeenCalledWith(expect.stringContaining("enable-linger"));
  });

  it.each([
    { loaded: true, error: "install failed" },
    { loaded: false, error: "verification failed" },
  ])("does not add linger advice after $error (#107033)", async ({ loaded, error }) => {
    useLinuxPlatform();
    mocks.service.isLoaded.mockResolvedValue(loaded);
    if (loaded) {
      mocks.service.install.mockRejectedValue(new Error("disk full"));
    }
    await runNodeDaemonInstall({ force: true, json: true });
    expectJson({ ok: false, error: expect.stringContaining(error) });
    expect(JSON.stringify(mocks.runtime.writeJson.mock.calls)).not.toContain("enable-linger");
  });

  it.each([
    { force: true, json: false },
    { force: true, json: true },
    { force: false, json: false },
    { force: false, json: true },
  ])("orders node install advice (force=$force, json=$json)", async ({ force, json }) => {
    useLinuxPlatform();
    mocks.service.isLoaded.mockResolvedValue(true);
    mocks.emitNodeRuntimeWarning.mockImplementationOnce(async ({ warn }) => {
      warn?.("plan warning");
    });
    mocks.service.install.mockImplementationOnce(async (args) => {
      args.warn?.("native warning");
    });
    await runNodeDaemonInstall({ force, json });
    const warning =
      "Systemd lingering is disabled for pi. The node service can stop after the last login session ends. Run: sudo loginctl enable-linger pi";
    const message = force
      ? expect.stringContaining("Service command:")
      : "Node service already loaded.";
    const warnings = force ? ["plan warning", "native warning", warning] : [warning];
    if (json) {
      expectJson({
        ok: true,
        result: force ? "installed" : "already-installed",
        message,
        warnings,
      });
    } else {
      const lines = force
        ? ["plan warning", message, "native warning", warning]
        : [warning, message, "Reinstall with: openclaw node install --force"];
      expect(mocks.runtime.log.mock.calls).toEqual(lines.map((line) => [line]));
    }
    expect(mocks.service.install).toHaveBeenCalledTimes(force ? 1 : 0);
  });
});

it.each([
  ["start", mocks.runServiceStart],
  ["stop", mocks.runServiceStop],
  ["restart", mocks.runServiceRestart],
  ["uninstall", mocks.runServiceUninstall],
] as const)("delegates %s with node-specific service options", async (name, delegate) => {
  await runNodeDaemonLifecycle(name, { json: true });

  expect(delegate).toHaveBeenCalledWith(
    expect.objectContaining({
      serviceNoun: "Node",
      service: mocks.service,
      opts: { json: true },
      ...(name === "uninstall"
        ? { stopBeforeUninstall: false, assertNotLoadedAfterUninstall: false }
        : {}),
    }),
  );
});

describe("runNodeDaemonStatus", () => {
  function output(stream: "log" | "error"): string {
    return mocks.runtime[stream].mock.calls.map(([line]) => line).join("\n");
  }

  beforeEach(() => {
    mocks.service.isLoaded.mockResolvedValue(true);
    mocks.service.readCommand.mockResolvedValue(null);
    mocks.service.readRuntime.mockResolvedValue({ status: "running" });
  });

  it("keeps spaces and empty arguments distinct in the service command", async () => {
    useLinuxPlatform();
    const programArguments = ["node", "Build Box", ""];
    mocks.service.readCommand.mockResolvedValue({ programArguments });
    await runNodeDaemonStatus();
    expect(output("log")).toContain("Command: node 'Build Box' ''");
  });

  it.each([
    { layer: "service", json: false },
    { layer: "service", json: true },
    { layer: "runtime", json: true },
  ])("reports $layer inspection failure (json=$json)", async ({ layer, json }) => {
    const error = new Error(
      layer === "service" && json
        ? "systemd unavailable: Authorization: Bearer sk-abcdefghijklmnopqrstuv"
        : "systemd unavailable",
    );
    error.name = "InspectionError";
    if (layer === "runtime") {
      mocks.service.readRuntime.mockRejectedValue(error);
      await runNodeDaemonStatus({ json });
      expect(mocks.runtime.writeJson).toHaveBeenCalledWith({
        service: expect.objectContaining({
          runtime: { status: "unknown", detail: "systemd unavailable" },
        }),
      });
      expect(JSON.stringify(mocks.runtime.writeJson.mock.calls)).not.toContain(error.name);
      return;
    }
    mocks.service.isLoaded.mockRejectedValue(error);
    if (json) {
      await expect(runNodeDaemonStatus({ json })).rejects.toThrow(
        "Node service check failed: systemd unavailable",
      );
      expect(mocks.runtime.exit).not.toHaveBeenCalled();
      expect(mocks.runtime.error).not.toHaveBeenCalled();
    } else {
      await runNodeDaemonStatus();
      expect(mocks.runtime.error).toHaveBeenCalledWith(
        "Node service check failed: systemd unavailable",
      );
      expect(mocks.runtime.exit).toHaveBeenCalledWith(1);
      expect(output("log")).not.toContain("not loaded");
      expect(output("log")).not.toContain("openclaw node install");
    }
    expect(mocks.runtime.writeJson).not.toHaveBeenCalled();
  });

  it.each([
    { missingUnit: true, error: "Service unit not found." },
    { missingUnit: undefined, error: "Service is loaded but not running." },
  ])("keeps $error on stderr and recovery hints on stdout", async ({ missingUnit, error }) => {
    useLinuxPlatform();
    mocks.service.readRuntime.mockResolvedValue({ status: "stopped", missingUnit });
    await runNodeDaemonStatus();
    expect(output("error")).toContain(error);
    for (const hint of ["Logs: journalctl --user -u", "Restart attempts:"]) {
      expect(output("log")).toContain(hint);
      expect(output("error")).not.toContain(hint);
    }
  });

  it("redacts service credentials from JSON status output", async () => {
    const command: GatewayServiceCommandConfig = {
      programArguments: ["node", "node-host"],
      environment: {
        OPENCLAW_PROFILE: "work",
        OPENCLAW_GATEWAY_TOKEN: "gateway-token",
        OPENCLAW_GATEWAY_PASSWORD: "gateway-password",
      },
      managedDefinition: {
        programArguments: ["node", "node-host"],
        environment: { OPENCLAW_GATEWAY_TOKEN: "managed-base-token" },
      },
      managedOverrides: { launcher: "command", environment: { keys: ["OPENCLAW_GATEWAY_TOKEN"] } },
    };
    mocks.service.readCommand.mockResolvedValue(command);
    await runNodeDaemonStatus({ json: true });
    expect(mocks.runtime.writeJson).toHaveBeenCalledWith({
      service: expect.objectContaining({
        command: expect.objectContaining({
          environment: { OPENCLAW_PROFILE: "work" },
        }),
      }),
    });
    const payload = JSON.stringify(mocks.runtime.writeJson.mock.calls[0]?.[0]);
    expect(payload).not.toMatch(
      /gateway-token|gateway-password|managed-base-token|managedDefinition|managedOverrides/,
    );
  });
});
