import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { asNonArrayRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, assert, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { SessionEventReceipt } from "../auto-reply/reply/session-event-contract.js";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import { drainFormattedSystemEvents } from "../auto-reply/reply/session-system-events.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { writeSessionEntry } from "../config/sessions/session-accessor.sqlite-entry-store.js";
import * as sessionReads from "../config/sessions/session-entry-read-runtime.js";
import {
  peekSystemEventEntries,
  peekSystemEvents,
  resetSystemEventsForTest,
} from "../infra/system-events.js";
import * as gatewayWork from "../process/gateway-work-admission.js";
import type { SpawnInput } from "../process/supervisor/types.js";
import { SessionWatchdogError } from "../sessions/session-controller.watchdog-error.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { createOpenClawCodingTools } from "./agent-tools.js";
import {
  getFinishedSession,
  processSessionInstanceId,
  waitForExecScope,
} from "./bash-process-registry.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import * as supervisorExit from "./bash-tools.exec-runtime.test-support.js";
import { createExecTool, createProcessTool } from "./bash-tools.js";
import { fullGatewayExec, runningSession } from "./bash-tools.lifecycle.test-support.js";
import { getBashShellConfig } from "./shell-utils.js";

// mock-isolation: Hold normal follow-up admission so factory tests can inspect exact queued routing.
vi.mock("../auto-reply/dispatch.js", async () => {
  const { createDeferredExecDispatchMock } =
    await import("./bash-tools.exec-runtime.test-support.js");
  return createDeferredExecDispatchMock();
});

vi.mock("../infra/channel-summary.js", () => ({
  buildChannelSummary: vi.fn(async () => []),
}));

vi.mock("./bash-tools.exec-approval-followup.js", () => ({
  sendExecApprovalFollowup: vi.fn(async () => false),
}));

vi.mock("./tools/gateway.js", () => ({
  callGatewayTool: vi.fn(async () => ({ ok: true })),
  readGatewayCallOptions: vi.fn(() => ({})),
}));

vi.mock("../infra/shell-env.js", async () => {
  return {
    ...(await vi.importActual<typeof import("../infra/shell-env.js")>("../infra/shell-env.js")),
    getShellPathFromLoginShell: vi.fn(() => null),
    resolveShellEnvFallbackTimeoutMs: vi.fn(() => 0),
  };
});

// mock-isolation: Simulate process output and settlement without launching host commands.
vi.mock("../process/supervisor/index.js", async () => {
  const { takeHeldSupervisorExit, createRunExit } =
    await import("./bash-tools.exec-runtime.test-support.js");
  const { setImmediate: immediate } = await import("node:timers/promises");
  const splitCommands = (command: string) =>
    command
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean);
  const commandOutput = (command: string, env?: NodeJS.ProcessEnv) => {
    const shellEnv = { ...env };
    const pathKey = "Path" in shellEnv && !("PATH" in shellEnv) ? "Path" : "PATH";
    return splitCommands(command)
      .map((segment) => {
        if (segment === 'export PATH="${OPENCLAW_PREPEND_PATH}${PATH:+:$PATH}"') {
          const current = shellEnv[pathKey];
          shellEnv[pathKey] =
            `${shellEnv.OPENCLAW_PREPEND_PATH ?? ""}${current ? `:${current}` : ""}`;
        } else if (segment === "unset OPENCLAW_PREPEND_PATH") {
          delete shellEnv.OPENCLAW_PREPEND_PATH;
        }
        if (segment === "echo $PATH" || segment === "Write-Output $env:PATH") {
          return `${shellEnv[pathKey] ?? ""}\n`;
        }
        const prefix = ["echo ", "Write-Output "].find((value) => segment.startsWith(value));
        return prefix ? `${segment.slice(prefix.length)}\n` : "";
      })
      .join("");
  };

  return {
    getProcessSupervisor: () => ({
      spawn: async (input: Partial<Extract<SpawnInput, { mode: "child" }>>) => {
        const exitGate = takeHeldSupervisorExit();
        const command = input.env?.OPENCLAW_EXEC_SCRIPT ?? input.argv?.at(-1) ?? "";
        const output = commandOutput(command, input.env);
        const exitCode = splitCommands(command).includes("exit 1") ? 1 : 0;
        const stagedOutput = command.includes("after")
          ? output.replace(/after[^\n]*\n?/gu, "")
          : output;
        const deferredOutput = output.slice(stagedOutput.length);
        if (stagedOutput) {
          input.onStdout?.(stagedOutput);
        }
        const activity = { resultSettled: false, lastOutputAtMs: Date.now() };
        return {
          activity,
          runId: "mock-bash-run",
          startedAtMs: Date.now(),
          pid: 123,
          stdin: undefined,
          wait: async () => {
            if (exitGate) {
              exitGate.markStarted();
              await exitGate.wait;
            } else {
              await immediate();
              await immediate();
            }
            if (deferredOutput) {
              input.onStdout?.(deferredOutput);
              activity.lastOutputAtMs = Date.now();
            }
            activity.resultSettled = true;
            return createRunExit({ exitCode, durationMs: 0 });
          },
          cancel: vi.fn(),
        };
      },
      cancel: vi.fn(),
      cancelScope: vi.fn(),
    }),
  };
});

