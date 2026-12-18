import { describe, it, expect, vi } from "vitest";
import { planCommand } from "./plan.js";
import { runCli, redact, type CallResult } from "./process.js";
import { makeConsole, type Execution } from "./runtime.js";
import { consoleSettings } from "./settings.js";

const config = consoleSettings({
  binary: process.execPath,
  workspace: process.cwd(),
  mode: "review",
  maxConcurrent: 1,
});
const caller: Execution = {
  agentId: "main",
  sessionKey: "agent:main:qa",
  sessionId: "example",
  toolCallId: "first",
  toolName: "crabbox_lease",
  assertCurrent: () => {},
};
function result(stdout: string, code = 0): CallResult {
  return {
    state: code === 0 ? "succeeded" : "failed",
    ok: code === 0,
    code,
    stdout,
    stderr: "",
    durationMs: 15,
    droppedBytes: 0,
  };
}
describe("Crabbox CLI operations", () => {
  it("blocks all direct changes by default, including extra arguments on reads", async () => {
    const run = vi.fn(async () => result("ready"));
    const service = makeConsole(consoleSettings({}), { run });
    await expect(service.execute(caller, { action: "stop", id: "third" })).rejects.toThrow(
      /observe/i,
    );
    await expect(
      service.execute(
        { ...caller, toolName: "crabbox_fleet" },
        { action: "list", args: ["--all"] },
      ),
    ).rejects.toThrow(/observe/i);
    expect(run).not.toHaveBeenCalled();
  });
  it("binds an allow-once decision to the exact operation, rejecting skip, change, denial and reuse", async () => {
    const run = vi.fn(async () => result("released"));
    const service = makeConsole(config, { run });
    const command = { action: "stop", id: "blue" };
    const invoke = () => service.execute(caller, command);
    await expect(invoke()).rejects.toThrow(/approval/);
    for (const decision of ["deny", "timeout", "cancelled", "allow-always"]) {
      const denied = await service.approval(caller, command);
      denied?.onResolution(decision);
      await expect(invoke()).rejects.toThrow(/approval/);
    }
    const grant = await service.approval(caller, command);
    expect(grant?.allowedDecisions).toEqual(["allow-once", "deny"]);
    expect(grant?.description).toContain("blue");
    grant?.onResolution("allow-once");
    await expect(service.execute(caller, { ...command, id: "other" })).rejects.toThrow(/approval/);
    await expect(
      service.execute({ ...caller, sessionKey: "agent:main:other" }, command),
    ).rejects.toThrow(/approval/);
    await expect(service.execute({ ...caller, toolCallId: "next" }, command)).rejects.toThrow(
      /approval/,
    );
    expect(run).not.toHaveBeenCalled();
    expect(await invoke()).toMatchObject({ ok: true });
    await expect(invoke()).rejects.toThrow(/approval/);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]).toBeDefined();
  });
  it("does not sweep a changed inventory", async () => {
    const run = vi.fn().mockResolvedValueOnce(result("one")).mockResolvedValueOnce(result("two"));
    const service = makeConsole(config, { run });
    const command = { action: "machine cleanup", dryRun: false };
    const grant = await service.approval(caller, command);
    expect(grant?.description).toContain("one");
    grant?.onResolution("allow-once");
    await expect(service.execute(caller, command)).rejects.toThrow(/changed/i);
    expect(run).toHaveBeenCalledTimes(2);
    for (const [, plan] of run.mock.calls) {
      expect(plan.argv).toContain("--dry-run");
    }
  });
  it("keeps reads and approval-free previews separate from executing a guarded command", async () => {
    const run = vi.fn().mockResolvedValueOnce(result('{"ok":false}', 1));
    const service = makeConsole(
      consoleSettings({
        ...config,
        provider: "external",
        mode: "guarded",
        guardedRun: "/approved/runner",
      }),
      { run },
    );
    const who = { ...caller, toolName: "crabbox_run" };
    const cmd = { action: "run", command: ["echo", "one two"] };
    expect(await service.execute(who, { ...cmd, preview: true })).toMatchObject({
      argv: ["--", "echo", "one two"],
      binary: "/approved/runner",
    });
    expect(run).not.toHaveBeenCalled();
    await expect(service.execute(who, { ...cmd, sync: true })).rejects.toThrow(/fresh/);
    const grant = await service.approval(who, cmd);
    grant?.onResolution("allow-once");
    await expect(service.execute(who, cmd)).rejects.toThrow(/doctor/i);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[1].argv).toEqual(["doctor", "--provider", "external", "--json"]);
  });
  it("does not start work under a retired invocation", async () => {
    const run = vi.fn(async () => result("not reached"));
    const service = makeConsole(config, { run });
    await expect(
      service.execute(
        {
          ...caller,
          toolName: "crabbox_fleet",
          assertCurrent() {
            throw new Error("retired");
          },
        },
        { action: "list" },
      ),
    ).rejects.toThrow("retired");
    expect(run).not.toHaveBeenCalled();
  });
  it("runs through the provider, bounds output, filters inherited variables and preserves argv", async () => {
    const item = planCommand({ action: "version" });
    const args = ["two words", ";", "$(false)"];
    const out = await runCli(
      config,
      {
        ...item,
        argv: [
          "-e",
          "console.log(JSON.stringify({args:process.argv.slice(1),leak:!!process.env.OPENCLAW_STATE_DIR}))",
          "--",
          ...args,
        ],
      },
      new AbortController().signal,
    );
    expect(out.ok).toBe(true);
    expect(JSON.parse(out.stdout)).toEqual({ args, leak: false });
    const verbose = await runCli(
      { ...config, maxOutputKiB: 16 },
      { ...item, argv: ["-e", 'console.log("a".repeat(40000))'] },
      new AbortController().signal,
    );
    expect(verbose.droppedBytes).toBeGreaterThan(0);
    expect(verbose.stdout.length).toBeLessThanOrEqual(16384);
    const marker = "example";
    expect(redact("Authorization: Bearer " + marker)).not.toContain(marker);
  });
});
