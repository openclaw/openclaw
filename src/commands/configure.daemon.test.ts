import { PassThrough } from "node:stream";
import { select as clackSelect } from "@clack/prompts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runtimeFixture } from "../cli/update-cli/update-command-fixtures.test-support.js";
import * as runtimePaths from "../daemon/runtime-paths.js";
import type { GatewayService } from "../daemon/service-types.js";
import { defaultRuntime as runtime } from "../runtime.js";
import { createRuntimeProbeResult } from "../wizard/setup.finalize.test-support.js";
import { maybeInstallDaemon } from "./configure.daemon.js";

const progressSetLabel = vi.hoisted(() => vi.fn());
const loadConfig = vi.hoisted(() => vi.fn());
const resolveGatewayInstallToken = vi.hoisted(() => vi.fn());
const readPin = vi.hoisted(() =>
  vi.fn<typeof import("../daemon/runtime-pin-state.js").readDaemonRuntimePinForInstall>(),
);
// mock-isolation: Service-planning fixtures replace pin admission without opening stores or native locks.
vi.mock("../daemon/runtime-pin-state.js", () => ({
  readDaemonRuntimePinForInstall: readPin,
  withDaemonRuntimePinMigration: async <T>(_env: NodeJS.ProcessEnv, read: () => T): Promise<T> =>
    read(),
}));
const runExec = vi.hoisted(() => vi.fn());
vi.mock("../process/exec.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../process/exec.js")>()),
  runExec,
}));

const buildGatewayInstallPlan = vi.hoisted(() => vi.fn());
const note = vi.hoisted(() => vi.fn());
const service = vi.hoisted(() => ({
  isLoaded: vi.fn(async () => false),
  hasInstalledDefinition: vi.fn(async () => false),
  readCommand: vi.fn<GatewayService["readCommand"]>(),
  install: vi.fn<GatewayService["install"]>(async () => {}),
  uninstall: vi.fn(async () => {}),
  restart: vi.fn<() => Promise<{ outcome: "completed" | "scheduled" }>>(),
}));
const select = vi.hoisted(() =>
  vi.fn<(options: { options: Array<{ value: unknown }> }) => Promise<string | symbol>>(
    async () => "node",
  ),
);

vi.mock("../cli/progress.js", () => ({
  withProgress: vi.fn(async (_opts, run) => run({ setLabel: progressSetLabel })),
}));

// mock-isolation: Daemon configuration tests use a synthetic install plan and config.
vi.mock("../config/config.js", () => ({
  getRuntimeConfig: loadConfig,
  loadConfig,
  captureRuntimeConfigAsyncReader: () => async () => loadConfig(),
}));

// mock-isolation: Supply token-resolution outcomes without reading operator credentials.
vi.mock("./gateway-install-token.js", () => ({ resolveGatewayInstallToken }));

vi.mock("./daemon-install-helpers.js", () => ({
  buildGatewayInstallPlan,
  gatewayInstallErrorHint: vi.fn(() => "hint"),
}));

// mock-isolation: Capture install diagnostics without rendering interactive terminal notes.
vi.mock("../../packages/terminal-core/src/note.js", () => ({ note }));

vi.mock("./configure.shared.js", () => ({
  confirm: vi.fn(async () => true),
  select,
}));

vi.mock("../daemon/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/service.js")>()),
  resolveGatewayService: vi.fn(() => service),
}));

vi.mock("./systemd-linger.js", () => ({
  ensureSystemdUserLingerInteractive: vi.fn(async () => {}),
}));

function runInstall() {
  return maybeInstallDaemon({ port: 18789 });
}

function reinstall() {
  service.isLoaded.mockResolvedValue(true);
  select.mockResolvedValueOnce("reinstall");
}

function expectUncalled(...mocks: unknown[]) {
  for (const mock of mocks) {
    expect(mock).not.toHaveBeenCalled();
  }
}

afterEach(() => vi.restoreAllMocks());
afterEach(() => vi.unstubAllEnvs());
beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(runtime, "exit").mockImplementation(() => {});
  readPin.mockReturnValue({ revision: "empty", stored: false });
  runExec.mockReset().mockResolvedValue(createRuntimeProbeResult());
  service.isLoaded.mockResolvedValue(false);
  service.hasInstalledDefinition.mockResolvedValue(false);
  service.readCommand.mockResolvedValue(null);
  service.install.mockResolvedValue(undefined);
  select.mockReset().mockResolvedValue("node");
  service.restart.mockResolvedValue({ outcome: "completed" });
  loadConfig.mockReturnValue({});
  resolveGatewayInstallToken.mockResolvedValue({ warnings: [] });
  buildGatewayInstallPlan.mockResolvedValue({
    programArguments: ["openclaw", "gateway", "run"],
    workingDirectory: "/tmp",
    environment: {},
  });
});

