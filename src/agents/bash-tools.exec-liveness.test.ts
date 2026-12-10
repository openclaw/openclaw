import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import {
  resetDiagnosticEventsForTest,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
} from "../infra/diagnostic-events.js";
import {
  BLOCKED_TOOL_CALL_ABORT_FLOOR_MS,
  getDiagnosticSessionActivitySnapshot,
  resetDiagnosticRunActivityForTest,
  resolveRunStaleThresholdMs,
  startDiagnosticRunActivityTracking,
} from "../logging/diagnostic-run-activity.js";
import { createProcessSupervisor } from "../process/supervisor/supervisor.js";
import type { SpawnProcessAdapter } from "../process/supervisor/types.js";
import { wrapToolWithBeforeToolCallHook } from "./agent-tools.before-tool-call.wrapper.js";
import { getFinishedSession, getSession, waitForExecScope } from "./bash-process-registry.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { createExecTool } from "./bash-tools.exec-run.js";
import type { ExecToolDefaults } from "./bash-tools.exec-types.js";
import { fullGatewayExec, runningSession } from "./bash-tools.lifecycle.test-support.js";

const mocks = vi.hoisted(() => ({
  getSupervisor: vi.fn(),
  createChildAdapter: vi.fn(),
  approve: vi.fn(),
}));

vi.mock("../process/supervisor/index.js", () => ({ getProcessSupervisor: mocks.getSupervisor }));
vi.mock("../process/supervisor/adapters/child.js", () => ({
  createChildAdapter: async (
    ...args: Parameters<typeof import("../process/supervisor/adapters/child.js").createChildAdapter>
  ) => ({
    adapter: await mocks.createChildAdapter(...args),
    ready: Promise.resolve(),
  }),
}));
vi.mock("../infra/shell-env.js", () => ({
  getShellPathFromLoginShell: () => null,
  resolveShellEnvFallbackTimeoutMs: () => 0,
}));
vi.mock("./bash-tools.exec-host-gateway.js", () => ({ processGatewayAllowlist: mocks.approve }));

function execTool(overrides: ExecToolDefaults = {}) {
  return createExecTool({
    ...fullGatewayExec,
    notifyOnExit: false,
    ...overrides,
  });
}

function createWrappedExec(sessionId: string, allowBackground = false) {
  const ref = { sessionId, sessionKey: `agent:main:${sessionId}`, runId: `run-${sessionId}` };
  const tool = wrapToolWithBeforeToolCallHook(execTool({ allowBackground }), ref);
  return { tool, ref };
}

let supervisor: ReturnType<typeof createProcessSupervisor>;
let child: ReturnType<typeof prepareChild>;