const isWin = process.platform === "win32";
const defaultShell = isWin
  ? undefined
  : process.env.OPENCLAW_TEST_SHELL || getBashShellConfig().shell;
const scopeKey = "test:bash-tools";
const sessionKey = "agent:main:main";
const shellEcho = (text: string) => (isWin ? `Write-Output ${text}` : `echo ${text}`);
const echoSequence = (...values: string[]) => values.map(shellEcho).join("; ");
const createTool = (defaults?: Parameters<typeof createExecTool>[0]) =>
  createExecTool({
    ...fullGatewayExec,
    bypassHostApprovalFloors: true,
    scopeKey,
    ...defaults,
  });
const processTool = createProcessTool();
const text = (result: { content: Array<{ type: string; text?: string }> }) =>
  result.content.find((part) => part.type === "text")?.text?.trim() ?? "";
let callId = 0;
type ExecOptions = Omit<Parameters<ReturnType<typeof createExecTool>["execute"]>[1], "command">;
const execute = (
  tool: ReturnType<typeof createExecTool>,
  command: string,
  options: ExecOptions = {},
) => tool.execute(`call-${++callId}`, { command, ...options });
const processAction = (args: Parameters<typeof processTool.execute>[1]) =>
  processTool.execute(`call-${++callId}`, args);
const startBackground = async (tool: ReturnType<typeof createExecTool>, command: string) =>
  runningSession((await execute(tool, command, { background: true })).details).sessionId;
const notifyTool = (defaults?: Parameters<typeof createExecTool>[0]) =>
  createTool({
    backgroundMs: 0,
    notifyOnExit: true,
    sessionKey,
    ...defaults,
  });
const heldExit = <T>(
  run: (exit: Pick<supervisorExit.HeldSupervisorExit, "waitStarted">) => Promise<T>,
) => supervisorExit.withHeldSupervisorExit(run, () => waitForExecScope(scopeKey));
const startAndFinish = async (tool: ReturnType<typeof createExecTool>, command: string) => {
  const id = await startBackground(tool, command);
  await waitForExecScope(scopeKey);
  return id;
};

