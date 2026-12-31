import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it } from "vitest";
import { registerModelsCli } from "./models-cli.js";
import { applyParentDefaultHelpAction } from "./program/parent-default-help.js";
import { registerPreActionHooks } from "./program/preaction.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("models auth order help", () => {
  it.each(["", "help"])("prints help for models auth order %s", async (subcommand) => {
    const previousExitCode = process.exitCode;
    const stdout: string[] = [];
    const stderr: string[] = [];
    const program = new Command()
      .name("openclaw")
      .enablePositionalOptions()
      .exitOverride()
      .configureOutput({
        writeOut: (text) => stdout.push(text),
        writeErr: (text) => stderr.push(text),
      });
    registerModelsCli(program);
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

  it("skips invalid-config bootstrap for bare models auth order but keeps leaf config guard", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "models-order-help-test-"));
    tempDirs.push(root);
    const configPath = path.join(root, "openclaw.json");
    fs.writeFileSync(configPath, '{"unknownTopLevelKeyForTest": true}\n');

    const parser = new Command().name("openclaw").enablePositionalOptions().exitOverride();
    parser.configureOutput({ writeOut: () => {}, writeErr: () => {} });
    const models = parser.command("models").option("--agent <id>");
    const auth = models.command("auth").option("--agent <id>");
    const order = auth.command("order").description("Order");
    applyParentDefaultHelpAction(order.helpCommand(true));
    const getLeaf = order
      .command("get")
      .requiredOption("--provider <name>")
      .action(() => {});
    order.action(() => {});
    registerPreActionHooks(parser, "9.9.9-test");

    const hook = (
      parser as unknown as {
        _lifeCycleHooks?: { preAction?: Array<Parameters<Command["hook"]>[1]> };
      }
    )["_lifeCycleHooks"]?.preAction?.[0];
    if (!hook) {
      throw new Error("missing preAction hook");
    }

    const previousArgv = [...process.argv];
    const previousCfg = process.env.OPENCLAW_CONFIG_PATH;
    const previousState = process.env.OPENCLAW_STATE_DIR;
    const originalExit = process.exit.bind(process);
    (process as unknown as { exit: (code?: number) => never }).exit = ((code?: number) => {
      throw new Error(`__caught_process_exit_${code}`);
    }) as never;

    const runHook = async (target: Command, argv: string[]) => {
      process.argv = ["node", "openclaw", ...argv];
      process.env.OPENCLAW_CONFIG_PATH = configPath;
      process.env.OPENCLAW_STATE_DIR = path.join(root, "state");
      try {
        await hook(target, target);
        return "reached";
      } catch (error) {
        return `blocked:${String((error as Error)?.message ?? error).slice(0, 40)}`;
      }
    };

    try {
      for (const args of [
        ["models", "auth", "order"],
        ["models", "--agent", "worker", "auth", "order"],
      ]) {
        const result = await runHook(order, args);
        expect(result).toBe("reached");
      }

      for (const args of [
        ["models", "auth", "order", "get", "--provider", "openai"],
        ["models", "auth", "order", "extra-operand"],
      ]) {
        const result = await runHook(getLeaf, args);
        expect(result).not.toBe("reached");
      }
    } finally {
      (process as unknown as { exit: typeof process.exit }).exit =
        originalExit as typeof process.exit;
      process.argv = previousArgv;
      if (previousCfg === undefined) delete process.env.OPENCLAW_CONFIG_PATH;
      else process.env.OPENCLAW_CONFIG_PATH = previousCfg;
      if (previousState === undefined) delete process.env.OPENCLAW_STATE_DIR;
      else process.env.OPENCLAW_STATE_DIR = previousState;
    }
  });
});
