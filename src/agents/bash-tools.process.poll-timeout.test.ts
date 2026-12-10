import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { acknowledgeInternalToolResult } from "../../packages/agent-core/src/internal-hooks.js";
import { ToolInterruptedByUser } from "../../packages/agent-core/src/tool-interruption.js";
import { shellCallReceipt } from "../config/sessions/transcript-shell-receipt.js";
import { resolveCronPayloadOutcome } from "../cron/isolated-agent/helpers.js";
import { resetDiagnosticSessionStateForTest } from "../logging/diagnostic-session-state.js";
import {
  addSession,
  appendOutput,
  deleteSession,
  getActiveBackgroundExecSessionCount,
  getFinishedSession,
  getSession,
  markExited,
  recordNotifyOnExitRemoval,
  type ProcessSession,
} from "./bash-process-registry.js";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { createProcessTool } from "./bash-tools.process.js";
import { buildPayloads } from "./embedded-agent-runner/run/payloads.test-helpers.js";
import { createWriteTool } from "./sessions/tools/index.js";
import { bindShellProcess, isPartialReadPoll } from "./shell-call-receipt.js";
import { isToolResultError } from "./tool-result-error.js";
import {
  createToolSearchCatalogRef,
  createToolSearchTools,
  registerHeadlessToolSearchCatalog,
} from "./tool-search.js";
import { createToolTerminalObserver } from "./tool-terminal-outcome.js";

const { cancel, killTree } = vi.hoisted(() => ({ cancel: vi.fn(), killTree: vi.fn() }));
// mock-isolation: Registry fixtures exercise cancellation decisions without launching processes.
vi.mock("../process/supervisor/index.js", () => ({ getProcessSupervisor: () => ({ cancel }) }));
// mock-isolation: Synthetic process IDs must never reach the host process-killing implementation.
vi.mock("../process/kill-tree.js", () => ({ killProcessTree: killTree }));
beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
});
afterEach(() => {
  resetProcessRegistryForTests();
  resetDiagnosticSessionStateForTest();
  vi.useRealTimers();
});

function harness(overrides: Partial<ProcessSession> = {}) {
  const session = createProcessSessionFixture({
    id: "session",
    command: "test",
    backgrounded: true,
    ...overrides,
  });
  Object.assign(session, overrides);
  addSession(session);
  const tool = createProcessTool();
  const call = (action: string, extra: Record<string, unknown> = {}, signal?: AbortSignal) =>
    tool.execute(action, { action, sessionId: session.id, ...extra }, signal);
  return {
    session,
    call,
    poll: (timeout?: number | string, signal?: AbortSignal) => call("poll", { timeout }, signal),
  };
}

type Result = Awaited<ReturnType<ReturnType<typeof createProcessTool>["execute"]>>;
const text = (result: Result) => (result.content[0]?.type === "text" ? result.content[0].text : "");
function check(result: Result, details: object, includes: string[] = [], excludes: string[] = []) {
  expect(result.details).toMatchObject(details);
  for (const value of includes) {
    expect(text(result)).toContain(value);
  }
  for (const value of excludes) {
    expect(text(result)).not.toContain(value);
  }
}
const tick = () => vi.advanceTimersByTimeAsync(250);
function onExit(session: ProcessSession) {
  const remove = vi.fn(() => true);
  recordNotifyOnExitRemoval(session, remove);
  return remove;
}
function complete(session: ProcessSession, output: string, exitCode = 0) {
  appendOutput(session, "stdout", output);
  markExited(session, exitCode, null, "completed");
  return onExit(session);
}

function writableSession() {
  const stdin = {
    write: vi.fn<NonNullable<ProcessSession["stdin"]>["write"]>((_data, done) => done?.(null)),
    end: vi.fn(),
    destroyed: false,
    writableEnded: false,
  };
  const { session } = harness({
    id: "input",
    command: "cat",
    startedAt: Date.now() - 20_000,
    stdin,
  });
  return { session, stdin };
}

const inputCall = (action: string, extra: Record<string, unknown> = {}) =>
  createProcessTool().execute(action, { action, sessionId: "input", ...extra });

test("exposes idle input controls only while stdin remains writable", async () => {
  const { session, stdin } = writableSession();
  appendOutput(session, "stdout", "Name? ");
  const details = {
    status: "running",
    sessionId: session.id,
    stdinWritable: true,
    waitingForInput: true,
  };
  check(await inputCall("log"), details, ["may be waiting for input"]);
  await inputCall("poll");
  check(await inputCall("poll"), details, ["(no new output)", "may be waiting for input"]);
  check(await inputCall("list"), { sessions: [details] }, ["[input-wait]"]);
  expect(text(await inputCall("write", { data: "你好😀" }))).toBe(
    "Wrote 10 bytes to session input.",
  );
  stdin.writableEnded = true;
  check(
    await inputCall("log"),
    { status: "running", stdinWritable: false, waitingForInput: false },
    [],
    ["provide input"],
  );
  check(await inputCall("write", { data: "answer\n" }), { status: "failed" }, [
    "stdin is not writable",
  ]);
});