it("blocks reinstall with unresolved auth", async () => {
  reinstall();
  resolveGatewayInstallToken.mockResolvedValue({
    unavailableReason: "gateway.auth.token SecretRef is configured but unresolved (boom).",
    warnings: [],
  });

  expect(await runInstall()).toBe("failed");
  expect(note).toHaveBeenCalledWith(
    "Gateway service install failed: Gateway install blocked: gateway.auth.token SecretRef is configured but unresolved (boom). Fix gateway auth config/token input and rerun configure.",
    "Gateway",
  );
  expectUncalled(buildGatewayInstallPlan, service.install, service.uninstall);
});

it("keeps the installed service when runtime selection is cancelled", async () => {
  reinstall();
  const cancelled = await clackSelect({
    message: "Runtime",
    options: [{ value: "node", label: "Node" }],
    signal: AbortSignal.abort(),
    input: new PassThrough(),
    output: new PassThrough(),
  });
  select.mockResolvedValueOnce(cancelled);
  vi.mocked(runtime.exit).mockImplementationOnce(() => {
    throw new Error("setup cancelled");
  });

  await expect(runInstall()).rejects.toThrow("setup cancelled");

  expect(runtime.exit).toHaveBeenCalledWith(1);
  expectUncalled(service.uninstall, resolveGatewayInstallToken, service.install);
});

it("rejects picked Node on a Bun-only host before replacing the service", async () => {
  const { buildGatewayInstallPlan: realPlan } = await vi.importActual<
    typeof import("./daemon-install-helpers.js")
  >("./daemon-install-helpers.js");
  const bunVersion = Object.getOwnPropertyDescriptor(process.versions, "bun");
  Object.defineProperty(process.versions, "bun", { configurable: true, value: "1.4.4" });
  const discoverNode = vi
    .spyOn(runtimePaths, "resolvePreferredNodePath")
    .mockResolvedValue(undefined);
  const probeBun = vi
    .spyOn(runtimePaths, "resolveBunRuntimeInfo")
    .mockResolvedValue(runtimeFixture("1.4.4", "3.53.4"));
  reinstall();
  select.mockResolvedValueOnce("node");
  buildGatewayInstallPlan.mockImplementationOnce(realPlan);
  try {
    await expect(runInstall()).rejects.toThrow("No supported Node runtime was selected");
    expectUncalled(service.install, service.uninstall);
  } finally {
    discoverNode.mockRestore();
    probeBun.mockRestore();
    if (bunVersion) {
      Object.defineProperty(process.versions, "bun", bunVersion);
    } else {
      delete process.versions.bun;
    }
  }
});

it.each([
  ["Failed to connect to bus", true],
  ["read-only file system", false],
] as const)("handles systemd probe failure: %s", async (reason, recoverable) => {
  const message = `systemctl is-enabled unavailable: ${reason}`;
  service.isLoaded.mockRejectedValueOnce(new Error(message));
  if (recoverable) {
    await runInstall();
  } else {
    await expect(runInstall()).rejects.toThrow(message);
  }
  expect(service.install).toHaveBeenCalledTimes(recoverable ? 1 : 0);
});

it("defaults the runtime picker to recorded Bun and honors it", async () => {
  const recordedPath = "/opt/recorded/bin/bun";
  reinstall();
  service.readCommand.mockResolvedValue({
    programArguments: [recordedPath, "/app/openclaw.mjs", "gateway"],
  });
  select.mockResolvedValueOnce("bun");

  expect(await runInstall()).toBe("succeeded");

  expect(select).toHaveBeenCalledWith(
    expect.objectContaining({
      message: "Gateway service runtime",
      initialValue: "bun",
    }),
  );
  const plan = buildGatewayInstallPlan.mock.calls[0]?.[0];
  expect(plan).toMatchObject({ runtime: "bun", runtimePath: recordedPath });
  expect(plan?.pinnedRuntimePath).toBeUndefined();
});

