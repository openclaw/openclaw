import { Command } from "commander";
import { beforeEach, describe, expect, it, vi } from "vitest";

const configReadyMock = vi.fn(async () => {});
vi.mock("../program/config-guard.js", () => ({
  ensureConfigReady: configReadyMock,
}));
vi.mock("../state-dir-gateway-check.js", () => ({
  checkCliGatewayStateDir: vi.fn(async () => ({ kind: "allow" })),
}));
vi.mock("../command-execution-startup.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../command-execution-startup.js")>();
  return {
    ...actual,
    ensureCliExecutionBootstrap: vi.fn(
      async (opts: { startupPolicy?: { skipConfigGuard?: boolean } }) => {
        if (opts.startupPolicy?.skipConfigGuard) return;
        await configReadyMock();
      },
    ),
  };
});

import { registerModelsCli } from "./models-cli.js";
import { applyParentDefaultHelpAction } from "./program/parent-default-help.js";
import { registerPreActionHooks } from "./program/preaction.js";

describe("models auth order help", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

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

  it("skips startup config guard for bare models auth order with a parent --agent but not leaf calls", async () => {
    const parser = new Command().name("openclaw").enablePositionalOptions();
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
    try {
      for (const args of [
        ["models", "auth", "order"],
        ["models", "--agent", "worker", "auth", "order"],
      ]) {
        configReadyMock.mockClear();
        process.argv = ["node", "openclaw", ...args];
        await hook(order, order);
        expect(configReadyMock).not.toHaveBeenCalled();
      }

      for (const args of [
        ["models", "auth", "order", "get", "--provider", "openai"],
        ["models", "auth", "order", "extra-operand"],
      ]) {
        configReadyMock.mockClear();
        process.argv = ["node", "openclaw", ...args];
        await hook(getLeaf, getLeaf);
        expect(configReadyMock).toHaveBeenCalled();
      }
    } finally {
      process.argv = previousArgv;
    }
  });
});
