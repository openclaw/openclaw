// Help cold import tests cover root help output without loading heavy command modules.
import { Command } from "commander";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "../test-utils/prepare-compiled-subprocesses.js";

const loaded = vi.hoisted(() => {
  const modules = new Set<string>();
  return {
    modules,
    mark(name: string) {
      modules.add(name);
      return {};
    },
  };
});

// mock-isolation: Detect gateway run imports without loading its dependencies.
vi.mock("./gateway-cli/run.js", () => loaded.mark("gateway-run-runtime"));
// mock-isolation: Detect gateway call imports without loading its dependencies.
vi.mock("./gateway-rpc.runtime.js", () => loaded.mark("gateway-call-runtime"));
// mock-isolation: Detect gateway transport imports without loading its dependencies.
vi.mock("../gateway/call.js", () => loaded.mark("gateway-transport-runtime"));
// mock-isolation: Detect cli progress imports without loading its dependencies.
vi.mock("./progress.js", () => loaded.mark("cli-progress-runtime"));
vi.mock("../runtime.js", () => {
  loaded.mark("default-runtime");
  return {
    defaultRuntime: {
      error: vi.fn(),
      exit: vi.fn(),
      log: vi.fn(),
      writeJson: vi.fn(),
      writeStdout: vi.fn(),
    },
  };
});

// mock-isolation: Detect doctor imports without loading its dependencies.
vi.mock("../commands/doctor.js", () => loaded.mark("doctor-command"));
// mock-isolation: Detect dashboard imports without loading its dependencies.
vi.mock("../commands/dashboard.js", () => loaded.mark("dashboard-command"));
// mock-isolation: Detect reset imports without loading its dependencies.
vi.mock("../commands/reset.js", () => loaded.mark("reset-command"));
// mock-isolation: Detect uninstall imports without loading its dependencies.
vi.mock("../commands/uninstall.js", () => loaded.mark("uninstall-command"));
// mock-isolation: Detect status imports without loading its dependencies.
vi.mock("../commands/status.js", () => loaded.mark("status-command"));
// mock-isolation: Detect health imports without loading its dependencies.
vi.mock("../commands/health.js", () => loaded.mark("health-command"));
// mock-isolation: Detect sessions imports without loading its dependencies.
vi.mock("../commands/sessions.js", () => loaded.mark("sessions-command"));
// mock-isolation: Detect sessions cleanup imports without loading its dependencies.
vi.mock("../commands/sessions-cleanup.js", () => loaded.mark("sessions-cleanup-command"));
// mock-isolation: Detect export trajectory imports without loading its dependencies.
vi.mock("../commands/export-trajectory.js", () => loaded.mark("export-trajectory-command"));
// mock-isolation: Detect configure imports without loading its dependencies.
vi.mock("../commands/configure.commands.js", () => loaded.mark("configure-command"));
// mock-isolation: Detect configure wizard imports without loading its dependencies.
vi.mock("../commands/configure.wizard.js", () => loaded.mark("configure-wizard"));
// mock-isolation: Detect onboard imports without loading its dependencies.
vi.mock("../commands/onboard.js", () => loaded.mark("onboard-command"));
// mock-isolation: Detect setup imports without loading its dependencies.
vi.mock("../commands/setup.js", () => loaded.mark("setup-command"));
// mock-isolation: Detect agent via gateway imports without loading its dependencies.
vi.mock("../commands/agent-via-gateway.js", () => loaded.mark("agent-via-gateway-command"));
// mock-isolation: Detect agent exec imports without loading its dependencies.
vi.mock("../commands/agent-exec.js", () => loaded.mark("agent-exec-command"));
// mock-isolation: Detect agents add imports without loading its dependencies.
vi.mock("../commands/agents.commands.add.js", () => loaded.mark("agents-add-command"));
// mock-isolation: Detect agents bind imports without loading its dependencies.
vi.mock("../commands/agents.commands.bind.js", () => loaded.mark("agents-bind-command"));
// mock-isolation: Detect agents delete imports without loading its dependencies.
vi.mock("../commands/agents.commands.delete.js", () => loaded.mark("agents-delete-command"));
// mock-isolation: Detect agents identity imports without loading its dependencies.
vi.mock("../commands/agents.commands.identity.js", () => loaded.mark("agents-identity-command"));

// mock-isolation: detect cold import without loading the action module.
vi.mock("../commands/agents.commands.blobster.js", () => loaded.mark("agents-blobster-command"));
// mock-isolation: Detect agents list imports without loading its dependencies.
vi.mock("../commands/agents.commands.list.js", () => loaded.mark("agents-list-command"));
vi.mock("@clack/prompts", () => loaded.mark("clack-prompts"));
// mock-isolation: Detect secrets apply imports without loading its dependencies.
vi.mock("../secrets/apply.js", () => loaded.mark("secrets-apply-runtime"));
// mock-isolation: Detect secrets audit imports without loading its dependencies.
vi.mock("../secrets/audit.js", () => loaded.mark("secrets-audit-runtime"));
// mock-isolation: Detect secrets configure imports without loading its dependencies.
vi.mock("../secrets/configure.js", () => loaded.mark("secrets-configure-runtime"));
// mock-isolation: Detect secrets plan imports without loading its dependencies.
vi.mock("../secrets/plan.js", () => loaded.mark("secrets-plan-runtime"));