it.each([true, false])("offers the service menu only with a definition: %s", async (installed) => {
  service.hasInstalledDefinition.mockResolvedValue(installed);
  select.mockResolvedValueOnce(installed ? "skip" : "node");
  if (installed) {
    readPin.mockImplementation(() => {
      throw new Error("unreadable pin");
    });
  }
  expect(await runInstall()).toBe(installed ? "skipped" : "succeeded");
  expect(
    select.mock.calls.some(([params]) => params.options.some(({ value }) => value === "reinstall")),
  ).toBe(installed);
  expect(service.install).toHaveBeenCalledTimes(installed ? 0 : 1);
  if (installed) {
    expectUncalled(service.restart, readPin, service.readCommand);
  }
});

it.each([
  { source: "a new service", initialPort: 19001, command: null, envPort: "19001" },
  {
    source: "a service defined on the initial port",
    initialPort: 18789,
    command: { programArguments: ["openclaw", "gateway", "--port=18789"] },
  },
  {
    source: "a service with a launcher command override",
    initialPort: 18789,
    command: {
      programArguments: ["openclaw", "gateway", "--port=18789"],
      managedOverrides: { launcher: "command" as const },
    },
  },
  {
    source: "a service with only a working-directory override",
    initialPort: 18789,
    command: {
      programArguments: ["openclaw", "gateway", "--port=18789"],
      managedOverrides: { launcher: "working-directory" as const },
    },
  },
])("refuses an unsaved port for $source", async ({ initialPort, command, envPort }) => {
  vi.stubEnv("OPENCLAW_GATEWAY_PORT", envPort);
  vi.stubEnv("OPENCLAW_PROFILE", "default");
  vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
  service.readCommand.mockResolvedValue(command);
  if (command) {
    service.hasInstalledDefinition.mockResolvedValue(true);
    select.mockResolvedValueOnce("reinstall");
  }

  const onKept = vi.fn<() => void>();
  const params = { port: 20000, unsavedPort: { initialPort, onKept } };
  expect(await maybeInstallDaemon(params)).toBe("skipped");
  expect(onKept).toHaveBeenCalledOnce();
  expect(onKept).toHaveBeenCalledWith();
  expect(service.readCommand).toHaveBeenCalledOnce();
  expect(select).toHaveBeenCalledTimes(command ? 1 : 0);
  expectUncalled(readPin, buildGatewayInstallPlan, service.install, service.uninstall);

  expect(note).toHaveBeenCalledOnce();
  const [message, heading] = note.mock.calls[0]!;
  expect(heading).toBe("Gateway");
  const guidance = [
    "Port 20000 is not saved in the config, so the Gateway service was not installed or changed.",
    "To use it, exit configure and make sure port 20000 is free. Run these steps in the same environment, including any OPENCLAW_* variables you set for configure.",
  ];
  if (command?.managedOverrides?.launcher === "command") {
    guidance.push(
      "A launcher override may set the service command, and reinstalling does not replace it. " +
        "Run openclaw --profile default gateway status --deep first, " +
        "then set port 20000 in the override. On systemd, inspect it with systemctl cat " +
        "(--user for user services) and reload the manager after editing.",
    );
  } else {
    expect(message).not.toContain("launcher override");
  }
  guidance.push(
    "Install the service on that port:",
    "openclaw --profile default gateway install --force --port 20000",
    'When openclaw --profile default gateway status shows port=20000 and "Connectivity check: ok", run the next command.',
    "openclaw --profile default config set gateway.port 20000",
  );
  if (envPort !== undefined) {
    guidance.push(
      "OPENCLAW_GATEWAY_PORT currently selects port 19001; after saving the port, set it to 20000 for the CLI " +
        "and Gateway, inside any target container.",
    );
  }
  expect(message).toBe(guidance.join("\n"));
});

