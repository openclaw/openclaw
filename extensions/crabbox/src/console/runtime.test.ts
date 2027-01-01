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
  it("accepts the same provider identifiers as the console manifest and command planner", () => {
    for (const provider of ["team:west", "east@ci", "a".repeat(160)]) {
      expect(consoleSettings({ provider }).provider).toBe(provider);
      expect(planCommand({ action: "list", provider }).provider).toBe(provider);
    }
    for (const provider of [":no", "a".repeat(161), "a b", "team/path"]) {
      expect(() => consoleSettings({ provider })).toThrow(/provider/);
    }
  });
  it("pages large inventories without mixing diagnostic text into JSON", async () => {
    const stdout = JSON.stringify({ leases: [{ id: "lease-1", name: "x".repeat(31500) }] });
    const stderr = "warning".repeat(3000);
    const service = makeConsole(config, { run: async () => ({ ...result(stdout), stderr }) });
    const first = await service.execute(
      { ...caller, toolName: "crabbox_fleet" },
      { action: "list" },
    );
    if (!("operationId" in first)) {
      throw new Error("Missing operation ID");
    }
    const fetch = (offset: number) =>
      service.execute(
        { ...caller, toolName: "crabbox_activity" },
        { action: "get", operationId: first.operationId, offset },
      );
    const pieces = [first, await fetch(24000), await fetch(48000)];
    expect(pieces[0]).toMatchObject({
      stdout: stdout.slice(0, 24000),
      stderr: "",
      nextOffset: 24000,
    });
    expect(pieces[1]).toMatchObject({
      stdout: stdout.slice(24000),
      stderr: stderr.slice(0, 48000 - stdout.length),
      nextOffset: 48000,
    });
    expect(pieces[2]).toMatchObject({ stdout: "", stderr: stderr.slice(48000 - stdout.length) });
    expect(pieces[2]).not.toHaveProperty("nextOffset");
  });
  it.each(["agentId", "sessionKey", "sessionId"] as const)(
    "keeps the original operation owner after a caller changes %s",
    async (field) => {
      const service = makeConsole(config, { run: async () => result("complete") });
      const actor = { ...caller, toolName: "crabbox_fleet" };
      const activity = { ...caller, toolName: "crabbox_activity" };
      const receipt = await service.execute(actor, { action: "version" });
      if (!("operationId" in receipt)) {
        throw new Error("Missing operation ID");
      }
      actor[field] = "changed";
      const changed = { ...actor, toolName: "crabbox_activity" };
      const get = { action: "get", operationId: receipt.operationId };
      await expect(service.execute(changed, { action: "recent" })).resolves.toEqual({
        operations: [],
      });
      await expect(service.execute(changed, get)).rejects.toThrow(/not found/);
      await expect(service.execute(activity, get)).resolves.toMatchObject({ stdout: "complete" });
    },
  );
  it("retains 32 operations per session without displacing another session's output", async () => {
    const service = makeConsole(config, { run: async () => result("complete") });
    const actor = { ...caller, toolName: "crabbox_fleet" };
    const activity = { ...caller, toolName: "crabbox_activity" };
    const read = { action: "version" };
    const first = await service.execute(actor, read);
    if (!("operationId" in first)) {
      throw new Error("Missing operation ID");
    }
    const other = { ...actor, sessionId: "next" };
    const oldest = await service.execute(other, read);
    if (!("operationId" in oldest)) {
      throw new Error("Missing operation ID");
    }
    for (let i = 0; i < 32; i++) {
      await service.execute(other, read);
    }
    await expect(
      service.execute(activity, { action: "get", operationId: first.operationId }),
    ).resolves.toMatchObject({ stdout: "complete" });
    const next = { ...activity, sessionId: other.sessionId };
    await expect(
      service.execute(next, { action: "get", operationId: oldest.operationId }),
    ).rejects.toThrow(/not found/);
    const recent = await service.execute(next, { action: "recent" });
    expect("operations" in recent && recent.operations).toHaveLength(32);
  });
  it.each(["cleanup", "machine cleanup"])(
    "uses only one affirmative dry-run flag on both %s previews",
    async (action) => {
      const run = vi.fn().mockResolvedValue(result("same targets"));
      const service = makeConsole(config, {
        run,
        cfg: { timeouts: { "plugin.crabbox.console.cleanup-preview": 15_800 } },
      });
      const input = { action, dryRun: false, provider: "external", target: "linux" };
      const approval = await service.approval(caller, input);
      approval?.onResolution("allow-once");
      await service.execute(caller, input);
      const base = [...action.split(" "), "--provider", "external", "--target", "linux"];
      expect(run.mock.calls.slice(0, 2).map(([, plan]) => plan.timeoutSeconds)).toEqual([16, 16]);
      expect(run.mock.calls.map(([, plan]) => plan.argv)).toEqual([
        [...base, "--dry-run"],
        [...base, "--dry-run"],
        base,
      ]);
    },
  );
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
  it.for([undefined, 1_000, 300_000])(
    "keeps the two-minute review and ticket expiry independent of the operation budget (%s)",
    async (budget, { onTestFinished }) => {
      const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
      onTestFinished(() => {
        now.mockRestore();
      });
      const run = vi.fn(async () => result("released"));
      const service = makeConsole(config, {
        run,
        cfg:
          budget === undefined ? {} : { timeouts: { "plugin.crabbox.console.approval": budget } },
      });
      const command = { action: "stop", id: "example" };
      const review = await service.approval(caller, command);
      expect(review?.timeoutMs).toBe(120_000);
      now.mockReturnValue(3_000);
      review?.onResolution("allow-once");
      await expect(service.execute(caller, command)).resolves.toMatchObject({ ok: true });
      const expiring = await service.approval(caller, command);
      now.mockReturnValue(5_000);
      expiring?.onResolution("allow-once");
      now.mockReturnValue(123_000);
      await expect(service.execute(caller, command)).rejects.toThrow(/approval/);
      expect(run).toHaveBeenCalledOnce();
    },
  );
  it("consumes a one-time approval even when a replacement session cannot use it", async () => {
    const run = vi.fn(async () => result("released"));
    const service = makeConsole(config, { run });
    const command = { action: "stop", id: "blue" };
    const grant = await service.approval(caller, command);
    expect(grant).toBeDefined();
    grant?.onResolution("allow-once");
    await expect(service.execute({ ...caller, sessionId: "replacement" }, command)).rejects.toThrow(
      /approval/,
    );
    await expect(service.execute(caller, command)).rejects.toThrow(/approval/);
    expect(run).not.toHaveBeenCalled();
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

it("hands a running history command back to process without losing its activity receipt", async () => {
  const service = makeConsole(consoleSettings({ mode: "session" }));
  const sessionExec = vi.fn(async () => ({
    content: [{ type: "text" as const, text: "Command still running." }],
    details: {
      status: "running",
      sessionId: "example-process",
      followUp: "Use process poll to collect the result.",
      warningText: "Authorization: Bearer example",
      tail: "private-output",
    },
  }));
  const who = { ...caller, sessionExec, workspaceDir: process.cwd(), toolName: "crabbox_history" };
  try {
    const handoff = await service.execute(who, { action: "history" });
    expect(handoff).toMatchObject({
      status: "running",
      state: "handed_off",
      sessionId: "example-process",
      followUp: "Use process poll to collect the result.",
      warningText: "Authorization: [redacted]",
    });
    expect(handoff).not.toHaveProperty("ok");
    expect(handoff).not.toHaveProperty("tail");
    if (!("operationId" in handoff)) {
      throw new Error("Missing handoff receipt");
    }
    const activity = { ...who, toolName: "crabbox_activity" };
    const get = { action: "get", operationId: handoff.operationId };
    const receipt = await service.execute(activity, get);
    expect(receipt).toMatchObject({
      state: "handed_off",
      sessionId: "example-process",
    });
    expect(receipt).not.toHaveProperty("status");
    await expect(service.execute({ ...activity, sessionId: "other" }, get)).rejects.toThrow(
      /not found/,
    );
    expect(sessionExec).toHaveBeenCalledTimes(1);
  } finally {
    service.close();
  }
});

it("does not hand off an invalid process handle or a timed-out session command", async () => {
  const service = makeConsole(consoleSettings({ mode: "session" }));
  const invoke = (details: Record<string, unknown>) =>
    service.execute(
      {
        ...caller,
        toolName: "crabbox_history",
        workspaceDir: process.cwd(),
        sessionExec: async () => ({ content: [], details }),
      },
      { action: "history" },
    );
  try {
    await expect(invoke({ status: "running" })).rejects.toThrow(/session exec status/);
    await expect(
      invoke({ status: "failed", timedOut: true, sessionId: "example-process" }),
    ).resolves.toMatchObject({
      state: "timed_out",
      ok: false,
    });
  } finally {
    service.close();
  }
});

it("uses only the session exec grant for session writes", async () => {
  const service = makeConsole(consoleSettings({ mode: "session" }));
  const cmd = { action: "stop", id: "example" };
  const sessionExec = vi.fn(async () => ({
    content: [{ type: "text" as const, text: "ok" }],
    details: { status: "completed", exitCode: 0, aggregated: "ok" },
  }));
  try {
    expect(await service.approval(caller, cmd)).toBeUndefined();
    await expect(service.execute(caller, cmd)).rejects.toThrow(/session exec/i);
    const who = { ...caller, sessionExec, workspaceDir: "/session/worktree" };
    expect(await service.execute(who, { ...cmd, preview: true })).toMatchObject({
      workspace: "/session/worktree",
    });
    expect(sessionExec).not.toHaveBeenCalled();
    expect(await service.execute(who, cmd)).toMatchObject({ state: "succeeded" });
    expect(sessionExec).toHaveBeenCalledWith(
      expect.objectContaining({ argv: expect.arrayContaining(["crabbox", "stop", "example"]) }),
    );
    const aborted = AbortSignal.abort();
    await expect(service.execute({ ...who, signal: aborted }, cmd)).rejects.toThrow();
    expect(sessionExec).toHaveBeenCalledTimes(1);
  } finally {
    service.close();
  }
});
