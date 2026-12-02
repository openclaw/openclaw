import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StartupMaintenanceRequiredError } from "../../infra/startup-maintenance-required.js";
import { loggingState } from "../../logging/state.js";
import { defaultRuntime } from "../../runtime.js";
import { registerGatewayCli } from "../gateway-cli/register.js";
import { withConsoleLogsRoutedToStderrForJson } from "../json-output-mode.js";
import { registerPreActionHooks } from "./preaction.js";

const mocks = vi.hoisted(() => ({
  ensureConfigReady: vi.fn(async () => {}),
  routeLogsToStderr: vi.fn(),
  runGatewayCommand: vi.fn(),
}));

vi.mock("../../globals.js", () => ({ setVerbose: vi.fn() }));
vi.mock("../../runtime.js", () => ({
  defaultRuntime: { error: vi.fn(), exit: vi.fn(), log: vi.fn(), writeJson: vi.fn() },
}));
vi.mock("../../daemon/launchd.js", () => ({
  parkCurrentLaunchAgentForMaintenance: vi.fn(async () => false),
}));
vi.mock("../gateway-cli/run.js", () => ({
  runGatewayCommand: mocks.runGatewayCommand,
}));
vi.mock("../command-execution-startup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../command-execution-startup.js")>()),
  ensureCliExecutionBootstrap: vi.fn(async () => {}),
}));
vi.mock("../../logging/console.js", () => ({
  routeLogsToStderr: mocks.routeLogsToStderr,
}));
vi.mock("../banner.js", () => ({ emitCliBanner: vi.fn() }));
vi.mock("./config-guard.js", () => ({ ensureConfigReady: mocks.ensureConfigReady }));
vi.mock("../../plugins/runtime/runtime-registry-loader.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/runtime/runtime-registry-loader.js")>()),
  ensurePluginRegistryLoaded: vi.fn(),
}));
vi.mock("../state-dir-gateway-check.js", () => ({
  checkCliGatewayStateDir: vi.fn(async () => ({ kind: "allow" })),
}));

const originalArgv = [...process.argv];
const originalTitle = process.title;
const originalForceStderr = loggingState.forceConsoleToStderr;
const originalEarlyConsoleRoutingRestore = loggingState.earlyConsoleRoutingRestore;

describe("preaction output owner", () => {
  afterEach(() => {
    vi.clearAllMocks();
    process.argv = originalArgv;
    process.title = originalTitle;
    loggingState.forceConsoleToStderr = originalForceStderr;
    loggingState.earlyConsoleRoutingRestore = originalEarlyConsoleRoutingRestore;
  });

  it.each([
    {
      name: "plain-looking provider value",
      args: ["models", "auth", "list", "--provider", "--plain"],
    },
    {
      name: "ignored parent plain alias and plain-looking provider value",
      args: ["models", "--status-plain", "auth", "list", "--provider", "--plain"],
    },
  ])("restores human stdout for $name", async ({ args }) => {
    const program = new Command().name("openclaw").enablePositionalOptions();
    program
      .command("models")
      .option("--status-plain")
      .command("auth")
      .command("list")
      .option("--provider <id>")
      .action(() => {});

    registerPreActionHooks(program, "test");
    loggingState.forceConsoleToStderr = true;
    loggingState.earlyConsoleRoutingRestore = false;
    process.argv = ["node", "openclaw", ...args];

    await program.parseAsync(process.argv);

    expect(loggingState.forceConsoleToStderr).toBe(false);
    expect(mocks.routeLogsToStderr).not.toHaveBeenCalled();
  });
  it.each([
    { args: ["gateway", "run", "--json"], json: true },
    { args: ["gateway", "run"], json: false },
  ])("parses $args and preserves the maintenance failure boundary", async ({ args, json }) => {
    const token = "sk-abcdefghijklmnopqrstuv";
    const message = `Offline migration required. Authorization: Bearer ${token}`;
    const refusal = new StartupMaintenanceRequiredError("state-migrations", message);
    const program = new Command().name("openclaw").exitOverride();
    registerGatewayCli(program);
    registerPreActionHooks(program, "test");
    mocks.runGatewayCommand.mockRejectedValueOnce(refusal);
    process.argv = ["node", "openclaw", ...args];
    vi.mocked(defaultRuntime.exit).mockImplementationOnce(() => {
      throw new Error("maintenance-exit-78");
    });

    await withConsoleLogsRoutedToStderrForJson(
      process.argv,
      () => expect(program.parseAsync(process.argv)).rejects.toThrow("maintenance-exit-78"),
      { restoreChanges: true },
    );

    expect(defaultRuntime.exit).toHaveBeenCalledExactlyOnceWith(78);
    expect(defaultRuntime.error).toHaveBeenCalledWith(
      expect.stringContaining("Offline migration required"),
    );
    expect(defaultRuntime.log).not.toHaveBeenCalled();
    if (json) {
      expect(mocks.routeLogsToStderr).toHaveBeenCalled();
      expect(defaultRuntime.writeJson).toHaveBeenCalledExactlyOnceWith({
        ok: false,
        error: {
          type: "cli_error",
          code: "gateway.maintenance_required",
          kind: "state-migrations",
          message: expect.stringContaining("Offline migration required. Authorization: Bearer"),
          maintenance: { version: 1, direction: "unknown", stores: [], action: "diagnostics" },
        },
      });
      expect(JSON.stringify(vi.mocked(defaultRuntime.writeJson).mock.calls)).not.toContain(token);
      expect(vi.mocked(defaultRuntime.writeJson).mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(defaultRuntime.exit).mock.invocationCallOrder[0],
      );
    } else {
      expect(mocks.routeLogsToStderr).not.toHaveBeenCalled();
      expect(defaultRuntime.writeJson).not.toHaveBeenCalled();
    }
    expect(refusal.message).toBe(message);
  });

  it.each([
    { args: ["gateway", "auth-token", "--show", "--json"] },
    { args: ["gateway", "--json", "auth-token", "--show"] },
  ])("does not grant JSON mode to a human-only Gateway sibling: $args", async ({ args }) => {
    const program = new Command()
      .name("openclaw")
      .exitOverride()
      .configureOutput({ writeErr: vi.fn() });
    registerGatewayCli(program);
    registerPreActionHooks(program, "test");
    process.argv = ["node", "openclaw", ...args];

    await expect(program.parseAsync(process.argv)).rejects.toMatchObject({
      code: "commander.unknownOption",
    });

    expect(mocks.runGatewayCommand).not.toHaveBeenCalled();
    expect(defaultRuntime.writeJson).not.toHaveBeenCalled();
  });
});
