import { Command } from "commander";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { formatCliCommand } from "./command-format.js";
import { createCliRuntimeCapture } from "./test-runtime-capture.js";

const callGatewayFromCli = vi.fn();

const { runtimeLogs, runtimeErrors, defaultRuntime, resetRuntimeCapture } =
  createCliRuntimeCapture();

// mock-isolation: Exercise command registration without opening a live Gateway connection.
vi.mock("./gateway-rpc.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./gateway-rpc.js")>()),
  addGatewayClientOptions: (command: Command) => command,
  callGatewayFromCli,
}));

vi.mock("../runtime.js", async () => ({
  ...(await vi.importActual<typeof import("../runtime.js")>("../runtime.js")),
  defaultRuntime,
}));

const { registerSystemCli } = await import("./system-cli.js");

describe("system-cli", () => {
  async function runCli(args: string[]) {
    const program = new Command();
    registerSystemCli(program);
    await program.parseAsync(args, { from: "user" });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    resetRuntimeCapture();
    callGatewayFromCli.mockResolvedValue({ ok: true });
  });

  it.each([
    [null, []],
    [{}, []],
    [{ ok: "false" }, []],
    [{ id: "wake-1" }, ["--json"]],
  ] as const)("rejects a malformed wake response %j", async (reply, extraArgs) => {
    callGatewayFromCli.mockResolvedValueOnce(reply);
    await expect(
      runCli(["system", "event", "--text", "hello", ...extraArgs]),
    ).rejects.toMatchObject({
      name: "ExpectedCliError",
      message:
        "The Gateway returned an invalid wake response. The event may already be queued. Check the target session before retrying.",
    });
    expect(defaultRuntime.writeJson).not.toHaveBeenCalled();
    expect([runtimeLogs, runtimeErrors]).toEqual([[], []]);
    expect(callGatewayFromCli).toHaveBeenCalledOnce();
  });

  it("prints the accepted system event response as JSON", async () => {
    callGatewayFromCli.mockResolvedValueOnce({ ok: true, id: "wake-1" });
    await runCli(["system", "event", "--text", "hello", "--json"]);
    expect(defaultRuntime.writeJson).toHaveBeenCalledExactlyOnceWith({ ok: true, id: "wake-1" });
  });

  it("reports a rejected system event instead of claiming it was enqueued", async () => {
    callGatewayFromCli.mockResolvedValueOnce({ ok: false, reason: "unwakeable-session-key" });

    await expect(runCli(["system", "event", "--text", "hello"])).rejects.toThrow("__exit__:1");

    expect(runtimeLogs).toEqual([]);
    expect(runtimeErrors[0]).toContain("unwakeable-session-key");
  });

  it.each([
    [["--text", "hello", "--mode", "later"], "--mode must be now or next-heartbeat"],
    [["--text", "   "], "--text is required."],
  ] as const)("hands %j refusals to the CLI failure owner", async (args, message) => {
    await expect(runCli(["system", "event", ...args, "--json"])).rejects.toMatchObject({
      name: "ExpectedCliError",
      message: expect.stringContaining(message),
    });
    expect([runtimeLogs, runtimeErrors]).toEqual([[], []]);
    expect(defaultRuntime.exit).not.toHaveBeenCalled();
    expect(callGatewayFromCli).not.toHaveBeenCalled();
  });

  it("hands agent selection refusals to the CLI failure owner in human mode", async () => {
    const error = new Error("Multiple agents are configured, but this operation has no owner.");
    error.name = "AgentSelectionRequiredError";
    callGatewayFromCli.mockRejectedValueOnce(error);

    await expect(runCli(["system", "event", "--text", "hello"])).rejects.toBe(error);

    expect(runtimeLogs).toEqual([]);
    expect(runtimeErrors).toEqual([]);
    expect(defaultRuntime.exit).not.toHaveBeenCalled();
  });

  it.each([
    [
      ["event", "--text", "ping", "--session-key", "agent:main:telegram:dm:42"],
      "wake",
      { mode: "next-heartbeat", text: "ping", sessionKey: "agent:main:telegram:dm:42" },
      "ok",
    ],
    [["presence"], "system-presence", undefined, undefined],
  ] as const)("settles interrupted system %j", async (args, method, params, output) => {
    const scope = new AsyncWorkScope();
    const pending = scope.run(() => runCli(["system", ...args]));
    scope.beginClose();
    await pending;
    expect(callGatewayFromCli.mock.calls[0]?.slice(0, 3)).toEqual([
      method,
      expect.any(Object),
      params,
    ]);
    expect(runtimeLogs).toEqual(output ? [output] : []);
  });

  const inspectCommand = formatCliCommand("openclaw automations list --all --json");
  const rejected = (change: "enable" | "disable", reason?: string) =>
    `The Gateway rejected the request to ${change} heartbeats${reason ? ` (${reason})` : ""}. Run \`${inspectCommand}\` against the same Gateway to check heartbeat automations before retrying.`;
  const unconfirmed = `The Gateway didn’t confirm the requested heartbeat state. Some automations may already have changed. Before retrying, run \`${inspectCommand}\` against the same Gateway.`;

  it.each([
    [["enable"], true],
    [["enable", "--json"], true],
    [["disable"], false],
    [["disable", "--json"], false],
  ] as const)("prints confirmed heartbeat %j replies", async (args, enabled) => {
    const reply = { ok: true, enabled, extra: 1 };
    callGatewayFromCli.mockResolvedValueOnce(reply);
    await runCli(["system", "heartbeat", ...args]);
    expect(callGatewayFromCli).toHaveBeenCalledExactlyOnceWith(
      "set-heartbeats",
      expect.any(Object),
      { enabled },
      { expectFinal: false },
    );
    expect(defaultRuntime.writeJson).toHaveBeenCalledExactlyOnceWith(reply);
  });

  it.each([
    [["enable"], true, [undefined, null, [], {}, { ok: true, enabled: false }], unconfirmed],
    [["enable", "--json"], true, [{ ok: "true", enabled: true }, { ok: true }], unconfirmed],
    [["disable"], false, [null, { ok: true }, { ok: true, enabled: true }], unconfirmed],
    [["disable", "--json"], false, [{ ok: true }, { ok: true, enabled: "true" }], unconfirmed],
    [["enable"], true, [{ ok: false }, { ok: false, enabled: true }], rejected("enable")],
    [["enable", "--json"], true, [{ ok: false, reason: "   " }], rejected("enable")],
    [["disable"], false, [{ ok: false, reason: 123 }], rejected("disable")],
    [["disable", "--json"], false, [{ ok: false, reason: "\x1b[31m" }], rejected("disable")],
    [
      ["disable"],
      false,
      [{ ok: false, reason: "heartbeats-disabled" }],
      rejected("disable", "heartbeats-disabled"),
    ],
    [
      ["enable", "--json"],
      true,
      [{ ok: false, reason: "\x1b[31mhi\nnext" }],
      rejected("enable", "hi\\nnext"),
    ],
  ] as const)("rejects invalid heartbeat %j replies", async (args, enabled, replies, message) => {
    for (const reply of replies) {
      callGatewayFromCli.mockClear().mockResolvedValueOnce(reply);
      await expect(runCli(["system", "heartbeat", ...args])).rejects.toMatchObject({
        name: "ExpectedCliError",
        message,
      });
      expect(callGatewayFromCli).toHaveBeenCalledExactlyOnceWith(
        "set-heartbeats",
        expect.any(Object),
        { enabled },
        { expectFinal: false },
      );
    }
    expect(defaultRuntime.writeJson).not.toHaveBeenCalled();
    expect(defaultRuntime.exit).not.toHaveBeenCalled();
    expect([runtimeLogs, runtimeErrors]).toEqual([[], []]);
  });

  it.each(["", "help"])("prints help for system %s", async (subcommand) => {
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
    registerSystemCli(program);
    try {
      process.exitCode = subcommand ? undefined : 1;
      const parsed = program.parseAsync(subcommand ? ["system", subcommand] : ["system"], {
        from: "user",
      });
      if (subcommand) {
        await expect(parsed).rejects.toMatchObject({ code: "commander.help", exitCode: 0 });
      } else {
        await parsed;
        expect(process.exitCode).toBe(0);
      }
      expect(stdout.join("")).toContain("Usage: openclaw system [options] [command]");
      expect(stdout.join("")).toContain("  help [command]");
      expect(stderr).toEqual([]);
      expect(callGatewayFromCli).not.toHaveBeenCalled();
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it.each(["", "help"])("prints help for system heartbeat %s", async (subcommand) => {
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
    registerSystemCli(program);
    try {
      process.exitCode = subcommand ? undefined : 1;
      const parsed = program.parseAsync(
        subcommand ? ["system", "heartbeat", subcommand] : ["system", "heartbeat"],
        { from: "user" },
      );
      if (subcommand) {
        await expect(parsed).rejects.toMatchObject({ code: "commander.help", exitCode: 0 });
      } else {
        await parsed;
        expect(process.exitCode).toBe(0);
      }
      expect(stdout.join("")).toContain("Usage: openclaw system heartbeat [options] [command]");
      expect(stdout.join("")).toContain("  help [command]");
      expect(stderr).toEqual([]);
      expect(callGatewayFromCli).not.toHaveBeenCalled();
    } finally {
      process.exitCode = previousExitCode;
    }
  });
});
