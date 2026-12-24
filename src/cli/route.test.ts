import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getConsoleSettings } from "../logging/console.js";
import { getFileLogLevel, resetLogger } from "../logging/logger.js";
import { defaultRuntime } from "../runtime.js";
import { captureEnv } from "../test-utils/env.js";
import {
  applyCliExecutionStartupPresentation,
  ensureCliExecutionBootstrap,
} from "./command-execution-startup.js";

vi.mock("./command-execution-startup.js", { spy: true });

const emitCliBannerMock = vi.hoisted(() => vi.fn());
const ensureConfigReadyMock = vi.hoisted(() => vi.fn(async () => {}));
const ensurePluginRegistryLoadedMock = vi.hoisted(() => vi.fn());
const runRouteMock = vi.hoisted(() => vi.fn(async () => true));
const statusJsonMock = vi.hoisted(() => vi.fn(runRouteMock.bind(null)));
const modelsStatusMock = vi.hoisted(() => vi.fn(runRouteMock.bind(null)));
const daemonStatusMock = vi.hoisted(() => vi.fn(runRouteMock.bind(null)));
const runTuiCliCommandMock = vi.hoisted(() => vi.fn(async () => {}));
const statusDefaults = { json: false, deep: false, all: false, usage: false, verbose: false };
const healthDefaults = {
  url: undefined,
  token: undefined,
  password: undefined,
  timeout: "10000",
  expectFinal: false,
  json: true,
};
const unsetArgs = (enabled: boolean) => ({
  path: "update.channel",
  cliOptions: { dryRun: enabled, allowExec: enabled, json: enabled },
  localStateOwner: { method: "config unset", target: "update.channel" },
});

vi.mock("./banner.js", () => ({
  emitCliBanner: emitCliBannerMock,
}));

vi.mock("./program/config-guard.js", () => ({
  ensureConfigReady: ensureConfigReadyMock,
}));

vi.mock("../plugins/runtime/runtime-registry-loader.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/runtime/runtime-registry-loader.js")>()),
  ensurePluginRegistryLoaded: ensurePluginRegistryLoadedMock,
}));

vi.mock("../commands/status.js", () => ({ statusCommand: runRouteMock }));
// mock-isolation: Verify lean JSON dispatch without collecting live status.
vi.mock("../commands/status-json.js", () => ({ statusJsonCommand: statusJsonMock }));
vi.mock("../commands/health.js", () => ({ healthCommand: runRouteMock }));
vi.mock("../commands/agents.commands.list.js", () => ({ agentsListCommand: runRouteMock }));
vi.mock("../commands/sessions.js", () => ({ sessionsCommand: runRouteMock }));
vi.mock("../commands/channels/list.js", () => ({ channelsListCommand: runRouteMock }));
// mock-isolation: Route dispatch stops before opening daemon service state.
vi.mock("./daemon-cli/status.js", () => ({ runDaemonStatus: daemonStatusMock }));
vi.mock("./gateway-cli/health-route.js", () => ({ runGatewayHealthJsonRoute: runRouteMock }));
vi.mock("./config-cli.js", () => ({ runConfigGet: runRouteMock, runConfigUnset: runRouteMock }));
vi.mock("./tui-cli.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./tui-cli.js")>()),
  runTuiCliCommand: runTuiCliCommandMock,
}));
// mock-isolation: Parse probe flags without contacting model providers.
vi.mock("../commands/models/list.status-command.js", () => ({
  modelsStatusCommand: modelsStatusMock,
}));
vi.mock("../commands/models/list.list-command.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../commands/models/list.list-command.js")>()),
  modelsListCommand: runRouteMock,
}));

vi.mock("../runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runtime.js")>()),
  defaultRuntime: (
    await import("../test-utils/plugin-runtime-env.js")
  ).createNonExitingRuntimeEnv(),
}));

