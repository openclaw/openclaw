import "../../test-utils/prepare-compiled-subprocesses.js";
import { Command } from "commander";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ExpectedCliError } from "../expected-cli-error.js";
import { OpenClawCommand } from "./openclaw-command.js";
import { registerAgentTurnCommand } from "./register.agent-turn.js";
import { registerAgentsCommands } from "./register.agent.js";
import { registerBackupCommand } from "./register.backup.js";
import { registerMigrateCommand } from "./register.migrate.js";

const mocks = vi.hoisted(() => ({
  agent: vi.fn(),
  exec: vi.fn(),
  add: vi.fn(),
  bindings: vi.fn(),
  bind: vi.fn(),
  delete: vi.fn(),
  list: vi.fn(),
  verbose: vi.fn(),
  runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
}));

// mock-isolation: CLI parsing must not connect to a real Gateway or execute an agent.
vi.mock("../../commands/agent-via-gateway.js", () => ({ agentCliCommand: mocks.agent }));
// mock-isolation: CLI parsing must not execute local agent turns.
vi.mock("../../commands/agent-exec.js", () => ({
  prepareAgentExecCommand:
    (...args: unknown[]) =>
    () =>
      mocks.exec(...args),
}));
// mock-isolation: CLI parsing must not create persisted agents.
vi.mock("../../commands/agents.commands.add.js", () => ({ agentsAddCommand: mocks.add }));
vi.mock("../../commands/agents.commands.bind.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../commands/agents.commands.bind.js")>()),
  agentsBindingsCommand: mocks.bindings,
  agentsUpdateBindingsCommand: mocks.bind,
}));

// mock-isolation: CLI parsing must not delete persisted agents.
vi.mock("../../commands/agents.commands.delete.js", () => ({ agentsDeleteCommand: mocks.delete }));

// mock-isolation: Agent enumeration is a controlled command collaborator.
vi.mock("../../commands/agents.commands.list.js", () => ({ agentsListCommand: mocks.list }));
// mock-isolation: Argument parsing must not mutate process-wide verbosity.
vi.mock("../../global-state.js", () => ({ setVerbose: mocks.verbose }));
vi.mock("../../runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime.js")>()),
  defaultRuntime: mocks.runtime,
}));

// mock-isolation: One-shot command output must not exit the test process.
vi.mock("../one-shot-exit.js", () => ({ requestExitAfterOneShotOutput: () => undefined }));

const handlers = vi.hoisted(() => ({
  create: vi.fn(),
  verify: vi.fn(),
  restore: vi.fn(),
  gitLog: vi.fn(),
  gitRestore: vi.fn(),
  gitVerify: vi.fn(),
  sqliteCreate: vi.fn(),
  sqliteList: vi.fn(),
  sqliteRestore: vi.fn(),
  sqliteVerify: vi.fn(),
}));

// mock-isolation: argument parsing must not create real backup archives.
vi.mock("../../commands/backup.js", () => ({ backupCreateCommand: handlers.create }));
// mock-isolation: argument parsing must not open repositories or launch backup workers.
vi.mock("../../commands/backup-git.js", () => ({
  backupGitLogCommand: handlers.gitLog,
  backupGitRestoreCommand: handlers.gitRestore,
  backupGitVerifyCommand: handlers.gitVerify,
}));
// mock-isolation: argument parsing must not restore or overwrite operator data.
vi.mock("../../commands/backup-restore.js", () => ({ backupRestoreCommand: handlers.restore }));
// mock-isolation: argument parsing must not read real backup archives.
vi.mock("../../commands/backup-verify.js", () => ({ backupVerifyCommand: handlers.verify }));
// mock-isolation: argument parsing must not open database owners or backup workers.
vi.mock("../../commands/backup-sqlite.js", () => ({
  backupSqliteCreateCommand: handlers.sqliteCreate,
  backupSqliteListCommand: handlers.sqliteList,
  backupSqliteRestoreCommand: handlers.sqliteRestore,
  backupSqliteVerifyCommand: handlers.sqliteVerify,
}));

