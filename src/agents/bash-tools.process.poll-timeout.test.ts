import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { acknowledgeInternalToolResult } from "../../packages/agent-core/src/internal-hooks.js";
import { ToolInterruptedByUser } from "../../packages/agent-core/src/tool-interruption.js";
import {
  bindShellResultObservation,
  shellCallReceipt,
  shellCallResultKey,
} from "../config/sessions/transcript-shell-receipt.js";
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
import { buildExecExitOutcome } from "./bash-tools.exec-output.js";
import { createRunExit } from "./bash-tools.exec-runtime.test-support.js";
import { createProcessTool } from "./bash-tools.process.js";
import { buildPayloads } from "./embedded-agent-runner/run/payloads.test-helpers.js";
import { createWriteTool } from "./sessions/tools/index.js";
import {
  bindSearchLaunch,
  bindShellProcess,
  hasObservedExit,
  markShellPollResult,
  readSearchPoll,
} from "./shell-call-receipt.js";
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

function harness(overrides: Partial<ProcessSession> = {}, env: NodeJS.ProcessEnv = {}) {
  const session = createProcessSessionFixture({
    id: "session",
    command: "test",
    backgrounded: true,
    ...overrides,
  });
  Object.assign(session, overrides);
  addSession(session);
  bindSearchLaunch(
    session,
    session.bracketedPasteEnabled === undefined ? "child" : "pty",
    ["sh", "-c", session.command.trim()],
    session.cwd,
    env,
  );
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

function finishedSearch(
  overrides: Partial<ProcessSession> = {},
  stdout = "reports/today.md\n",
  stderr = "",
) {
  const run = harness({ command: "rg needle reports", ...overrides });
  bindShellProcess(run.session, shellCallReceipt("scheduled-report", "exec"));
  appendOutput(run.session, "stdout", stdout);
  appendOutput(run.session, "stderr", stderr);
  markExited(run.session, 1, null, "failed", "overall-timeout", false);
  return run;
}

function silentCronFailed({
  lastToolError,
}: ReturnType<ReturnType<typeof createToolTerminalObserver>>) {
  const payloads = buildPayloads({
    isCronTrigger: true,
    assistantTexts: ["NO_REPLY"],
    lastToolError,
  });
  return resolveCronPayloadOutcome({ payloads }).hasFatalErrorPayload;
}

test.each([
  ["write", "report.md", "NO_REPLY", true, false],
  ["edit", "checkpoint.json", "prepared", false, false],
  ["Apply-Patch", "report.md", "NO_REPLY", false, false],
  ["write", "error.log", "NO_REPLY", false, true],
  ["write", "report.md", "log ancestor", false, false],
  ["write", "build-errors.txt", "NO_REPLY", false, false],
  ["edit", "validation-diagnostics.txt", "NO_REPLY", false, false],
  ["write", "build-errors.md", "NO_REPLY", false, false],
  ["edit", "diagnostics-report.md", "NO_REPLY", false, false],
  ["apply_patch", "reports/errors.json", "NO_REPLY", false, false],
  ["write", "diagnostics-output/latest.txt", "NO_REPLY", false, true],
  ["edit", "stderr-capture/latest.txt", "NO_REPLY", false, true],
  ["write", "stderr-capture.txt", "NO_REPLY", false, true],
  ["edit", "crash-dump.txt", "NO_REPLY", false, true],
  ["write", "stderr.csv", "NO_REPLY", false, true],
  ["edit", "access_log.csv", "NO_REPLY", false, true],
  ["write", "stderr.jsonl", "NO_REPLY", false, true],
  ["edit", "access_log.2026-12-10T205700Z.jsonl", "NO_REPLY", false, true],
  ["edit", "access_log.2026-12-10.json", "NO_REPLY", false, true],
  ["write", "diagnostics-output.csv", "NO_REPLY", false, true],
  ["edit", "build-diagnostics-output.txt", "NO_REPLY", false, true],
  ["write", "diagnostics-capture.json", "NO_REPLY", false, true],
  ["edit", "access_log.2026-12-10.jsonl", "NO_REPLY", false, true],
  ["edit", "access_log.jsonl", "NO_REPLY", false, true],
  ["write", "stderr/latest.txt", "NO_REPLY", false, true],
  ["write", "run-logs/daily.txt", "NO_REPLY", false, true],
  ["edit", "daily.txt", "log cwd", false, true],
  ["edit", "../latest.txt", "log cwd", false, true],
  ["edit", "../latest.txt", "log parent", false, true],
  ["write", "logs/access_log.1", "NO_REPLY", false, true],
  ["write", "log.txt.1", "NO_REPLY", false, true],
  ["edit", "syslog.1", "NO_REPLY", false, true],
  ["write", "error.log_20261210", "NO_REPLY", false, true],
  ["write", "error.log-20261210.gz", "NO_REPLY", false, true],
  ["edit", "logs/crash.log", "NO_REPLY", false, true],
  ["apply_patch", "stderr.log", "NO_REPLY", false, true],
  ["write", "report.md", "failed write", false, true],
  ["", "", "NO_REPLY", false, true],
  ["", "", "prepared", true, true],
  ["write", "report.md", "mutating command", true, true],
  ["edit", "report.md", "Report ready", true, false],
] as const)(
  "cron checkpoint %s %s (%s, report=%s) fatal=%s",
  async (tool, path, final, report, fatal) => {
    const { session, poll } = finishedSearch(
      final === "mutating command" ? { command: "npm run publish" } : {},
    );
    const observe = createToolTerminalObserver(
      "scheduled-report",
      final === "log cwd"
        ? join(process.cwd(), "logs")
        : final === "log ancestor"
          ? join(process.cwd(), "logs-agent", "job")
          : final === "log parent"
            ? join(process.cwd(), "run-logs", "job")
            : process.cwd(),
    );
    let outcome = observe({
      toolName: "Process",
      toolCallId: "poll",
      arguments: { action: "poll", sessionId: session.id },
      result: await poll(),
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
    if (tool) {
      outcome = observe({
        toolName: tool,
        arguments: { path },
        result: {
          details: tool.toLowerCase().includes("patch")
            ? { summary: { modified: [path] } }
            : { changed: true },
        },
        outcome: final === "failed write" ? "failure" : "success",
      });
    }
    const payloads = buildPayloads({
      isCronTrigger: true,
      lastToolError: outcome.lastToolError,
      assistantTexts: final === "prepared" ? [] : [final === "Report ready" ? final : "NO_REPLY"],
      ...(final === "prepared"
        ? { preparedTerminalReply: { text: "", terminalReply: { disposition: "silent" } } }
        : {}),
      messagingToolSentTargets: report
        ? [{ tool: "message", to: "channel:reports", provider: "discord", sourceReplyFinal: false }]
        : [],
    });
    expect(resolveCronPayloadOutcome({ payloads }).hasFatalErrorPayload).toBe(fatal);
    if (!fatal) {
      expect(payloads.map((p) => p.text)).toEqual(final === "Report ready" ? [final] : []);
    }
  },
);

test.each([
  ["", "", false, false],
  [" \n", "", false, false],
  ["", "warning", false, false],
  ["match\n" + "line\n".repeat(16), "", false, false],
  ["missing path", "", true, false],
  ["match", "warning", false, true],
] as const)(
  "partial stdout %j / stderr %j (pty=%s) qualifies=%s",
  async (stdout, stderr, pty, expected) => {
    const { poll } = finishedSearch(
      { maxOutputChars: 32, bracketedPasteEnabled: pty ? false : undefined },
      stdout,
      stderr,
    );
    const result = await poll();
    expect(isToolResultError(result)).toBe(true);
    expect(readSearchPoll(result, "poll")?.kind === "partial").toBe(expected);
  },
);

test.each(["exit", "overall-timeout"] as const)(
  "preserves a bound shell receipt when marking %s",
  (reason) => {
    const { session } = harness({ command: "rg needle reports" });
    const receipt = shellCallReceipt("scheduled-report", "exec");
    bindShellProcess(session, receipt);
    markExited(session, 0, null, reason === "exit" ? "completed" : "failed", reason);
    expect(hasObservedExit(session)).toBe(reason === "exit");
    const result = bindShellResultObservation({}, { ...receipt, callId: "poll" });
    const key = shellCallResultKey(result, receipt.runId, "poll");
    expect(key).toBeDefined();
    markShellPollResult(result, session, "poll", true);
    expect(shellCallResultKey(result, receipt.runId, "poll")).toBe(key);
    expect(readSearchPoll(result, "poll")?.kind).toBe(reason === "exit" ? "completed" : "partial");
    const otherLaunch = bindShellResultObservation({}, shellCallReceipt(receipt.runId, "poll"));
    markShellPollResult(otherLaunch, session, "poll", true);
    expect(readSearchPoll(otherLaunch, "poll")).toBeUndefined();
  },
);

test.each([
  ["rg needle reports", "/reports", 1, "match", false],
  ["rg needle reports", "/reports", -25, "match", false],
  ["rg needle reports", "/reports", -50, "match", false],
  ["rg needle reports", "/reports", 1, "", false],
  ["rg other reports", "/reports", 1, "", true],
  ["  rg needle reports  ", "/reports", 1, "match", false],
  ["rg different reports", "/reports", 1, "match", true],
  ["rg needle reports", "/reports", 1, "match", true, "env"],
  ["rg needle reports", "/reports", 1, "match", false, "pty"],
  ["rg needle reports", "/reports", 1, "match", true, "mode-change"],
  ["rg needle reports", "/elsewhere", 1, "match", true],
  ["rg needle reports", "/reports", -100, "match", true],
] as const)(
  "cron retry %s in %s (start delta %d, stdout=%j) fatal=%s",
  async (...[command, cwd, delta, stdout, fatal, variant]) => {
    const observe = createToolTerminalObserver("scheduled-report", "/reports");
    const first = finishedSearch(
      {
        cwd: "/reports",
        startedAt: Date.now() - 50,
        bracketedPasteEnabled: variant === "pty" || variant === "mode-change" ? false : undefined,
      },
      stdout,
    );
    const record = async (
      run: ReturnType<typeof harness>,
      outcome: "failure" | "success",
      observePoll = observe,
    ) =>
      observePoll({
        toolName: "process",
        toolCallId: "poll",
        arguments: { action: "poll", sessionId: run.session.id },
        result: await run.poll(),
        outcome,
      });
    expect(silentCronFailed(await record(first, "failure"))).toBe(true);
    const retry = harness(
      {
        id: "new-process",
        command,
        cwd,
        startedAt: Date.now() + delta,
        bracketedPasteEnabled: variant === "pty" ? false : undefined,
      },
      variant === "env" ? { RIPGREP_CONFIG_PATH: "other-config" } : {},
    );
    bindShellProcess(retry.session, shellCallReceipt("scheduled-report", "exec-again"));
    markExited(retry.session, 0, null, "completed", "exit");
    expect(silentCronFailed(await record(retry, "success"))).toBe(fatal);
    expect(silentCronFailed(await record(first, "failure"))).toBe(fatal);
    const reversed = createToolTerminalObserver("scheduled-report", "/reports");
    await record(retry, "success", reversed);
    expect(silentCronFailed(await record(first, "failure", reversed))).toBe(fatal);
  },
);

test.each([false, true])(
  "a failed retry is not recovered by an unrelated process call (checkpoint=%s)",
  async (checkpoint) => {
    const start = Date.now();
    const observe = createToolTerminalObserver("scheduled-report", "/reports");
    const record = async (
      run: ReturnType<typeof harness>,
      outcome: "failure" | "success",
      observer = observe,
    ) => observer({ toolName: "process", toolCallId: "poll", result: await run.poll(), outcome });
    const first = finishedSearch({ cwd: "/reports", startedAt: start - 50 });
    expect(silentCronFailed(await record(first, "failure"))).toBe(true);
    const write = (observer = observe) =>
      observer({
        toolName: "write",
        arguments: { path: "report.md" },
        result: { details: { changed: true } },
        outcome: "success",
      });
    if (checkpoint) {
      expect(silentCronFailed(write())).toBe(false);
    }
    const retry = (id: string, code: number, delta: number, duration = 0) => {
      const run = harness({
        id,
        command: first.session.command,
        cwd: "/reports",
        startedAt: start + delta,
        endedAt: start + delta + duration,
      });
      bindShellProcess(run.session, shellCallReceipt("scheduled-report", id));
      markExited(run.session, code, null, code === 0 ? "completed" : "failed", "exit");
      return run;
    };
    const olderSuccess = retry("older-success", 0, 0, 0);
    const failed = retry("failed-retry", 2, 1);
    expect(silentCronFailed(await record(failed, "failure"))).toBe(true);
    expect(
      silentCronFailed(
        observe({ toolName: "process", arguments: { action: "list" }, outcome: "success" }),
      ),
    ).toBe(true);
    expect(silentCronFailed(write())).toBe(true);
    const good = retry("good-retry", 0, 2);
    expect((await record(good, "success")).lastToolError).toBeUndefined();
    observe({
      toolName: "write",
      outcome: "failure",
      failure: { error: "unrelated write failed" },
    });
    expect((await record(failed, "failure")).lastToolError?.error).toBe("unrelated write failed");
    const reversed = createToolTerminalObserver("scheduled-report", "/reports");
    reversed({ toolName: "write", outcome: "failure" });
    expect((await record(failed, "failure", reversed)).lastToolError?.toolName).toBe("process");
    const list = () =>
      reversed({ toolName: "process", arguments: { action: "list" }, outcome: "success" });
    expect(list().lastToolError).toBeUndefined();
    await record(failed, "failure", reversed);
    reversed({ toolName: "write", outcome: "failure" });
    expect(write(reversed).lastToolError).toBeUndefined();
    const latePoll = finishedSearch({
      id: "late-poll",
      cwd: "/reports",
      startedAt: first.session.startedAt,
    });
    await record(latePoll, "failure", reversed);
    expect(silentCronFailed(write(reversed))).toBe(true);
    expect(silentCronFailed(list())).toBe(true);
    expect((await record(good, "success", reversed)).lastToolError).toBeUndefined();
    await record(retry("independent", 2, 3), "failure", reversed);
    expect(list().lastToolError).toBeUndefined();

    const standalone = createToolTerminalObserver("scheduled-report", "/reports");
    await record(good, "success", standalone);
    expect(silentCronFailed(await record(failed, "failure", standalone))).toBe(true);

    const early = createToolTerminalObserver("scheduled-report", "/reports");
    early({ toolName: "write", outcome: "failure", failure: { error: "write still unresolved" } });
    await record(failed, "failure", early);
    await record(first, "failure", early);
    expect((await record(good, "success", early)).lastToolError?.error).toBe(
      "write still unresolved",
    );
    const stale = createToolTerminalObserver("scheduled-report", "/reports");
    await record(failed, "failure", stale);
    await record(olderSuccess, "success", stale);
    await record(first, "failure", stale);
    expect(
      silentCronFailed(
        stale({ toolName: "process", arguments: { action: "list" }, outcome: "success" }),
      ),
    ).toBe(true);
  },
);

test("a normal exit 2 stays a successful poll but cannot settle a failed cron retry", async () => {
  const observe = createToolTerminalObserver("scheduled-report", "/reports");
  const poll = async (run: ReturnType<typeof harness>, observer = observe) => {
    const result = await run.poll();
    return observer({
      toolName: "process",
      toolCallId: "poll",
      result,
      outcome: isToolResultError(result) ? "failure" : "success",
    });
  };
  const first = finishedSearch({ cwd: "/reports", startedAt: Date.now() - 10 });
  expect(silentCronFailed(await poll(first))).toBe(true);
  const write = () =>
    observe({
      toolName: "write",
      arguments: { path: "report.md" },
      result: { details: { changed: true } },
      outcome: "success",
    });
  expect(silentCronFailed(write())).toBe(false);
  const rerun = (id: string, delta: number, exitCode: number) => {
    const run = harness({
      id,
      command: first.session.command,
      cwd: first.session.cwd,
      startedAt: first.session.startedAt + delta,
    });
    bindShellProcess(run.session, shellCallReceipt("scheduled-report", id));
    const exit = buildExecExitOutcome({
      exit: createRunExit({ exitCode }),
      aggregated: "",
      durationMs: 1,
      timeoutSec: null,
      processContinuationAvailable: true,
    });
    expect(exit.status).toBe("completed");
    markExited(
      run.session,
      exit.exitCode,
      exit.exitSignal,
      exit.status,
      exit.exitReason,
      exit.noOutputTimedOut,
    );
    return run;
  };
  const bad = rerun("nonzero", 20, 2);
  expect(isToolResultError(await bad.poll())).toBe(false);
  expect(
    (await poll(bad, createToolTerminalObserver("scheduled-report", "/reports"))).lastToolError,
  ).toBeUndefined();
  expect(silentCronFailed(await poll(bad))).toBe(true);
  expect(
    silentCronFailed(
      observe({ toolName: "process", arguments: { action: "list" }, outcome: "success" }),
    ),
  ).toBe(true);
  expect(silentCronFailed(write())).toBe(true);
  expect((await poll(rerun("recovered", 30, 0))).lastToolError).toBeUndefined();
});

test("an earlier poll cannot certify a later dropped timeout or an empty repeat", async () => {
  const { session, poll } = harness({ command: "rg needle reports", maxOutputChars: 32 });
  appendOutput(session, "stdout", "match");
  expect(text(await poll())).toContain("match");
  appendOutput(session, "stdout", "line\n".repeat(16));
  markExited(session, 1, null, "failed", "overall-timeout", false);
  expect(readSearchPoll(await poll(), "poll")?.kind === "partial").toBe(false);
  const valid = finishedSearch({ id: "valid" });
  expect(readSearchPoll(await valid.poll(), "poll")?.kind === "partial").toBe(true);
  expect(readSearchPoll(await valid.poll(), "poll")?.kind === "partial").toBe(false);
});

test("a failed cron input read survives other failures until the same input is read", () => {
  const observe = createToolTerminalObserver("missing-config", process.cwd());
  const read = (path: string, outcome: "failure" | "success") =>
    observe({ toolName: "Read", arguments: { path }, outcome });
  read("config.json", "failure");
  observe({ toolName: "web_fetch", outcome: "failure" });
  const afterWrite = observe({
    toolName: "write",
    arguments: { path: "error.log" },
    outcome: "success",
  });
  const optionalMiss = observe({
    toolName: "read",
    arguments: { path: "config.json", optional: true },
    result: { details: { status: "not_found" } },
    outcome: "success",
  });
  for (const observed of [afterWrite, read("other.json", "success"), optionalMiss]) {
    expect(observed.lastToolError?.toolName).toBe("Read");
    expect(silentCronFailed(observed)).toBe(true);
  }
  expect(read("./config.json", "success").lastToolError).toBeUndefined();
});

test("a dispatched partial read and checkpoint finish a silent cron run", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cron-checkpoint-"));
  try {
    const { session } = finishedSearch();
    const catalogRef = createToolSearchCatalogRef();
    registerHeadlessToolSearchCatalog({
      catalogRef,
      tools: [createProcessTool(), createWriteTool(dir)],
    });
    const dispatch = createToolSearchTools({ catalogRef }).find(
      (t) => t.name === "dispatch_action",
    )!;
    const observe = createToolTerminalObserver("wrapped-report", dir);
    const call = async (toolCallId: string, id: string, args: Record<string, unknown>) => {
      const input = { id, args };
      const result = await dispatch.execute(toolCallId, input);
      const outcome = isToolResultError(result) ? "failure" : "success";
      expect(outcome).toBe(id === "process" && toolCallId !== "poll-retry" ? "failure" : "success");
      return observe({ toolCallId, toolName: dispatch.name, arguments: input, result, outcome });
    };
    const independent = harness({ id: "independent", command: "rg other reports" });
    markExited(independent.session, 2, null, "failed", "exit");
    const args = { id: "process", args: { action: "poll", sessionId: independent.session.id } };
    observe({
      toolCallId: "independent",
      toolName: dispatch.name,
      arguments: args,
      result: await dispatch.execute("independent", args),
      outcome: "failure",
    });
    expect(
      silentCronFailed(
        observe({ toolName: "process", arguments: { action: "list" }, outcome: "success" }),
      ),
    ).toBe(true);
    const listed = { id: "process", args: { action: "list" } };
    expect(
      observe({
        toolCallId: "list",
        toolName: dispatch.name,
        arguments: listed,
        result: await dispatch.execute("list", listed),
        outcome: "success",
      }).lastToolError,
    ).toBeUndefined();
    const partial = await call("poll-search", "process", { action: "poll", sessionId: session.id });
    const checkpoint = await call("save-report", "write", {
      path: "checkpoint.md",
      content: "done",
    });
    expect(await readFile(join(dir, "checkpoint.md"), "utf8")).toBe("done");
    expect([partial, checkpoint].map(silentCronFailed)).toEqual([true, false]);
    expect(
      silentCronFailed(
        await call("poll-drained", "process", { action: "poll", sessionId: session.id }),
      ),
    ).toBe(false);
    const retry = harness({ id: "retry", command: session.command, cwd: session.cwd });
    bindShellProcess(retry.session, shellCallReceipt("scheduled-report", "retry"));
    markExited(retry.session, 0, null, "completed", "exit");
    expect(
      (await call("poll-retry", "process", { action: "poll", sessionId: retry.session.id }))
        .lastToolError,
    ).toBeUndefined();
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