function prepareChild() {
  const completed = createDeferred<{ code: number | null; signal: NodeJS.Signals | null }>();
  const kill = vi.fn((signal?: NodeJS.Signals) => {
    completed.resolve({ code: null, signal: signal ?? "SIGTERM" });
  });
  const adapter: SpawnProcessAdapter = {
    supportsRawOutput: true,
    onStdout: () => undefined,
    onStderr: () => undefined,
    wait: () => completed.promise,
    kill,
    dispose: () => undefined,
  };
  const spawned = createDeferred();
  mocks.createChildAdapter.mockImplementationOnce(async () => {
    spawned.resolve();
    return adapter;
  });
  const spawn = vi.spyOn(supervisor, "spawn");
  return {
    kill,
    completed,
    spawn,
    ready: async () => {
      await spawned.promise;
      await spawn.mock.results[0]?.value;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  vi.setSystemTime(new Date("2026-09-15T00:00:00Z"));
  vi.spyOn(performance, "now").mockImplementation(() => Date.now());
  vi.stubEnv("OPENCLAW_EXEC_SHELL_SNAPSHOT", "0");
  mocks.createChildAdapter.mockReset();
  mocks.approve.mockReset().mockResolvedValue({});
  supervisor = createProcessSupervisor();
  child = prepareChild();
  mocks.getSupervisor.mockReturnValue(supervisor);
  setDiagnosticsEnabledForProcess(true);
  startDiagnosticRunActivityTracking();
});

afterEach(async () => {
  await supervisor.shutdown();
  resetProcessRegistryForTests();
  resetDiagnosticRunActivityForTest();
  resetDiagnosticEventsForTest();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("uses the supervisor deadline after preparation and returns its timeout as a tool result", async () => {
  const preparation = createDeferred<object>();
  const preparing = createDeferred();
  mocks.approve.mockImplementationOnce(() => {
    preparing.resolve();
    return preparation.promise;
  });
  const { tool, ref } = createWrappedExec("prepared-deadline");
  const execution = tool.execute("foreground", { command: "sleep 970", timeoutSeconds: 1400 });
  await preparing.promise;
  await vi.advanceTimersByTimeAsync(30_000);
  await waitForDiagnosticEventsDrained();
  expect(getDiagnosticSessionActivitySnapshot(ref).activeToolDeadlineAtMs).toBeUndefined();

  const processStartedAt = Date.now();
  preparation.resolve({});
  await child.ready();
  await vi.advanceTimersByTimeAsync(0);
  const deadline = processStartedAt + 1_400_000;
  const recoveryDeadline = deadline + BLOCKED_TOOL_CALL_ABORT_FLOOR_MS;
  expect(getDiagnosticSessionActivitySnapshot(ref).activeToolDeadlineAtMs).toBe(recoveryDeadline);

  await vi.advanceTimersByTimeAsync(BLOCKED_TOOL_CALL_ABORT_FLOOR_MS + 1);
  const snapshot = getDiagnosticSessionActivitySnapshot(ref);
  expect(snapshot.activeToolDeadlineAtMs).toBe(recoveryDeadline);
  expect(resolveRunStaleThresholdMs(snapshot)).toBeGreaterThan(snapshot.lastProgressAgeMs!);
  expect(child.kill).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(deadline - Date.now());
  // Deadline decisions wait one timer turn for pending child exit notifications.
  await vi.advanceTimersToNextTimerAsync();
  const result = await execution;
  expect(result.details).toMatchObject({ status: "failed", failureKind: "overall-timeout" });
  await waitForDiagnosticEventsDrained();
  expect(getDiagnosticSessionActivitySnapshot(ref).activeToolDeadlineAtMs).toBeUndefined();
});

it("keeps timeout cleanup local and bounds a cancellation that never settles", async () => {
  child.kill.mockImplementation(() => undefined);
  const { tool, ref } = createWrappedExec("timeout-cleanup");
  const execution = tool.execute("timeout", { command: "sleep 3600", timeoutSeconds: 300 });
  await child.ready();
  await waitForDiagnosticEventsDrained();
  await vi.advanceTimersByTimeAsync(300_001);
  expect(child.kill).toHaveBeenCalledWith("SIGTERM");
  const duringCleanup = getDiagnosticSessionActivitySnapshot(ref);
  expect(resolveRunStaleThresholdMs(duringCleanup)).toBeGreaterThan(
    duringCleanup.lastProgressAgeMs!,
  );

  await vi.advanceTimersByTimeAsync(BLOCKED_TOOL_CALL_ABORT_FLOOR_MS);
  const hungCleanup = getDiagnosticSessionActivitySnapshot(ref);
  expect(resolveRunStaleThresholdMs(hungCleanup)).toBeLessThan(hungCleanup.lastProgressAgeMs!);
  child.completed.resolve({ code: null, signal: "SIGKILL" });
  await expect(execution).resolves.toMatchObject({
    details: { status: "failed", failureKind: "overall-timeout" },
  });
});

it("keeps a no-deadline exec recoverable and honors explicit cancellation", async () => {
  const { tool, ref } = createWrappedExec("no-deadline");
  const controller = new AbortController();
  const execution = tool.execute(
    "hung",
    { command: "sleep 3600", timeoutSeconds: 0 },
    controller.signal,
  );
  await child.ready();
  await vi.advanceTimersByTimeAsync(0);
  await waitForDiagnosticEventsDrained();
  await vi.advanceTimersByTimeAsync(BLOCKED_TOOL_CALL_ABORT_FLOOR_MS + 1);
  const snapshot = getDiagnosticSessionActivitySnapshot(ref);
  expect(snapshot.activeToolDeadlineAtMs).toBeUndefined();
  expect(resolveRunStaleThresholdMs(snapshot)).toBeLessThan(snapshot.lastProgressAgeMs!);
  const aborted = expect(execution).rejects.toMatchObject({ name: "AbortError" });
  controller.abort();
  await aborted;
  expect(child.kill).toHaveBeenCalled();
});

it("releases foreground liveness when exec backgrounds without removing its process timeout", async () => {
  const { tool, ref } = createWrappedExec("background-deadline", true);
  const controller = new AbortController();
  const result = await tool.execute(
    "background",
    { command: "sleep 30", timeoutSeconds: 1, background: true },
    controller.signal,
  );
  expect(result.details).toMatchObject({ status: "running" });
  await vi.advanceTimersByTimeAsync(0);
  await waitForDiagnosticEventsDrained();
  expect(getDiagnosticSessionActivitySnapshot(ref).activeToolDeadlineAtMs).toBeUndefined();
  controller.abort();
  expect(child.kill).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1_000);
  // Drain the deferred supervisor decision before checking background termination.
  await vi.advanceTimersToNextTimerAsync();
  expect(child.kill).toHaveBeenCalledOnce();
});

it.each([
  ["background timeout=0", { background: true, timeoutSeconds: 0 }, false, undefined],
  ["yield uses default timeout", { yieldMs: 10 }, true, 1_000],
] as const)("%s", async (scopeKey, args, yielded, timeoutMs) => {
  const tool = execTool({ allowBackground: true, timeoutSec: 1, scopeKey });
  const execution = tool.execute("background", { command: "build", ...args });
  await child.ready();
  if (yielded) {
    await vi.advanceTimersByTimeAsync(10);
  }
  const { sessionId } = runningSession((await execution).details);
  expect(child.spawn.mock.calls[0]?.[0].timeoutMs).toBe(timeoutMs);
  await vi.advanceTimersByTimeAsync(yielded ? 991 : 2_000);
  if (yielded) {
    await waitForExecScope(scopeKey);
    expect(getFinishedSession(sessionId)).toMatchObject({
      terminalStatus: "failed",
      exitReason: "overall-timeout",
    });
  } else {
    expect(child.kill).not.toHaveBeenCalled();
    expect(getFinishedSession(sessionId)).toBeUndefined();
    expect(getSession(sessionId)?.exited).toBe(false);
    child.completed.resolve({ code: 0, signal: null });
    await waitForExecScope(scopeKey);
  }
});

it("returns a handle at a model timeout below the default and keeps the command running", async () => {
  const scopeKey = "model-timeout-handle";
  const tool = execTool({ allowBackground: true, timeoutSec: 1800, scopeKey });
  const execution = tool.execute("short", {
    command: "sleep 60",
    yieldMs: 120_000,
    timeoutSeconds: 30,
  });
  await child.ready();
  expect(child.spawn.mock.calls[0]?.[0].timeoutMs).toBe(1_800_000);
  await vi.advanceTimersByTimeAsync(30_000);
  const result = await execution;
  const { sessionId } = runningSession(result.details);
  expect(result.content[0]).toMatchObject({ text: expect.stringContaining("process kill") });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(child.kill).not.toHaveBeenCalled();
  expect(getSession(sessionId)?.exited).toBe(false);
  child.completed.resolve({ code: 0, signal: null });
  await waitForExecScope(scopeKey);
  expect(getFinishedSession(sessionId)).toMatchObject({ terminalStatus: "completed" });
});

it.each([
  ["a larger model timeout extends the kill deadline", { timeoutSeconds: 3600 }, true, 3_600_000],
  [
    "awaitResults keeps the model timeout as the kill deadline",
    { awaitResults: true },
    true,
    30_000,
  ],
  ["no process tool keeps the model timeout as the kill deadline", {}, false, 30_000],
] as const)("%s", async (scopeKey, args, allowBackground, timeoutMs) => {
  const tool = execTool({ allowBackground, timeoutSec: 1800, scopeKey });
  const execution = tool.execute("bounded", { command: "sleep 60", timeoutSeconds: 30, ...args });
  await child.ready();
  expect(child.spawn.mock.calls[0]?.[0].timeoutMs).toBe(timeoutMs);
  child.completed.resolve({ code: 0, signal: null });
  await execution;
  await waitForExecScope(scopeKey);
});
