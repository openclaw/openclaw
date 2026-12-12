import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { acknowledgeInternalToolResult } from "../../packages/agent-core/src/internal-hooks.js";
import { ToolInterruptedByUser } from "../../packages/agent-core/src/tool-interruption.js";
import { shellCallReceipt } from "../config/sessions/transcript-shell-receipt.js";
import { resolveCronPayloadOutcome } from "../cron/isolated-agent/helpers.js";
import { resetDiagnosticSessionStateForTest } from "../logging/diagnostic-session-state.js";
import { createApplyPatchTool } from "./apply-patch.js";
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
import { bindFileCheckpoint } from "./file-checkpoint-receipt.js";
import { createEditTool, createWriteTool } from "./sessions/tools/index.js";
import { bindSearchLaunch, bindShellProcess, readSearchPoll } from "./shell-call-receipt.js";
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

function search(
  id: string,
  code: number | "timeout" | "signal",
  start: number,
  command = "rg needle reports",
  env = {},
) {
  const run = harness({ id, command, startedAt: start, cwd: "/reports", maxOutputChars: 32 }, env);
  bindShellProcess(run.session, shellCallReceipt("report", id));
  if (code === "timeout") {
    appendOutput(run.session, "stdout", "a match");
  }
  const exit = buildExecExitOutcome({
    exit: createRunExit(
      code === "timeout"
        ? { reason: "overall-timeout", exitCode: null, exitSignal: "SIGTERM", timedOut: true }
        : code === "signal"
          ? { reason: "exit", exitCode: null, exitSignal: "SIGTERM" }
          : { exitCode: code },
    ),
    aggregated: run.session.aggregated,
    durationMs: 10,
    timeoutSec: 1,
    processContinuationAvailable: true,
  });
  markExited(
    run.session,
    exit.exitCode,
    exit.exitSignal,
    exit.status,
    exit.exitReason,
    exit.noOutputTimedOut,
  );
  return run;
}

type Observe = ReturnType<typeof createToolTerminalObserver>;
const cronObserver = () => createToolTerminalObserver("report", true);
const silentFailed = ({ lastToolError }: ReturnType<Observe>) =>
  resolveCronPayloadOutcome({
    payloads: buildPayloads({ isCronTrigger: true, assistantTexts: ["NO_REPLY"], lastToolError }),
  }).hasFatalErrorPayload;
async function pollSearch(observe: Observe, run: ReturnType<typeof search>) {
  const result = await run.poll();
  expect(readSearchPoll(result, "poll")).toBeDefined();
  return observe({
    toolName: "process",
    toolCallId: "poll",
    result,
    outcome: isToolResultError(result) ? "failure" : "success",
  });
}

