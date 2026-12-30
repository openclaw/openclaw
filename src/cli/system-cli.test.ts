import { Command } from "commander";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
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
});