it("preserves Restart, Skip and eligible reinstalls before refusing an unsaved port", async () => {
  vi.stubEnv("OPENCLAW_GATEWAY_PORT", "19001");
  vi.stubEnv("OPENCLAW_PROFILE", undefined);
  vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
  loadConfig.mockReturnValue({ gateway: { port: 19000 } });
  service.hasInstalledDefinition.mockResolvedValue(true);
  service.readCommand.mockResolvedValue({
    programArguments: ["openclaw", "gateway", "--port", "19001"],
  });
  const onKept = vi.fn<() => void>();
  const unsavedPort = { initialPort: 19001, onKept };
  const params = { port: 19500, unsavedPort };

  select.mockResolvedValueOnce("restart").mockResolvedValueOnce("skip");
  expect(await maybeInstallDaemon(params)).toBe("succeeded");
  expect(service.restart).toHaveBeenCalledOnce();
  expect(progressSetLabel).toHaveBeenLastCalledWith("Gateway service restarted.");
  service.restart.mockClear();
  progressSetLabel.mockClear();
  expect(await maybeInstallDaemon(params)).toBe("skipped");
  expectUncalled(
    service.restart,
    progressSetLabel,
    service.install,
    service.readCommand,
    note,
    onKept,
  );
  const menu = {
    message: "Gateway service already installed",
    options: [
      { value: "restart", label: "Restart" },
      { value: "reinstall", label: "Reinstall" },
      { value: "skip", label: "Skip" },
    ],
  };
  expect(select.mock.calls).toStrictEqual([[menu], [menu]]);

  const reinstalls = [
    { port: 19500, command: null },
    {
      port: 19200,
      command: { programArguments: ["openclaw", "gateway", "--port", "19200"] },
    },
    {
      port: 19500,
      command: { programArguments: ["openclaw", "gateway", "--port", "19200"] },
    },
    {
      port: 19500,
      command: {
        programArguments: ["openclaw", "gateway"],
        environment: { OPENCLAW_GATEWAY_PORT: "127.0.0.1:19001" },
      },
    },
    {
      port: 19500,
      command: { programArguments: ["openclaw", "gateway", "--port", "${PORT}"] },
    },
    {
      port: 19500,
      command: { programArguments: ["openclaw", "gateway", "--port", "19000"] },
    },
  ];
  for (const { port, command } of reinstalls) {
    service.readCommand.mockResolvedValueOnce(command);
    select.mockResolvedValueOnce("reinstall");
    expect(await maybeInstallDaemon({ ...params, port })).toBe("succeeded");
    expect(buildGatewayInstallPlan).toHaveBeenLastCalledWith(expect.objectContaining({ port }));
  }
  expect(service.install).toHaveBeenCalledTimes(reinstalls.length);
  expectUncalled(note, onKept);

  select.mockResolvedValueOnce("reinstall");
  expect(await maybeInstallDaemon(params)).toBe("skipped");
  expect(onKept).toHaveBeenCalledOnce();
  expect(note).toHaveBeenCalledOnce();
  expect(service.install).toHaveBeenCalledTimes(reinstalls.length);
  expect(service.readCommand).toHaveBeenCalledTimes(reinstalls.length + 1);
});

it("shows restart scheduled when a loaded service defers restart handoff", async () => {
  service.isLoaded.mockResolvedValue(true);
  select.mockResolvedValueOnce("restart");
  service.restart.mockResolvedValueOnce({ outcome: "scheduled" });

  await runInstall();

  expect(service.restart).toHaveBeenCalledTimes(1);
  expectUncalled(readPin, service.readCommand, service.install);
  expect(progressSetLabel).toHaveBeenLastCalledWith("Gateway service restart scheduled.");
});
it("carries installed pin intent through setup", async () => {
  const pin = { runtime: "bun", path: "/opt/pinned/bun" } as const;
  const expected = { revision: "installed-pin", stored: true, pin };
  const existingCommand = {
    programArguments: [pin.path, "/app/openclaw.mjs", "gateway"],
    environment: { OPENCLAW_WRAPPER: "/opt/wrapper" },
  };
  service.readCommand.mockResolvedValue(existingCommand);
  readPin.mockReturnValue(expected);
  reinstall();
  await runInstall();
  const plan = buildGatewayInstallPlan.mock.calls[0]?.[0];
  expect(plan).toEqual(
    expect.objectContaining({
      runtime: "bun",
      runtimeExplicit: true,
      pinnedRuntimePath: pin.path,
      existingCommand,
      env: expect.objectContaining({ OPENCLAW_WRAPPER: "/opt/wrapper" }),
    }),
  );
  expect(plan).not.toHaveProperty("token");
  expect(service.uninstall).not.toHaveBeenCalled();
  expect(service.install.mock.calls[0]?.[0]?.runtimePinUpdate).toEqual({
    expected,
    pin,
  });
  expect(select).toHaveBeenCalledTimes(1);
});