test.each(["write", "edit", "apply_patch"])(
  "only an explicitly claimed and changed %s checkpoints a dispatched partial poll",
  async (name) => {
    const dir = await mkdtemp(join(tmpdir(), "cron-checkpoint-"));
    try {
      const run = search("partial", "timeout", 1);
      const catalogRef = createToolSearchCatalogRef();
      registerHeadlessToolSearchCatalog({
        catalogRef,
        tools: [
          createProcessTool({ isCronTrigger: true }),
          createWriteTool(dir),
          createEditTool(dir),
          createApplyPatchTool({ cwd: dir }),
        ],
      });
      const dispatch = createToolSearchTools({ catalogRef }).find(
        (tool) => tool.name === "dispatch_action",
      )!;
      const observe = cronObserver();
      const call = async (callId: string, id: string, args: Record<string, unknown>) => {
        const input = { id, args };
        const result = await dispatch.execute(callId, input);
        return {
          result,
          state: observe({
            toolCallId: callId,
            toolName: dispatch.name,
            arguments: input,
            result,
            outcome: isToolResultError(result) ? "failure" : "success",
          }),
        };
      };
      const timeout = await call("poll-search", "process", {
        action: "poll",
        sessionId: run.session.id,
      });
      expect(silentFailed(timeout.state)).toBe(true);
      const claim = timeout.result.content
        .flatMap((b) => (b.type === "text" ? [b.text] : []))
        .join("\n")
        .match(/checkpointFor=([\w-]+)/u)?.[1];
      expect(claim).toBeTruthy();
      expect(
        silentFailed(
          observe({
            toolName: "write",
            toolCallId: "unverified",
            outcome: "success",
            result: { details: { changed: true, checkpointFor: claim } },
          }),
        ),
      ).toBe(true);
      const file = "anything.bin";
      expect(
        silentFailed(
          (await call("unclaimed", "write", { path: file, content: "intermediate\n" })).state,
        ),
      ).toBe(true);
      expect(
        silentFailed(
          (
            await call("noop", "write", {
              path: file,
              content: "intermediate\n",
              checkpointFor: claim,
            })
          ).state,
        ),
      ).toBe(true);
      const args =
        name === "write"
          ? { path: file, content: "saved\n" }
          : name === "edit"
            ? { path: file, edits: [{ oldText: "intermediate", newText: "saved" }] }
            : {
                input:
                  "*** Begin Patch\n*** Update File: anything.bin\n@@\n-intermediate\n+saved\n*** End Patch",
              };
      const saved = await call("saved", name, { ...args, checkpointFor: claim });
      expect(await readFile(join(dir, file), "utf8")).toBe("saved\n");
      expect(silentFailed(saved.state)).toBe(false);
      expect(
        buildPayloads({
          isCronTrigger: true,
          lastToolError: saved.state.lastToolError,
          assistantTexts: [],
          preparedTerminalReply: { text: "", terminalReply: { disposition: "silent" } },
        }),
      ).toEqual([]);
      const failed = search(
        "retry",
        name === "write" ? 2 : name === "edit" ? "signal" : "timeout",
        2,
      );
      const bad = await call("nonzero", "process", {
        action: "poll",
        sessionId: failed.session.id,
      });
      if (name === "write") {
        expect(isToolResultError(bad.result)).toBe(false);
      }
      expect(silentFailed(bad.state)).toBe(true);
      expect(silentFailed((await call("list", "process", { action: "list" })).state)).toBe(true);
      const good = search("retry-again", 0, 3);
      expect(
        (await call("recovered", "process", { action: "poll", sessionId: good.session.id })).state
          .lastToolError,
      ).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test.each([
  ["same overlapping retry", "rg needle reports", 2, 0, false],
  ["unrelated search", "rg other reports", 2, 0, true],
  ["older process", "rg needle reports", 0, 0, true],
  ["rg no matches", "rg needle reports", 2, 1, false],
  ["grep no matches", "grep needle reports", 2, 1, false],
  ["absolute rg no matches", "/usr/bin/rg needle reports", 2, 1, false],
  ["absolute grep no matches", "/bin/grep needle reports", 2, 1, false],
  ["genuine failure", "rg needle reports", 2, 2, true],
] as const)("%s (%s, start %d, exit %d): fatal=%s", async (label, command, start, exit, fatal) => {
  const observe = cronObserver();
  const originalCommand = label === "unrelated search" ? "rg needle reports" : command;
  expect(
    silentFailed(await pollSearch(observe, search("original", "timeout", 1, originalCommand))),
  ).toBe(true);
  const result = await pollSearch(observe, search("retry", exit, start, command));
  expect(silentFailed(result)).toBe(fatal);
  expect(
    silentFailed(
      observe({ toolName: "process", arguments: { action: "list" }, outcome: "success" }),
    ),
  ).toBe(fatal);
  expect(silentFailed(await pollSearch(observe, search("recovered", 0, 3, originalCommand)))).toBe(
    false,
  );
});

test.each([2, "signal"] as const)(
  "a failed retry (%s) polled first survives the earlier checkpoint",
  async (exit) => {
    const observe = cronObserver();
    const first = search("original", "timeout", 1);
    await pollSearch(observe, search("retry", exit, 2));
    const result = await first.poll();
    observe({ toolName: "process", toolCallId: "poll", result, outcome: "failure" });
    const claim = readSearchPoll(result, "poll")?.process;
    expect(claim).toBeTruthy();
    expect(
      silentFailed(
        observe({
          toolName: "edit",
          toolCallId: "saved",
          result: bindFileCheckpoint({}, "saved", claim),
          outcome: "success",
        }),
      ),
    ).toBe(true);
    expect(silentFailed(await pollSearch(observe, search("recovered", 0, 3)))).toBe(false);
  },
);

test("polling the same failed process again does not reopen a settled timeout", async () => {
  const observe = cronObserver();
  await pollSearch(observe, search("original", "timeout", 1));
  const completed = search("completed", 0, 2);
  const failed = search("failed", "signal", 3);
  expect(silentFailed(await pollSearch(observe, failed))).toBe(true);
  expect(silentFailed(await pollSearch(observe, completed))).toBe(false);
  expect(silentFailed(await pollSearch(observe, failed))).toBe(false);
});

test("a newer successful retry polled first still settles earlier failures", async () => {
  const observe = cronObserver();
  const first = search("original", "timeout", 1);
  const failed = search("retry", 127, 2);
  await pollSearch(observe, search("recovered", 0, 3));
  expect((await pollSearch(observe, failed)).lastToolError?.toolName).toBe("process");
  expect(silentFailed(await pollSearch(observe, first))).toBe(false);
});

test("repeated standalone failures still use the ordinary error slot", async () => {
  const observe = cronObserver();
  const failed = search("standalone", 127, 1);
  expect((await pollSearch(observe, failed)).lastToolError?.toolName).toBe("process");
  expect(
    silentFailed(
      observe({ toolName: "process", arguments: { action: "list" }, outcome: "success" }),
    ),
  ).toBe(false);
  expect((await pollSearch(observe, failed)).lastToolError?.toolName).toBe("process");
});

test("a partial poll stays observable without advertising cron checkpoints to chat", async () => {
  const result = await search("interactive", "timeout", 1).poll();
  expect(readSearchPoll(result, "poll")?.kind).toBe("partial");
  expect(
    result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n"),
  ).not.toContain("checkpointFor=");
});

test("fallback reads use ordinary recovery", async () => {
  const observe = cronObserver();
  observe({ toolName: "read", arguments: { path: "optional-local.json" }, outcome: "failure" });
  expect(
    observe({ toolName: "read", arguments: { path: "defaults.json" }, outcome: "success" })
      .lastToolError,
  ).toBeUndefined();
  expect(silentFailed(observe({ toolName: "write", outcome: "success" }))).toBe(false);
});
test("a standalone failed poll cannot erase a pending write", async () => {
  const observe = cronObserver();
  observe({ toolName: "write", outcome: "failure", failure: { error: "write still failed" } });
  await pollSearch(observe, search("independent", 127, 1));
  expect(
    observe({ toolName: "process", arguments: { action: "list" }, outcome: "success" })
      .lastToolError?.error,
  ).toBe("write still failed");
});

test("a standalone search failure replaces an earlier replay-safe read failure", async () => {
  const observe = cronObserver();
  observe({ toolName: "read", arguments: { path: "optional-local.json" }, outcome: "failure" });
  await pollSearch(observe, search("failed", 127, 1));
  expect(
    observe({ toolName: "read", arguments: { path: "defaults.json" }, outcome: "success" })
      .lastToolError?.toolName,
  ).toBe("process");
});

test.each([
  ["match", "warning", false, true],
  ["", "warning", false, false],
  ["  ", "", false, false],
  ["line\n".repeat(16), "", false, false],
  ["terminal", "", true, false],
] as const)(
  "partial stdout %j stderr %j pty=%s eligible=%s",
  async (stdout, stderr, pty, expected) => {
    const { session, poll } = harness({
      command: "rg needle reports",
      maxOutputChars: 32,
      bracketedPasteEnabled: pty ? false : undefined,
    });
    appendOutput(session, "stdout", stdout);
    appendOutput(session, "stderr", stderr);
    markExited(session, 1, null, "failed", "overall-timeout", false);
    expect(readSearchPoll(await poll(), "poll")?.kind === "partial").toBe(expected);
    expect(readSearchPoll(await poll(), "poll")?.kind === "partial").toBe(false);
  },
);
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
