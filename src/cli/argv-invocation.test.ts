import { Command, CommanderError } from "commander";
import { describe, expect, it } from "vitest";
import { getAgentExecOutputMode, isLocalAgentExecCommandArgv } from "../infra/cli-root-options.js";
import { isStandaloneAgentExec, resolveCliArgvInvocation } from "./argv-invocation.js";
import { getCommanderCommandPath } from "./program/commander-parse-facts.js";
import { registerAgentTurnCommand } from "./program/register.agent-turn.js";

describe("argv-invocation", () => {
  it("matches the registered agent exec parser for help flags, required values and literals", async () => {
    const root = new Command().name("openclaw").enablePositionalOptions();
    root.configureOutput({ writeOut() {}, writeErr() {} }).exitOverride();
    root.option("--profile <name>");
    registerAgentTurnCommand(root, { agentChannelOptions: "last" });
    const parent = root.commands.find((command) => command.name() === "agent")!;
    const leaf = parent.commands.find((command) => command.name() === "exec")!;
    let invoked: boolean;
    leaf.action(() => {
      invoked = true;
    });
    const check = async (tokens: string[], expected: boolean) => {
      const argv = ["node", "openclaw", ...tokens];
      invoked = false;
      try {
        await root.parseAsync(argv);
      } catch (error) {
        if (!(error instanceof CommanderError && error.code === "commander.helpDisplayed")) {
          throw error;
        }
      }
      expect(invoked, tokens.join(" ")).toBe(expected);
      expect(isStandaloneAgentExec(argv), tokens.join(" ")).toBe(invoked);
      expect(resolveCliArgvInvocation(argv).hasHelpOrVersion, tokens.join(" ")).toBe(!invoked);
    };
    for (const option of leaf.options.filter((entry) => entry.required)) {
      await check(["agent", "exec", option.long!, "--help"], true);
    }
    await check(["--profile", "--help", "agent", "exec", "review"], true);
    await check(["agent", "--message-file", "-h", "exec", "review"], true);
    await check(["agent", "-m--help", "exec", "review"], true);
    await check(["agent", "-m\nfirst line", "exec", "review"], true);
    await check(["agent", "-t123", "exec", "--help"], false);
    await check(["agent", "exec", "--message-file=--help"], true);
    await check(["agent", "exec", "--", "--help"], true);
    await check(["agent", "exec", "--message-file", "--", "-h"], false);
    await check(["agent", "exec", "--message-file", "--help", "--help"], false);
    await check(["agent", "exec", "--help"], false);
    for (const args of [
      ["exec", "--message-file", "--", "--json"],
      ["exec", "--message-file", "--json"],
      ["--json", "exec", "review"],
      ["-m", "--json", "exec", "review"],
    ]) {
      const argv = ["node", "openclaw", "agent", ...args];
      await root.parseAsync(argv);
      expect(getAgentExecOutputMode(argv) === "json").toBe(leaf.opts().json || parent.opts().json);
    }
    const local = ["node", "openclaw", "agent", "exec", "review"];
    const delegated = ["node", "openclaw", "--container", "selected", "agent", "exec", "review"];
    expect(isLocalAgentExecCommandArgv(delegated, {})).toBe(false);
    expect(isLocalAgentExecCommandArgv(local, { OPENCLAW_CONTAINER: "selected" })).toBe(false);
    expect(isLocalAgentExecCommandArgv(local, { OPENCLAW_CLI_CONTAINER_BYPASS: "1" })).toBe(true);
  });
  it("resolves root help and empty command path", () => {
    expect(resolveCliArgvInvocation(["node", "openclaw", "--help"])).toEqual({
      argv: ["node", "openclaw", "--help"],
      commandPath: [],
      primary: null,
      hasHelpOrVersion: true,
      isRootHelpInvocation: true,
    });
  });

  it("resolves command path and primary with root options", () => {
    expect(
      resolveCliArgvInvocation(["node", "openclaw", "--profile", "work", "gateway", "status"]),
    ).toEqual({
      argv: ["node", "openclaw", "--profile", "work", "gateway", "status"],
      commandPath: ["gateway", "status"],
      primary: "gateway",
      hasHelpOrVersion: false,
      isRootHelpInvocation: false,
    });
  });

  it.each([
    ["skills", ["--agent", "verify"], ["skills"]],
    ["skills", ["--", "verify"], ["skills", "verify"]],
  ])("matches Commander for %s %j", async (rootName, args, expectedPath) => {
    const program = new Command().name("openclaw").enablePositionalOptions();
    const root = program.command(rootName).option("--agent <id>").option("--json");
    const child = root.command("verify");
    let parsedPath: string[] = [];
    for (const command of [root, child]) {
      command.action(() => {
        parsedPath = getCommanderCommandPath(command);
      });
    }
    const argv = ["node", "openclaw", rootName, ...args];

    await program.parseAsync(argv);

    expect(parsedPath).toEqual(expectedPath);
    expect(resolveCliArgvInvocation(argv).commandPath).toEqual(parsedPath);
  });

  it.each([["help", "update", "cleanup"]])(
    "recognizes update help without promoting scoped version flags: %j",
    (...args) => {
      expect(resolveCliArgvInvocation(["node", "openclaw", ...args]).hasHelpOrVersion).toBe(true);
    },
  );
});