describe("tryRouteCli", () => {
  let tryRouteCli: typeof import("./route.js").tryRouteCli;
  let loggingState: typeof import("../logging/state.js").loggingState;
  let originalEnv: ReturnType<typeof captureEnv>;
  let originalForceStderr: boolean;

  beforeAll(async () => {
    ({ tryRouteCli } = await import("./route.js"));
    ({ loggingState } = await import("../logging/state.js"));
  });

  beforeEach(() => {
    vi.clearAllMocks();
    originalEnv = captureEnv([
      "OPENCLAW_DISABLE_ROUTE_FIRST",
      "OPENCLAW_HIDE_BANNER",
      "OPENCLAW_LOG_LEVEL",
    ]);
    delete process.env.OPENCLAW_DISABLE_ROUTE_FIRST;
    delete process.env.OPENCLAW_HIDE_BANNER;
    delete process.env.OPENCLAW_LOG_LEVEL;
    originalForceStderr = loggingState.forceConsoleToStderr;
    loggingState.forceConsoleToStderr = false;
  });

  afterEach(() => {
    if (loggingState) {
      loggingState.forceConsoleToStderr = originalForceStderr;
    }
    originalEnv.restore();
    resetLogger();
  });

  function expectNoBootstrap() {
    expect(ensureConfigReadyMock).not.toHaveBeenCalled();
    expect(ensurePluginRegistryLoadedMock).not.toHaveBeenCalled();
  }

  it.each<[string, object, boolean?, typeof runRouteMock?]>([
    ["health --json --timeout 5000", { json: true, verbose: false, timeoutMs: 5000 }],
    [
      "status --json --deep --usage --agent beta --timeout 5000",
      { deep: true, all: false, usage: true, agent: "beta", timeoutMs: 5000 },
      false,
      statusJsonMock,
    ],
    [
      "status --json --deep --all --usage --agent beta --timeout 5000",
      { deep: true, all: true, usage: true, agent: "beta", timeoutMs: 5000 },
      false,
      statusJsonMock,
    ],
    ["health --timeout nope --timeout 5000", { json: false, verbose: false, timeoutMs: 5000 }],
    ["status", { ...statusDefaults, timeoutMs: undefined }],
    [
      "--profile work status --json",
      { deep: false, all: false, usage: false, timeoutMs: undefined },
    ],
    [
      "sessions --all-agents --json --status-only --limit=all",
      {
        json: true,
        statusOnly: true,
        allAgents: true,
        agent: undefined,
        store: undefined,
        active: undefined,
        limit: "all",
      },
    ],
    [
      "sessions --agent=default --limit=25",
      {
        json: false,
        allAgents: false,
        agent: "default",
        store: undefined,
        active: undefined,
        limit: "25",
      },
    ],
    ["--log-level=debug agents list --json", { json: true, bindings: false, tree: false }, true],
    ["agents --json --bindings", { json: true, bindings: true, tree: false }, true],
    ["channels list", { json: false, all: false }],
    [
      "gateway status --url ws://127.0.0.1:18789 --token abc --password def --timeout 5000 --deep --require-rpc --json",
      {
        rpc: { url: "ws://127.0.0.1:18789", token: "abc", password: "def", timeout: "5000" },
        probe: true,
        requireRpc: true,
        deep: true,
        json: true,
      },
      true,
    ],
    [
      "gateway health --url ws://127.0.0.1:18789 --token abc --password def --timeout 5000 --expect-final --json",
      {
        rpc: {
          ...healthDefaults,
          url: "ws://127.0.0.1:18789",
          token: "abc",
          password: "def",
          timeout: "5000",
          expectFinal: true,
        },
        localPortOverride: undefined,
      },
    ],
    [
      "gateway --port 19083 health --json",
      {
        rpc: healthDefaults,
        localPortOverride: 19083,
      },
    ],
    [
      "--log-level debug config get update.channel --json",
      { path: "update.channel", json: true },
      true,
    ],
    ["config unset --profile work update.channel", unsetArgs(false), true],
    ["config unset --dry-run --json --allow-exec update.channel", unsetArgs(true), true],
    [
      "models list --provider openai --all --local --json --plain",
      { provider: "openai", all: true, local: true, json: true, plain: true },
    ],
    [
      "models status --probe-profile -1",
      expect.objectContaining({ probeProfile: "-1" }),
      false,
      modelsStatusMock,
    ],
    [
      "models status --probe-provider openai --probe-timeout 5000 --probe-concurrency 2 --probe-max-tokens 64 --probe-profile fast --probe-profile safe --agent default --json --plain --check --probe",
      {
        probeProvider: "openai",
        probeTimeout: "5000",
        probeConcurrency: "2",
        probeMaxTokens: "64",
        probeProfile: ["fast", "safe"],
        agent: "default",
        json: true,
        plain: true,
        check: true,
        probe: true,
      },
    ],
  ])(
    "forwards parsed arguments for %s",
    async (command, expected, singleArgument, handler = runRouteMock) => {
      await expect(tryRouteCli(["node", "openclaw", ...command.split(" ")])).resolves.toBe(true);

      expect(handler).toHaveBeenCalledExactlyOnceWith(
        ...(singleArgument ? [expected] : [expected, defaultRuntime]),
      );
      expectNoBootstrap();
    },
  );

  it("routes local runtime intent without config or plugin startup", async () => {
    await expect(
      tryRouteCli(["node", "openclaw", "gateway", "status", "--runtime-intent-only", "--json"]),
    ).resolves.toBe(true);
    expect(daemonStatusMock).toHaveBeenCalledWith(
      expect.objectContaining({ runtimeIntentOnly: true, json: true }),
    );
    expect(ensureCliExecutionBootstrap).toHaveBeenCalledWith(
      expect.objectContaining({
        startupPolicy: expect.objectContaining({ skipConfigGuard: true, loadPlugins: false }),
      }),
    );
    expectNoBootstrap();
  });

  it.each([
    "sessions --json --unknown",
    "status --log-level",
    "--log-level debug status --log-level verbose",
    "status --timeout",
    "status --agent",
    "status --timeout 0",
    "health --timeout nope",
    "status --timeout 5000 --timeout nope",
    "--json status",
    "--json health",
    "--verbose health",
    "--timeout=5000 health",
    "--timeout 5000 health",
    "sessions -- --json",
    "agents list extra",
    "config unset gateway.port  --dry-run",
    "gateway status --ssh host",
    "gateway status --ssh-auto",
    "gateway status --ssh-identity key",
    "gateway health",
    "gateway health --url ws://127.0.0.1:18789 --port 19083 --json",
    "gateway health --timeout 5s --json",
    "config get --json",
    "models status --probe-profile",
    ...["gateway status", "models list", "channels list", "channels status", "plugins list"].map(
      (command) => `${command} --wat`,
    ),
  ])("defers malformed routed argv %s without observing startup", async (command) => {
    await expect(tryRouteCli(["node", "openclaw", ...command.split(" ")])).resolves.toBe(false);
    expectNoBootstrap();
    expect(ensureCliExecutionBootstrap).not.toHaveBeenCalled();
    expect(applyCliExecutionStartupPresentation).not.toHaveBeenCalled();
    expect(process.env.OPENCLAW_LOG_LEVEL).toBeUndefined();
    expect(emitCliBannerMock).not.toHaveBeenCalled();
    expect(runRouteMock).not.toHaveBeenCalled();
    expect(loggingState.forceConsoleToStderr).toBe(false);
  });

  it.each([
    ["config get gateway.port", true, true],
    ["models status --json", false, true],
    ["agents", false, false],
  ] as const)(
    "selects output stream for %s (machine=%s)",
    async (command, machineOutput, stderr) => {
      const captured: boolean[] = [];
      runRouteMock.mockImplementationOnce(async () => {
        captured.push(loggingState.forceConsoleToStderr);
        return true;
      });

      await expect(
        tryRouteCli(["node", "openclaw", ...command.split(" ")], { machineOutput }),
      ).resolves.toBe(true);
      expect(ensureConfigReadyMock).not.toHaveBeenCalled();
      expect(runRouteMock).toHaveBeenCalledOnce();
      expect(captured).toEqual([stderr]);
      if (!stderr) {
        expect(loggingState.forceConsoleToStderr).toBe(false);
      }
    },
  );

  it("uses the last valid routed log level option for lines after an earlier one", async () => {
    const levels = () => [getFileLogLevel(), getConsoleSettings().level];
    expect(levels()).not.toContain("trace");
    await expect(
      tryRouteCli(["node", "openclaw", "--log-level", "debug", "status", "--log-level=trace"]),
    ).resolves.toBe(true);

    expect(ensureConfigReadyMock).not.toHaveBeenCalled();
    expect(runRouteMock).toHaveBeenCalledTimes(1);
    expect(process.env.OPENCLAW_LOG_LEVEL).toBe("trace");
    expect(levels()).toEqual(["trace", "trace"]);
  });

  it("routes tui, chat, and terminal directly without banner or full config preflight", async () => {
    await expect(
      tryRouteCli([
        "node",
        "openclaw",
        "tui",
        "--url",
        "ws://127.0.0.1:18789",
        "--session",
        "agent:main:work",
        "--thinking",
        "high",
        "--deliver",
        "--timeout-ms",
        "45000",
        "--history-limit",
        "100",
      ]),
    ).resolves.toBe(true);

    expect(emitCliBannerMock).not.toHaveBeenCalled();
    expect(ensureConfigReadyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        commandPath: expect.arrayContaining(["tui"]),
        validateConfigOnly: true,
      }),
    );
    expect(runTuiCliCommandMock).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({
        local: false,
        url: "ws://127.0.0.1:18789",
        session: "agent:main:work",
        thinking: "high",
        deliver: true,
        timeoutMs: "45000",
        historyLimit: "100",
      }),
      "tui",
    );

    vi.clearAllMocks();
    await expect(tryRouteCli(["node", "openclaw", "chat"])).resolves.toBe(true);
    expect(runTuiCliCommandMock).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({ local: false }),
      "chat",
    );

    vi.clearAllMocks();
    await expect(tryRouteCli(["node", "openclaw", "tui", "--unknown-flag"])).resolves.toBe(false);
    expect(runTuiCliCommandMock).not.toHaveBeenCalled();
  });
});