beforeEach(() => {
  callId = 0;
  resetProcessRegistryForTests();
  resetSystemEventsForTest();
  vi.stubEnv("OPENCLAW_EXEC_SHELL_SNAPSHOT", "0");
  if (defaultShell) {
    vi.stubEnv("SHELL", defaultShell);
  }
});
afterEach(async () => {
  await waitForExecScope(scopeKey);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("lets read-only process observe but never control an owner's existing command", async () => {
  const observer = createProcessTool({ scopeKey, readOnly: true });
  const completedId = await heldExit(async () => {
    const id = await startBackground(
      createTool({ notifyOnExit: false }),
      shellEcho("owner output"),
    );
    expect((await observer.execute("list", { action: "list" })).details).toMatchObject({
      sessions: [{ sessionId: id }],
    });
    for (const action of [
      "write",
      "send-keys",
      "paste",
      "submit",
      "kill",
      "clear",
      "remove",
    ] as const) {
      expect(
        text(await observer.execute(action, { action, sessionId: id, data: "echo injected\n" })),
      ).toContain("can only list, poll, or log");
    }
    expect(text(await observer.execute("log", { action: "log", sessionId: id }))).toContain(
      "owner output",
    );
    return id;
  });
  expect(
    (await observer.execute("poll", { action: "poll", sessionId: completedId })).details,
  ).toMatchObject({ status: "completed" });
});

it("yields a pollable process and releases foreground callbacks", async () => {
  const onUpdate = vi.fn();
  const abort = new AbortController();
  const addListener = vi.spyOn(abort.signal, "addEventListener");
  const removeListener = vi.spyOn(abort.signal, "removeEventListener");
  const tool = createTool();
  const id = await heldExit(async (exit) => {
    const execution = tool.execute(
      "yield",
      {
        command: echoSequence("before", "after"),
        yieldMs: 10,
      },
      abort.signal,
      onUpdate,
    );
    await Promise.race([exit.waitStarted, execution]);
    await vi.advanceTimersByTimeAsync(10);
    const runningSessionId = runningSession((await execution).details).sessionId;
    expect(onUpdate).toHaveBeenCalledTimes(1);
    const listener = addListener.mock.calls.find(([type]) => type === "abort")?.[1];
    expect(listener).toBeDefined();
    expect(removeListener).toHaveBeenCalledWith("abort", listener);
    return runningSessionId;
  });
  expect(onUpdate).toHaveBeenCalledTimes(1);
  const poll = await processAction({ action: "poll", sessionId: id });
  expect(poll.details).toMatchObject({ status: "completed" });
  expect(text(poll)).toContain("before\nafter");
});

it("awaits terminal shell results past the yield window without enabling notifications", async () => {
  const tool = createTool({ notifyOnExit: false, sessionKey });
  let execution: ReturnType<typeof execute> | undefined;
  let settled = false;
  await heldExit(async (exit) => {
    execution = execute(tool, echoSequence("before", "after"), {
      awaitResults: true,
      yieldMs: 10,
    }).then((result) => {
      settled = true;
      return result;
    });
    await Promise.race([exit.waitStarted, execution]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(settled).toBe(false);
  });
  await expect(execution).resolves.toMatchObject({
    details: { status: "completed", exitCode: 0, aggregated: "before\nafter\n" },
  });
  expect(peekSystemEvents(sessionKey)).toEqual([]);
  await expect(
    execute(tool, shellEcho("detached"), { awaitResults: true, background: true }),
  ).rejects.toThrow("cannot be detached");
});

it("hands off a quiet required exec and keeps its eventual output", async () => {
  const tool = createTool({ notifyOnExit: false, sessionKey });
  const controller = new AbortController();
  const sessionId = await heldExit(async (exit) => {
    const execution = tool.execute(
      "required-handoff",
      { command: shellEcho("finished"), awaitResults: true, timeoutSeconds: 0 },
      controller.signal,
    );
    await Promise.race([exit.waitStarted, execution]);
    await vi.advanceTimersByTimeAsync(120_000);

    const result = await Promise.race([execution, Promise.resolve(undefined)]);
    expect(result?.details).toMatchObject({ status: "running", sessionId: expect.any(String) });
    controller.abort();
    return runningSession(expectDefined(result, "running exec result").details).sessionId;
  });
  const poll = await processAction({ action: "poll", sessionId });
  expect(poll.details).toMatchObject({ status: "completed", exitCode: 0 });
  expect(text(poll)).toContain("finished");
  expect(peekSystemEvents(sessionKey)).toEqual([]);
});

it("keeps partial output when reply recovery cancels a foreground command", async () => {
  const tool = createTool({ notifyOnExit: true, sessionKey });
  const controller = new AbortController();
  let rejected: Promise<void> | undefined;
  await heldExit(async (exit) => {
    const execution = tool.execute(
      "watchdog-stop",
      { command: shellEcho("partial output"), awaitResults: true },
      controller.signal,
    );
    rejected = expect(execution).rejects.toThrow("Tool execution was aborted");
    await Promise.race([exit.waitStarted, execution]);
    controller.abort(new SessionWatchdogError("Reply operation stalled", "no_activity", []));
  });
  await rejected;
  const list = await processAction({ action: "list" });
  expect(list.details).toMatchObject({ sessions: [{ sessionId: expect.any(String) }] });
  const sessions = asNonArrayRecord(list.details).sessions;
  assert(Array.isArray(sessions));
  const sessionId = asNonArrayRecord(sessions[0]).sessionId;
  assert(typeof sessionId === "string");
  const log = await processAction({ action: "log", sessionId });
  expect(text(log)).toContain("partial output");
  expect(peekSystemEvents(sessionKey)).toEqual([]);
});

it("rejects elevated requests when not allowed", async () => {
  const tool = createTool({
    elevated: { enabled: true, allowed: false, defaultLevel: "off" },
    messageProvider: "telegram",
    sessionKey,
  });
  await expect(execute(tool, shellEcho("hi"), { elevated: true })).rejects.toThrow(
    "Context: provider=telegram session=agent:main:main",
  );
});

it("does not default to elevated when not allowed", async () => {
  const tool = createTool({
    elevated: { enabled: true, allowed: false, defaultLevel: "on" },
    backgroundMs: 1000,
    timeoutSec: 5,
  });
  expect(text(await execute(tool, shellEcho("hi")))).toContain("hi");
});

it("reads the unbounded offset and clamped tail log windows", async () => {
  const sessionId = await startAndFinish(
    createTool(),
    Array.from({ length: 201 }, (_, i) => shellEcho(`line-${i + 1}`)).join("; "),
  );
  const log = await processAction({ action: "log", sessionId, offset: 30 });
  expect(text(await processAction({ action: "log", sessionId, limit: -5 }))).toMatch(/^line-201\n/);
  expect(text(log).split("\n")[0]).toBe("line-31");
  expect(text(log)).toMatch(/line-201\n\nProcess exited with code 0\.$/);
  expect(text(log)).not.toContain("showing last 200");
});

describe("background completion notifications", () => {
  let state: OpenClawTestState;
  let continuation: MockInstance<typeof gatewayWork.runWithGatewayDetachedWorkContinuation>;
  let receipts: SessionEventReceipt[];
  beforeEach(async () => {
    receipts = [];
    continuation = vi.spyOn(gatewayWork, "runWithGatewayDetachedWorkContinuation");
    const enqueue = sessionEvents.enqueueSessionEventForHost;
    vi.spyOn(sessionEvents, "enqueueSessionEventForHost").mockImplementation(
      (eventText, options) => {
        const receipt = enqueue(eventText, options);
        receipts.push(receipt);
        return receipt;
      },
    );
    state = await createOpenClawTestState({ layout: "state-only", prefix: "bash-notify-route-" });
    setRuntimeConfigSnapshot({ agents: { entries: { main: {} } } });
    openOpenClawStateDatabase({ env: state.env });
    writeSessionEntry(openOpenClawAgentDatabase({ agentId: "main", env: state.env }), sessionKey, {
      sessionId: "bash-origin",
      lifecycleRevision: "original-revision",
      updatedAt: Date.now(),
    });
  });
  afterEach(async () => {
    resetSystemEventsForTest();
    await Promise.allSettled(receipts.map((receipt) => receipt.settled));
    await Promise.allSettled(
      continuation.mock.results.flatMap((result) =>
        result.type === "return" ? [result.value] : [],
      ),
    );
    clearRuntimeConfigSnapshot();
    await state.cleanup();
  });

  it.each([
    { notifyOnExit: true, lookupFailure: false },
    { notifyOnExit: false, lookupFailure: false },
    { notifyOnExit: true, lookupFailure: true },
  ])(
    "keeps a hidden dashboard child waiting without an exit wake (%o)",
    async ({ notifyOnExit, lookupFailure }) => {
      const child = "agent:main:dashboard:hidden-command";
      writeSessionEntry(openOpenClawAgentDatabase({ agentId: "main", env: state.env }), child, {
        sessionId: "hidden-command",
        lifecycleRevision: "original-revision",
        updatedAt: Date.now(),
        spawnedBy: sessionKey,
        spawnDepth: 1,
      });
      if (lookupFailure) {
        vi.spyOn(sessionReads, "readSessionEntriesFromStoreInWorker").mockRejectedValueOnce(
          new Error("session worker unavailable"),
        );
      }
      const tool = createTool({ sessionKey: child, config: {}, notifyOnExit });
      let result: ReturnType<typeof execute> | undefined;
      await heldExit(async (exit) => {
        result = execute(tool, shellEcho("child done"), { awaitResults: true, timeoutSeconds: 0 });
        await Promise.race([exit.waitStarted, result]);
        await vi.advanceTimersByTimeAsync(120_001);
      });
      await expect(result).resolves.toMatchObject({
        details: { status: "completed", exitCode: 0 },
      });
      expect(receipts).toHaveLength(0);
    },
  );

  it("delivers an assembled exec completion to the conversation's auto-thread", async () => {
    const exec = expectDefined(
      createOpenClawCodingTools({
        sessionKey,
        messageProvider: "discord",
        currentChannelId: "channel:111",
        currentMessagingTarget: "channel:222",
        exec: { ...fullGatewayExec, bypassHostApprovalFloors: true, scopeKey },
      }).find((tool) => tool.name === "exec"),
      "assembled exec tool",
    );
    const result = await exec.execute("auto-thread", {
      command: shellEcho("thread-result"),
      background: true,
    });
    expect(result.details).toMatchObject({ status: "running" });
    await waitForExecScope(scopeKey);
    await vi.waitFor(() => expect(receipts).toHaveLength(1), { timeout: 5_000 });
    const receipt = expectDefined(receipts[0], "completion receipt");
    await expect(receipt.accepted).resolves.toEqual({ ok: true });
    expect(peekSystemEventEntries(sessionKey)).toContainEqual(
      expect.objectContaining({
        id: receipt.id,
        deliveryContext: expect.objectContaining({ channel: "discord", to: "channel:222" }),
      }),
    );
  });

  it.each([
    { name: "defaults to notifying a chat provider", chat: true, emits: true },
    // Dashboard and API sessions have no chat provider; silent success still wakes them.
    { name: "defaults to notifying a non-chat session", chat: false, emits: true },
    {
      name: "honors an explicit silent override",
      chat: true,
      notifyOnExitEmptySuccess: false,
      emits: false,
    },
  ])("$name on empty success", async ({ chat, notifyOnExitEmptySuccess, emits }) => {
    const id = await startAndFinish(
      notifyTool({
        ...(chat
          ? {
              messageProvider: " Telegram ",
              currentChannelId: "telegram:-100123:topic:47",
              currentThreadTs: "47",
            }
          : {}),
        notifyOnExitEmptySuccess,
      }),
      isWin ? "$null" : ":",
    );
    const finished = expectDefined(getFinishedSession(id), "finished process");
    expect(finished).toMatchObject({ id, terminalStatus: "completed", exitCode: 0 });
    await vi.waitFor(() => expect(receipts).toHaveLength(emits ? 1 : 0), { timeout: 5_000 });
    if (emits) {
      const receipt = expectDefined(receipts[0], "completion receipt");
      await expect(receipt.accepted).resolves.toEqual({ ok: true });
      expect(peekSystemEventEntries(sessionKey)).toContainEqual(
        expect.objectContaining({
          id: receipt.id,
          contextKey: `exec:${processSessionInstanceId(finished)}`,
          deliveryContext: chat
            ? {
                channel: "telegram",
                to: "telegram:-100123:topic:47",
                threadId: "47",
                accountId: undefined,
              }
            : undefined,
        }),
      );
      expect(
        await drainFormattedSystemEvents({
          cfg: {},
          agentId: "main",
          sessionKey,
          isMainSession: false,
          isNewSession: false,
        }),
      ).toBeUndefined();
    }
    const events = peekSystemEvents(sessionKey);
    expect(events).toHaveLength(emits ? 1 : 0);
    if (emits) {
      expect(events[0]).toMatch(
        new RegExp(`^Exec completed \\(${id.slice(0, 8)}, code 0, [^)]+\\) with no output\\.$`),
      );
    }
  });
});

it("prepends configured PATH entries ahead of existing shell paths", async () => {
  const existing = isWin ? ["C:\\evil\\bin", "C:\\Windows\\System32"] : ["/evil/bin", "/usr/bin"];
  const prepend = isWin ? ["C:\\custom\\bin", "C:\\oss\\bin"] : ["/custom/bin", "/opt/oss/bin"];
  vi.stubEnv("PATH", existing.join(path.delimiter));
  const result = await execute(
    createTool({ pathPrepend: prepend }),
    isWin ? "Write-Output $env:PATH" : "echo $PATH",
  );
  expect(text(result).split(path.delimiter)).toEqual([...prepend, ...existing]);
});

it("suppresses onUpdate after abort signal fires", async () => {
  const abort = new AbortController();
  const onUpdate = vi.fn(() => abort.abort());
  await expect(
    createTool().execute(
      "abort",
      { command: echoSequence("before-abort", "after-abort") },
      abort.signal,
      onUpdate,
    ),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(onUpdate).toHaveBeenCalledTimes(1);
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  expect(onUpdate).toHaveBeenCalledTimes(1);
});