test("declares only observation actions repeatable for the tool repeat guard", () => {
  expect(createProcessTool().repeatable).toEqual({ actions: ["list", "poll", "log"] });
});

test("sorts by start time then registration order across terminal transitions", async () => {
  const sessions = (
    [
      ["later", 3_000],
      ["oldest", 1_000],
      ["middle", 2_000],
      ["newest-tie", 2_000],
    ] as const
  ).map(([id, startedAt]) => harness({ id, startedAt }).session);
  const expected = ["later", "newest-tie", "middle", "oldest"];
  const expectOrder = async () => {
    const result = await inputCall("list");
    expect(result.details).toMatchObject({
      sessions: expected.map((sessionId) => ({ sessionId })),
    });
    expect(
      text(result)
        .split("\n")
        .map((line) => line.split(" ")[0]),
    ).toEqual(expected);
  };
  for (const session of sessions) {
    await expectOrder();
    markExited(session, 0, null, "completed");
  }
  await expectOrder();
});

test.each(["output", "exit"])(
  "poll observes %s without waiting for a timer tick",
  async (event) => {
    const { session, poll } = harness();
    let settled = false;
    const pending = poll(30_000).then((result) => {
      settled = true;
      return result;
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(settled).toBe(false);
    if (event === "output") {
      appendOutput(session, "stderr", "interactive prompt\n");
    } else {
      markExited(session, 0, null, "completed");
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
    check(
      await pending,
      { status: event === "output" ? "running" : "completed", sessionId: session.id },
      [event === "output" ? "interactive prompt" : "Process exited with code 0."],
    );
  },
);

test("an already-aborted poll leaves buffered output unread", async () => {
  const { session, poll } = harness();
  appendOutput(session, "stdout", "interactive prompt\n");
  const controller = new AbortController();
  controller.abort();
  await expect(poll(30_000, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  check(await poll(), { status: "running", sessionId: session.id }, ["interactive prompt"]);
});

test("a new message stops a poll wait without cancelling its background process", async () => {
  const { session, poll } = harness();
  const controller = new AbortController();
  const pending = poll(30_000, controller.signal);
  await vi.advanceTimersByTimeAsync(0);
  controller.abort(new ToolInterruptedByUser());
  check(await pending, { status: "running", sessionId: session.id }, [
    "Poll ended early for a new message",
    "keeps running",
  ]);
  expect(getSession(session.id)).toBe(session);
  expect(session.exited).toBe(false);
  expect(cancel).not.toHaveBeenCalled();
  expect(killTree).not.toHaveBeenCalled();
});

test("a waiting poll cannot adopt a same-id successor after removal", async () => {
  const { session, poll } = harness();
  const pending = poll(2_000);
  session.backgrounded = false;
  deleteSession(session.id);
  markExited(session, 0, null, "completed");
  const { session: successor } = harness();
  const remove = complete(successor, "successor output\n");
  await tick();
  const original = await pending;
  check(original, { status: "failed" });
  expect(text(original)).toContain(`Process ${session.id} is no longer tracked`);
  expect(remove).not.toHaveBeenCalled();
  const result = await poll();
  expect(result.details).toMatchObject({ status: "completed", aggregated: "successor output\n" });
  expect(remove).not.toHaveBeenCalled();
  acknowledgeInternalToolResult(result);
  expect(remove).toHaveBeenCalledOnce();
});

test("an evicted completion keeps its receipt without recommending successor logs", async () => {
  const { session, poll, call } = harness();
  const pending = poll(2_000);
  const output = `[earlier]${"x".repeat(30_000)}[latest]`;
  session.maxOutputChars = output.length;
  const originalRemove = complete(session, output);
  deleteSession(session.id);
  const { session: successor } = harness();
  const successorRemove = complete(successor, "successor output\n", 7);
  await tick();
  const original = await pending;
  check(
    original,
    { status: "completed", exitCode: 0, aggregated: output },
    ["[latest]", "omitted output is no longer available through action=log"],
    ["[earlier]", "successor output", "use action=log"],
  );
  expect(originalRemove).not.toHaveBeenCalled();
  acknowledgeInternalToolResult(original);
  expect(originalRemove).toHaveBeenCalledOnce();
  check(await call("log"), { status: "completed", exitCode: 7 }, ["successor output"]);
  expect(successorRemove).not.toHaveBeenCalled();
});

test("capped stream output stays ordered, compact, and frozen through terminal drains", async () => {
  const { session, poll, call } = harness();
  Object.assign(session, { maxOutputChars: 3_000, pendingMaxOutputChars: 1_000 });
  const appendChunks = () => {
    for (let index = 0; index < 2_000; index += 1) {
      appendOutput(session, "stdout", "o");
      appendOutput(session, "stderr", "e");
    }
  };
  const discarded =
    "[earlier output was discarded at the retention cap and cannot be recovered]\n\n";
  const omitted =
    "[earlier output is omitted from this poll; use action=log with offset and limit to inspect retained output]\n\n";
  appendChunks();
  expect(text(await call("log"))).toBe(discarded + "oe".repeat(1_500));
  expect(text(await poll(30_000))).toBe(
    discarded + omitted + "oe".repeat(1_000) + "\n\nProcess still running.",
  );
  expect(text(await poll())).not.toContain("earlier output is omitted");
  appendChunks();
  markExited(session, 0, null, "completed");
  expect(session.pendingOutput).toBe("oe".repeat(1_000));
  expect(text(await poll())).toBe(
    discarded + omitted + "oe".repeat(1_000) + "\n\nProcess exited with code 0.",
  );
  appendOutput(session, "stderr", "late".repeat(1_000));
  expect(text(await poll())).toBe(discarded + "(no new output)\n\nProcess exited with code 0.");
  expect(session).toMatchObject({ totalOutputChars: 8_000, pendingOutput: "" });
  expect(text(await call("log"))).toBe(
    discarded + "oe".repeat(1_500) + "\n\nProcess exited with code 0.",
  );
});

test.each([
  [null, null, "failed", "manual-cancel", false, "unknown exit code"],
  [null, "SIGKILL", "failed", "no-output-timeout", true, "signal SIGKILL"],
  [null, "SIGTERM", "failed", "overall-timeout", true, "signal SIGTERM"],
] as const)(
  "preserves exit %s/%s as %s (%s) across waiting and retained observations",
  async (code, signal, status, reason, timedOut, label) => {
    const { session, poll, call } = harness();
    const pending = poll("1000");
    appendOutput(session, "stderr", "terminal output\n");
    const noOutputTimedOut = reason === "no-output-timeout";
    markExited(session, code, signal, status, reason, noOutputTimedOut);
    const remove = onExit(session);
    await tick();
    const raced = await pending;
    const details = {
      status,
      sessionId: session.id,
      exitCode: code ?? undefined,
      exitReason: reason,
      timedOut,
      noOutputTimedOut,
    };
    check(raced, { ...details, aggregated: "terminal output\n" }, [
      `Process exited with ${label}.`,
    ]);
    const listed = await call("list");
    expect(listed.details).toMatchObject({ sessions: [details] });
    expect(text(listed).includes(`[${reason}]`)).toBe(timedOut);
    const log = await call("log");
    check(log, details, ["terminal output"]);
    const warning = "Verify the resulting state before retrying";
    expect([raced, log].map((result) => text(result).includes(warning))).toEqual([
      timedOut,
      timedOut,
    ]);
    const retained = await poll();
    check(retained, details, [`Process exited with ${label}.`], ["terminal output"]);
    if (reason === "overall-timeout") {
      const killed = await call("kill");
      check(killed, details);
      expect(isToolResultError(killed)).toBe(true);
      expect(cancel).not.toHaveBeenCalled();
    }
    expect(remove).not.toHaveBeenCalled();
    acknowledgeInternalToolResult(raced);
    expect(remove).toHaveBeenCalledOnce();
  },
);

test.each([
  ["rg needle reports", true, "write", "NO_REPLY", false],
  ["rg needle reports", false, "edit", "NO_REPLY", false],
  ["rg needle reports", false, "Apply-Patch", "NO_REPLY", false],
  ["rg needle reports", false, "apply_patch", "NO_REPLY", false],
  ["rg needle reports", false, false, "NO_REPLY", true],
  ["rg needle reports", true, false, "NO_REPLY", true],
  ["npm run publish", true, "write", "NO_REPLY", true],
  ["rg needle reports", true, "edit", "Report ready", false],
] as const)(
  "settles a cron timeout: %s, report=%s checkpoint=%s final=%s fatal=%s",
  async (command, report, checkpoint, final, fatal) => {
    const { session, poll } = harness({ command });
    bindShellProcess(session, shellCallReceipt("scheduled-report", "exec"));
    appendOutput(session, "stdout", "reports/today.md\n");
    markExited(session, 1, null, "failed", "overall-timeout", false);
    const result = await poll();
    expect(isToolResultError(result)).toBe(true);
    const observe = createToolTerminalObserver("scheduled-report", "cron");
    let outcome = observe({
      toolName: checkpoint === "Apply-Patch" ? "Process" : "process",
      toolCallId: "poll",
      arguments: { action: "poll", sessionId: session.id },
      result,
      outcome: "failure",
      failure: { error: "Process timed out" },
    });
    if (report) {
      outcome = observe({
        toolName: "message",
        arguments: { action: "send", final: false },
        outcome: "success",
      });
    }
    if (checkpoint) {
      outcome = observe({
        toolName: checkpoint,
        outcome: "success",
      });
    }
    const payloads = buildPayloads({
      isCronTrigger: true,
      assistantTexts: [final],
      lastToolError: outcome.lastToolError,
      messagingToolSentTargets: report
        ? [{ tool: "message", to: "channel:reports", provider: "discord", sourceReplyFinal: false }]
        : [],
    });
    const cron = resolveCronPayloadOutcome({ payloads });
    expect(cron.hasFatalErrorPayload).toBe(fatal);
    if (!fatal) {
      expect(payloads.map((p) => p.text)).toEqual(final === "NO_REPLY" ? [] : [final]);
    }
  },
);

test.each([
  ["stderr only", "", false],
  ["evicted stdout", "match" + " ".repeat(64), false],
  ["merged PTY diagnostics", "missing path", true],
] as const)("does not treat %s as partial read output", async (_case, stdout, pty) => {
  const { session, poll } = harness({
    command: "rg needle reports",
    maxOutputChars: 32,
    bracketedPasteEnabled: pty ? false : undefined,
  });
  bindShellProcess(session, shellCallReceipt("scheduled-report", "exec"));
  appendOutput(session, "stdout", stdout);
  appendOutput(session, "stderr", "rg: missing path");
  markExited(session, 1, null, "failed", "overall-timeout", false);
  const result = await poll();
  expect(isToolResultError(result)).toBe(true);
  expect(isPartialReadPoll(result, "poll")).toBe(false);
});

test.each(["read", "Read"])(
  "a cron output write does not recover a missing input file (%s)",
  (toolName) => {
    const observe = createToolTerminalObserver("missing-config", "cron");
    observe({
      toolName,
      arguments: { path: "config.json" },
      outcome: "failure",
      failure: { error: "ENOENT: no such file or directory, open 'config.json'" },
    });
    const { lastToolError } = observe({
      toolName: "write",
      arguments: { path: "error.log", content: "Missing config" },
      outcome: "success",
    });
    const payloads = buildPayloads({
      isCronTrigger: true,
      assistantTexts: ["NO_REPLY"],
      lastToolError,
    });
    expect(resolveCronPayloadOutcome({ payloads }).hasFatalErrorPayload).toBe(true);
  },
);

test("a dispatched partial read and checkpoint finish a silent cron run", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cron-checkpoint-"));
  try {
    const { session } = harness({ command: "rg needle reports" });
    bindShellProcess(session, shellCallReceipt("wrapped-report", "exec"));
    appendOutput(session, "stdout", "reports/today.md\n");
    markExited(session, 1, null, "failed", "overall-timeout", false);
    const catalogRef = createToolSearchCatalogRef();
    registerHeadlessToolSearchCatalog({
      catalogRef,
      tools: [createProcessTool(), createWriteTool(dir)],
    });
    const dispatch = createToolSearchTools({ catalogRef }).find(
      (t) => t.name === "dispatch_action",
    )!;
    const observe = createToolTerminalObserver("wrapped-report", "cron");
    const call = async (toolCallId: string, id: string, args: Record<string, unknown>) => {
      const input = { id, args };
      const result = await dispatch.execute(toolCallId, input);
      const outcome = isToolResultError(result) ? "failure" : "success";
      expect(outcome).toBe(id === "process" ? "failure" : "success");
      return observe({ toolCallId, toolName: dispatch.name, arguments: input, result, outcome });
    };
    const partial = await call("poll-search", "process", { action: "poll", sessionId: session.id });
    const checkpoint = await call("save-report", "write", {
      path: "checkpoint.md",
      content: "done",
    });
    expect(await readFile(path.join(dir, "checkpoint.md"), "utf8")).toBe("done");
    for (const [result, fatal] of [
      [partial, true],
      [checkpoint, false],
    ] as const) {
      const payloads = buildPayloads({
        isCronTrigger: true,
        assistantTexts: ["NO_REPLY"],
        lastToolError: result.lastToolError,
      });
      expect(resolveCronPayloadOutcome({ payloads }).hasFatalErrorPayload).toBe(fatal);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("poll rejects timeoutMs with a correction before consuming output", async () => {
  const { session, call, poll } = harness();
  appendOutput(session, "stdout", "ready\n");
  await expect(call("poll", { timeoutMs: 5_000 })).rejects.toThrow(
    'process parameter "timeoutMs" is unsupported; use "timeout" instead',
  );
  expect(text(await poll())).toContain("ready");
});

test("poll aborts while waiting for completion", async () => {
  const { poll } = harness();
  const controller = new AbortController();
  const pending = poll(30_000, controller.signal);
  const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
  await vi.advanceTimersByTimeAsync(500);
  controller.abort();
  await rejected;
});

function managedSession(managed = true) {
  const fixture = harness({ pid: 4242 });
  if (managed) {
    fixture.session.processActivity = {
      resultSettled: false,
      lastOutputAtMs: fixture.session.startedAt,
    };
  }
  return fixture;
}

test("clear refuses a running session without stopping or unlisting it", async () => {
  const { session, call } = managedSession();
  check(await call("clear"), { status: "failed" }, [
    "still running",
    "cannot be cleared",
    "kill",
    "remove",
  ]);
  check(await call("list"), { sessions: [{ sessionId: session.id, status: "running" }] });
  expect(cancel).not.toHaveBeenCalled();
});

test("remove hides a running session without releasing its active-process count", async () => {
  const { session, call } = managedSession();
  expect((await call("remove")).content[0]).toMatchObject({
    text: "Removed session session from the process list. Termination was requested but is not yet confirmed.",
  });
  expect(cancel).toHaveBeenCalledExactlyOnceWith(session.id, "manual-cancel");
  expect(getSession(session.id)).toBeUndefined();
  expect(getFinishedSession(session.id)).toBeUndefined();
  expect(getActiveBackgroundExecSessionCount()).toBe(1);
  markExited(session, null, "SIGTERM", "failed", "manual-cancel");
  expect(getActiveBackgroundExecSessionCount()).toBe(0);
  expect(getFinishedSession(session.id)).toBeUndefined();
});

test("removes a retained completed session and its logs", async () => {
  const { session, call } = managedSession();
  markExited(session, 0, null, "completed");
  expect((await call("kill")).details).toMatchObject({ status: "completed", exitCode: 0 });
  expect(cancel).not.toHaveBeenCalled();
  expect((await call("remove")).details).toMatchObject({ status: "completed" });
  expect((await call("log")).details).toMatchObject({
    status: "failed",
    error: expect.stringContaining(`Process ${session.id} is no longer tracked`),
  });
  expect((await call("kill")).details).toMatchObject({
    status: "failed",
    error: expect.stringContaining(`Process ${session.id} is no longer tracked`),
  });
});

test("keeps terminal observations scoped when a cleared process id is reused", async () => {
  const { session, call } = managedSession();
  const scopedCall = (scopeKey: string) =>
    createProcessTool({ scopeKey }).execute("kill", { action: "kill", sessionId: session.id });
  session.scopeKey = "owner";
  markExited(session, 0, null, "completed");
  expect((await scopedCall("other")).details).toMatchObject({ status: "failed" });
  await call("clear");
  const successor = managedSession().session;
  successor.scopeKey = "other";
  expect((await scopedCall("owner")).details).toMatchObject({ status: "failed" });
  expect(cancel).not.toHaveBeenCalled();
  expect((await scopedCall("other")).details).toMatchObject({
    cancellationRequested: true,
    terminationConfirmed: false,
  });
  expect(cancel).toHaveBeenCalledOnce();
  expect(getSession(session.id)).toBe(successor);
});

test.each([
  ["kill", false],
  ["remove", false],
  ["kill", true],
  ["remove", true],
] as const)(
  "refuses %s without cancellation authority (finalizing=%s)",
  async (action, finalizing) => {
    const { session, call } = managedSession(finalizing);
    if (finalizing) {
      session.processActivity = { resultSettled: true, lastOutputAtMs: session.startedAt };
      session.finalizing = true;
    }
    const result = await call(action);
    expect(cancel).not.toHaveBeenCalled();
    expect(killTree).not.toHaveBeenCalled();
    expect(getSession(session.id)?.exited).toBe(false);
    const message = finalizing ? "is finalizing" : "no active supervisor cancellation handle";
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining(message) });
    expect(result.details).toMatchObject({ status: "failed" });
  },
);