const { agent, exec, runtime } = mocks;

async function runCli(args: string[]) {
  const program = new Command().enablePositionalOptions();
  registerAgentTurnCommand(program, { agentChannelOptions: "last|telegram|discord" });
  registerAgentsCommands(program);
  await program.parseAsync(args, { from: "user" });
}

beforeEach(() => {
  vi.resetAllMocks();
  exec.mockResolvedValue({ exitCode: 0 });
});

describe("agent command registration", () => {
  it("normalizes explicit verbosity", async () => {
    await runCli("agent --message hi --verbose ON --json".split(" "));
    expect(mocks.verbose).toHaveBeenCalledWith(true);
    expect(agent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "hi", verbose: "ON", json: true }),
      runtime,
    );
  });

  it("resolves parent and leaf exec options", async () => {
    const overrides = ['{"tools":{"deny":["exec"]}}', '{"tools":{"deny":[]}}'];
    await runCli([
      ..."agent --timeout 30 exec fix --timeout 120".split(" "),
      ...overrides.flatMap((value) => ["--config-override", value]),
    ]);
    expect(exec).toHaveBeenCalledWith(
      "fix",
      expect.objectContaining({ timeout: "120", configOverride: overrides }),
      runtime,
    );
    expect(agent).not.toHaveBeenCalled();
  });

  it.each([
    ["agent exec fix", undefined],
    ["agent --timeout 30 exec fix", "30"],
  ])("resolves agent exec's deadline for %s", async (args, timeout) => {
    await runCli(args.split(" "));
    expect(exec).toHaveBeenCalledWith("fix", expect.objectContaining({ timeout }), runtime);
  });

  it("selects agent creation posture", async () => {
    const options = { name: "beta", bind: ["telegram", "discord:acct"], nonInteractive: true };
    await runCli(
      "agents add beta --workspace /tmp/ws --bind telegram --bind discord:acct --non-interactive --json".split(
        " ",
      ),
    );
    expect(mocks.add).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(options), {
      hasAutomationFlags: true,
    });
  });

  it.each([
    ["", mocks.list, {}],
    ["bindings --agent ops --json", mocks.bindings, { agent: "ops" }],
    [
      "bind --agent ops --bind matrix:ops --bind telegram --json",
      mocks.bind,
      { agent: "ops", bind: ["matrix:ops", "telegram"] },
      "bind",
    ],
    [
      "unbind --agent ops --all --json",
      mocks.bind,
      { agent: "ops", bind: [], all: true },
      "unbind",
    ],
    ["delete worker-a --force --json", mocks.delete, { id: "worker-a", force: true }],
  ] as const)(
    "dispatches agents %s",
    async (args, command, options, operation?: "bind" | "unbind") => {
      await runCli(["agents", ...(args ? args.split(" ") : [])]);
      expect(command).toHaveBeenCalledExactlyOnceWith(
        ...(operation ? [operation] : []),
        expect.objectContaining(options),
      );
    },
  );

  it.each(["", "help"])("prints help for agents team %s", async (subcommand) => {
    const previousExitCode = process.exitCode;
    const stdout: string[] = [];
    const stderr: string[] = [];
    const program = new Command()
      .name("openclaw")
      .exitOverride()
      .configureOutput({
        writeOut: (text) => stdout.push(text),
        writeErr: (text) => stderr.push(text),
      });
    registerAgentsCommands(program);
    try {
      process.exitCode = subcommand ? undefined : 1;
      const parsed = program.parseAsync(
        subcommand ? ["agents", "team", subcommand] : ["agents", "team"],
        { from: "user" },
      );
      if (subcommand) {
        await expect(parsed).rejects.toMatchObject({ code: "commander.help", exitCode: 0 });
      } else {
        await parsed;
        expect(process.exitCode).toBe(0);
      }
      expect(stdout.join("")).toContain("Usage: openclaw agents team [options] [command]");
      expect(stdout.join("")).toContain("  help [command]");
      expect(stdout.join("")).toContain("create");
      expect(stderr).toEqual([]);
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it("renders Gateway request failures without internal class names", async () => {
    const message =
      "The selected model was not found by the provider. Check the model id or choose a different model.";
    agent.mockRejectedValueOnce(
      Object.assign(new Error(message), {
        name: "GatewayClientRequestError",
        code: "UNAVAILABLE",
        gatewayCode: "UNAVAILABLE",
        details: { reason: "model_not_found" },
      }),
    );
    await runCli("agent --message hello --json".split(" "));
    expect(runtime.error).toHaveBeenCalledWith(message);
    expect(runtime.exit).toHaveBeenCalledWith(1);
  });
});

describe("backup registration", () => {
  const gitOptions = { repository: "/repo", ref: "HEAD", global: false };
  async function parse(args: string) {
    const program = new Command().exitOverride().configureOutput({ writeErr: () => {} });
    registerBackupCommand(program);
    await program.parseAsync(["backup", ...args.split(" ")], { from: "user" });
  }

  it.each([
    [
      "create --output /repo --json --dry-run",
      handlers.create,
      { dryRun: true, verify: false, onlyConfig: false, includeWorkspace: true },
    ],
    ["verify /backup.tgz --json", handlers.verify, { archive: "/backup.tgz" }],
    [
      "restore /backup.tgz --target /restored --json",
      handlers.restore,
      { archive: "/backup.tgz", target: "/restored" },
    ],
    [
      "sqlite create --global --repository /repo --json",
      handlers.sqliteCreate,
      { global: true, repository: "/repo" },
    ],
    ["sqlite list --repository /repo --json", handlers.sqliteList, { repository: "/repo" }],
    [
      "git restore --repository /repo --store team-reports --target /restored.sqlite --json",
      handlers.gitRestore,
      { ...gitOptions, store: "team-reports", target: "/restored.sqlite" },
    ],
    [
      "git verify --repository /repo --store workboard --json",
      handlers.gitVerify,
      { ...gitOptions, store: "workboard" },
    ],
    ["sqlite verify s --scratch t --json", handlers.sqliteVerify, { scratch: "t" }, "s"],
    ["sqlite restore s --target t --json", handlers.sqliteRestore, { target: "t" }, "s"],
  ] as const)("dispatches backup %s", async (args, command, options, snapshot?: string) => {
    await parse(args);
    expect(command).toHaveBeenCalledExactlyOnceWith(
      runtime,
      ...(snapshot ? [snapshot] : []),
      expect.objectContaining(options),
    );
  });

  it.each([
    [
      "git log --repository /repo --limit 1oops",
      handlers.gitLog,
      "--limit must be a positive integer.",
    ],
    ["verify x --namespace n --json", handlers.verify, ExpectedCliError],
    ["verify x --namespace= --json", handlers.verify, ExpectedCliError],
    ["restore x --target t --namespace= --json", handlers.restore, ExpectedCliError],
  ] as const)(
    "rejects invalid backup options before dispatch: %s",
    async (args, command, error) => {
      await expect(parse(args)).rejects.toThrow(error);
      expect(command).not.toHaveBeenCalled();
    },
  );

  it.each(["", "help"])("prints help for backup %s", async (subcommand) => {
    const previousExitCode = process.exitCode;
    const stdout: string[] = [];
    const stderr: string[] = [];
    const program = new Command()
      .name("openclaw")
      .exitOverride()
      .configureOutput({
        writeOut: (text) => stdout.push(text),
        writeErr: (text) => stderr.push(text),
      });
    registerBackupCommand(program);
    try {
      process.exitCode = subcommand ? undefined : 1;
      const parsed = program.parseAsync(subcommand ? ["backup", subcommand] : ["backup"], {
        from: "user",
      });
      if (subcommand) {
        await expect(parsed).rejects.toMatchObject({ code: "commander.help", exitCode: 0 });
      } else {
        await parsed;
        expect(process.exitCode).toBe(0);
      }
      expect(stdout.join("")).toContain("Usage: openclaw backup [options] [command]");
      expect(stdout.join("")).toContain("  help [command]");
      expect(stderr).toEqual([]);
    } finally {
      process.exitCode = previousExitCode;
    }
  });
});

const commands = vi.hoisted(() => ({
  migrateApplyCommand: vi.fn(),
  migrateDefaultCommand: vi.fn(),
  migrateListCommand: vi.fn(),
  migratePlanCommand: vi.fn(),
}));
// mock-isolation: route parsing must not import credentials or mutate real migration state.
vi.mock("../../commands/migrate.js", () => commands);

async function runMigrate(args: string): Promise<void> {
  const program = new OpenClawCommand();
  program.enablePositionalOptions();
  registerMigrateCommand(program);
  await program.parseAsync(["migrate", ...args.split(" ")], { from: "user" });
}

describe("registered migration routes", () => {
  it.each([
    [
      "codex --agent research --item auth:openai --dry-run",
      commands.migrateDefaultCommand,
      { targetAgentId: "research", itemIds: ["auth:openai"], dryRun: true },
    ],
    [
      "--from /tmp/source --skill alpha --plugin beta --include-secrets --overwrite --json --no-auth-credentials plan hermes",
      commands.migratePlanCommand,
      {
        provider: "hermes",
        source: "/tmp/source",
        skills: ["alpha"],
        plugins: ["beta"],
        includeSecrets: true,
        overwrite: true,
        json: true,
        authCredentials: false,
      },
    ],
    [
      "--yes --no-backup --force --backup-output /tmp/backup.tgz --no-auth-credentials apply hermes",
      commands.migrateApplyCommand,
      {
        provider: "hermes",
        yes: true,
        noBackup: true,
        force: true,
        backupOutput: "/tmp/backup.tgz",
        authCredentials: false,
      },
    ],
    [
      "apply hermes --yes",
      commands.migrateApplyCommand,
      { noBackup: false, authCredentials: true },
    ],
    [
      "--from /tmp/parent --agent parent --skill parent --item auth:parent apply hermes --from /tmp/child --agent child --skill child --item auth:child --no-backup --no-auth-credentials --force --yes",
      commands.migrateApplyCommand,
      {
        source: "/tmp/child",
        targetAgentId: "child",
        skills: ["child"],
        itemIds: ["auth:child"],
        noBackup: true,
        authCredentials: false,
      },
    ],
  ])("resolves migration options for %s", async (args, command, options) => {
    await runMigrate(args);
    expect(command).toHaveBeenCalledExactlyOnceWith(runtime, expect.objectContaining(options));
  });

  it("inherits parent JSON into list", async () => {
    await runMigrate("--json list");
    expect(commands.migrateListCommand).toHaveBeenCalledExactlyOnceWith(runtime, { json: true });
  });

  it.each(["item", "skill", "plugin"])("rejects blank --%s before apply", async (flag) => {
    await expect(runMigrate(`apply hermes --yes --overwrite --${flag}=`)).rejects.toThrow(
      `--${flag} must not be blank`,
    );
    expect(commands.migrateApplyCommand).not.toHaveBeenCalled();
  });

  it("rejects a parent dry-run before apply can mutate", async () => {
    const cliProfile = await import("../profile.js");
    using _ = vi.spyOn(cliProfile, "getSelectedCliProfile").mockReturnValue("work");
    await runMigrate("--dry-run apply hermes --yes");
    expect(commands.migrateApplyCommand).not.toHaveBeenCalled();
    expect(runtime.error).toHaveBeenCalledWith(
      expect.stringContaining("--dry-run is not supported for `openclaw migrate apply`"),
    );
    expect(runtime.error).toHaveBeenCalledWith(
      expect.stringContaining(
        "`openclaw --profile work migrate plan hermes` or `openclaw --profile work migrate hermes --dry-run`",
      ),
    );
    expect(runtime.exit).toHaveBeenCalledWith(1);
  });
});
