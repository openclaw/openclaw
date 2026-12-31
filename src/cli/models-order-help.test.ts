import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExitError } from "../runtime.js";
import { registerModelsCli } from "./models-cli.js";
import { OpenClawCommand } from "./program/openclaw-command.js";
import { registerPreActionHooks } from "./program/preaction.js";

const configReadyMock = vi.hoisted(() => vi.fn(async () => {}));

// mock-isolation: Drive the real config-guard call boundary without touching live state or config files.
vi.mock("./program/config-guard.js", () => ({ ensureConfigReady: configReadyMock }));
// mock-isolation: Observe banner emission only when startup presentation runs.
vi.mock("./banner.js", () => ({ emitCliBanner: vi.fn() }));
// mock-isolation: Keep gateway state-dir checks inside the unit boundary.
vi.mock("./state-dir-gateway-check.js", () => ({
  checkCliGatewayStateDir: vi.fn(async () => ({ kind: "allow" })),
}));

const tempDirs: string[] = [];
afterEach(() => {
  vi.clearAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeInvalidConfigPath() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "models-order-help-test-"));
  tempDirs.push(root);
  const configPath = path.join(root, "openclaw.json");
  fs.writeFileSync(configPath, '{"unknownTopLevelKeyForTest": true}\n');
  return configPath;
}

function buildProgram() {
  const program = new OpenClawCommand()
    .name("openclaw")
    .enablePositionalOptions()
    .exitOverride()
    .option("--log-level <level>");
  const stdout: string[] = [];
  const stderr: string[] = [];
  program.configureOutput({
    writeOut: (text) => stdout.push(text),
    writeErr: (text) => stderr.push(text),
  });
  registerModelsCli(program);
  registerPreActionHooks(program, "9.9.9-test");
  return { program, stdout, stderr };
}

describe("models auth order help", () => {
  it.each(["", "help"])("prints help for models auth order %s", async (subcommand) => {
    const previousExitCode = process.exitCode;
    const { program, stdout, stderr } = buildProgram();
    try {
      process.exitCode = subcommand ? undefined : 1;
      const parsed = program.parseAsync(
        subcommand ? ["models", "auth", "order", subcommand] : ["models", "auth", "order"],
        { from: "user" },
      );
      if (subcommand) {
        await expect(parsed).rejects.toMatchObject({ code: "commander.help", exitCode: 0 });
      } else {
        await parsed;
        expect(process.exitCode).toBe(0);
      }
      expect(stdout.join("")).toContain("Usage: openclaw models auth order [options] [command]");
      expect(stdout.join("")).toContain("  help [command]");
      expect(stdout.join("")).toContain("get");
      expect(stdout.join("")).toContain("set");
      expect(stdout.join("")).toContain("clear");
      expect(stderr).toEqual([]);
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it.each([
    ["bare", ["models", "auth", "order"]],
    ["models --agent before order", ["models", "--agent", "worker", "auth", "order"]],
    ["global --log-level after order", ["models", "auth", "order", "--log-level", "debug"]],
  ])("skips invalid-config bootstrap via parseAsync for %s", async (_label, userArgs) => {
    const configPath = makeInvalidConfigPath();
    const previousExitCode = process.exitCode;
    const previousArgv = [...process.argv];
    const previousConfigPath = process.env.OPENCLAW_CONFIG_PATH;
    const previousStateDir = process.env.OPENCLAW_STATE_DIR;

    // run-main.ts moves trailing --log-level <value> to the root before parseAsync,
    // while preAction still sees the original process.argv.
    const parseArgs = userArgs.includes("--log-level")
      ? ["--log-level", "debug", ...userArgs.slice(0, -2)]
      : userArgs;
    const { program, stdout, stderr } = buildProgram();

    try {
      process.exitCode = undefined;
      process.argv = ["node", "openclaw", ...userArgs];
      process.env.OPENCLAW_CONFIG_PATH = configPath;
      process.env.OPENCLAW_STATE_DIR = path.join(path.dirname(configPath), "state");
      await program.parseAsync(parseArgs, { from: "user" });

      expect(process.exitCode).toBe(0);
      expect(stdout.join("")).toContain("Usage: openclaw models auth order [options] [command]");
      expect(stderr).toEqual([]);
      expect(configReadyMock).not.toHaveBeenCalled();
    } finally {
      process.exitCode = previousExitCode;
      process.argv = previousArgv;
      if (previousConfigPath === undefined) delete process.env.OPENCLAW_CONFIG_PATH;
      else process.env.OPENCLAW_CONFIG_PATH = previousConfigPath;
      if (previousStateDir === undefined) delete process.env.OPENCLAW_STATE_DIR;
      else process.env.OPENCLAW_STATE_DIR = previousStateDir;
    }
  });

  it("distinguishes parser rejections from config-guard rejection via parseAsync", async () => {
    const configPath = makeInvalidConfigPath();
    const previousArgv = [...process.argv];
    const previousConfigPath = process.env.OPENCLAW_CONFIG_PATH;
    configReadyMock.mockRejectedValueOnce(new ExitError(1));
    const { program, stdout } = buildProgram();

    try {
      process.argv = ["node", "openclaw", "models", "auth", "order", "nope"];
      process.env.OPENCLAW_CONFIG_PATH = configPath;
      // 1. Unknown subcommand is rejected by the parser before config validation runs.
      await expect(
        program.parseAsync(["models", "auth", "order", "nope"], { from: "user" }),
      ).rejects.toMatchObject({ code: "commander.unknownCommand", exitCode: 1 });
      expect(configReadyMock).not.toHaveBeenCalled();

      // 2. Excess operands are rejected by the parser before config validation runs.
      await expect(
        program.parseAsync(["models", "auth", "order", "get", "--provider", "openai", "extra"], {
          from: "user",
        }),
      ).rejects.toMatchObject({ code: "commander.excessArguments", exitCode: 1 });
      expect(configReadyMock).not.toHaveBeenCalled();
      expect(stdout).toEqual([]);

      // 3. Real leaf with valid parser arguments reaches the config guard and fails with exit 1.
      process.argv = ["node", "openclaw", "models", "auth", "order", "get", "--provider", "openai"];
      await expect(
        program.parseAsync(["models", "auth", "order", "get", "--provider", "openai"], {
          from: "user",
        }),
      ).rejects.toBeInstanceOf(ExitError);
      expect(configReadyMock).toHaveBeenCalledTimes(1);
      expect(configReadyMock).toHaveBeenCalledWith(
        expect.objectContaining({ commandPath: ["models", "auth", "order", "get"] }),
      );
    } finally {
      process.argv = previousArgv;
      if (previousConfigPath === undefined) delete process.env.OPENCLAW_CONFIG_PATH;
      else process.env.OPENCLAW_CONFIG_PATH = previousConfigPath;
    }
  });
});