function makeProgram(): Command {
  const program = new Command();
  program.name("openclaw");
  program.exitOverride();
  return program;
}

async function expectHelpExit(program: Command, argv: string[]): Promise<void> {
  await expect(program.parseAsync(argv, { from: "user" })).rejects.toMatchObject({
    exitCode: 0,
  });
}

describe("subcommand help cold imports", () => {
  beforeEach(() => {
    vi.resetModules();
    loaded.modules.clear();
  });

  it("keeps gateway help out of gateway action/runtime modules", async () => {
    const { registerGatewayCli } = await import("./gateway-cli/register.js");
    const program = makeProgram();

    registerGatewayCli(program);
    await expectHelpExit(program, ["gateway", "--help"]);

    expect(loaded.modules).not.toContain("gateway-run-runtime");
    expect(loaded.modules).not.toContain("gateway-call-runtime");
    expect(loaded.modules).not.toContain("gateway-transport-runtime");
    expect(loaded.modules).not.toContain("cli-progress-runtime");
  });

  it("keeps maintenance help out of command action modules", async () => {
    const { registerMaintenanceCommands } = await import("./program/register.maintenance.js");
    const program = makeProgram();

    registerMaintenanceCommands(program);
    await expectHelpExit(program, ["doctor", "--help"]);

    expect(loaded.modules).not.toContain("doctor-command");
    expect(loaded.modules).not.toContain("dashboard-command");
    expect(loaded.modules).not.toContain("reset-command");
    expect(loaded.modules).not.toContain("uninstall-command");
  });

  it("keeps status and health help out of command action modules", async () => {
    const { registerStatusHealthSessionsCommands } =
      await import("./program/register.status-health-sessions.js");
    const program = makeProgram();

    registerStatusHealthSessionsCommands(program);
    await expectHelpExit(program, ["status", "--help"]);
    await expectHelpExit(program, ["health", "--help"]);

    expect(loaded.modules).not.toContain("status-command");
    expect(loaded.modules).not.toContain("health-command");
    expect(loaded.modules).not.toContain("sessions-command");
    expect(loaded.modules).not.toContain("sessions-cleanup-command");
    expect(loaded.modules).not.toContain("export-trajectory-command");
  });

  it("keeps configure help out of configure action/wizard modules", async () => {
    const { registerConfigureCommand } = await import("./program/register.configure.js");
    const program = makeProgram();

    registerConfigureCommand(program);
    await expectHelpExit(program, ["configure", "--help"]);

    expect(loaded.modules).not.toContain("configure-command");
    expect(loaded.modules).not.toContain("configure-wizard");
    expect(loaded.modules).not.toContain("default-runtime");
  });

  it("keeps setup help out of setup and onboard action modules", async () => {
    const { registerSetupCommand } = await import("./program/register.setup.js");
    const program = makeProgram();

    registerSetupCommand(program);
    await expectHelpExit(program, ["setup", "--help"]);

    expect(loaded.modules).not.toContain("setup-command");
    expect(loaded.modules).not.toContain("onboard-command");
    expect(loaded.modules).not.toContain("default-runtime");
  });

  it("keeps onboard help out of onboard action modules", async () => {
    const { registerOnboardCommand } = await import("./program/register.onboard.js");
    const program = makeProgram();

    registerOnboardCommand(program);
    await expectHelpExit(program, ["onboard", "--help"]);

    expect(loaded.modules).not.toContain("onboard-command");
    expect(loaded.modules).not.toContain("default-runtime");
  });

  it.each(["agent", "agent exec", "agents", "agents render-blobster"])(
    "keeps %s help out of agent action modules",
    async (command) => {
      const { registerAgentsCommands } = await import("./program/register.agent.js");
      const { registerAgentTurnCommand } = await import("./program/register.agent-turn.js");
      const program = makeProgram();

      registerAgentTurnCommand(program, { agentChannelOptions: "last|telegram|discord" });
      registerAgentsCommands(program);
      await expectHelpExit(program, [...command.split(" "), "--help"]);

      expect(loaded.modules).not.toContain("agent-via-gateway-command");
      expect(loaded.modules).not.toContain("agent-exec-command");
      expect(loaded.modules).not.toContain("agents-add-command");
      expect(loaded.modules).not.toContain("agents-bind-command");
      expect(loaded.modules).not.toContain("agents-delete-command");
      expect(loaded.modules).not.toContain("agents-identity-command");
      expect(loaded.modules).not.toContain("agents-blobster-command");
      expect(loaded.modules).not.toContain("agents-list-command");
      expect(loaded.modules).not.toContain("default-runtime");
    },
  );

  it("keeps secrets help out of secrets action modules", async () => {
    const { registerSecretsCli } = await import("./secrets-cli.js");
    const program = makeProgram();

    registerSecretsCli(program);
    await expectHelpExit(program, ["secrets", "--help"]);

    expect(loaded.modules).not.toContain("clack-prompts");
    expect(loaded.modules).not.toContain("secrets-apply-runtime");
    expect(loaded.modules).not.toContain("secrets-audit-runtime");
    expect(loaded.modules).not.toContain("secrets-configure-runtime");
    expect(loaded.modules).not.toContain("secrets-plan-runtime");
  });
});
