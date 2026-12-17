import type { Static } from "typebox";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ToolInterruptedByUser } from "../../packages/agent-core/src/tool-interruption.js";
import { withExecRequestTurn } from "../infra/exec-request-context.js";
import type { RunExit } from "../process/supervisor/types.js";
import { createDeferredCore } from "../shared/deferred.js";
import { createTestOperatorAuthority } from "./admitted-run-context.test-support.js";
import { wrapToolWithAbortSignal } from "./agent-tools.abort.js";
import { captureExecRequestCancellation } from "./bash-process-control.js";
import { getFinishedSession, getSession, waitForExecScope } from "./bash-process-registry.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { createRunExit } from "./bash-tools.exec-runtime.test-support.js";
import { createProcessTool } from "./bash-tools.process.js";
import type { execSchema } from "./bash-tools.schemas.js";
import { waitForPendingBridgeSettlement } from "./code-mode-state.js";
import { applyCodeModeCatalog } from "./code-mode.js";
import {
  createCodeModeHarness,
  resetCodeModeTestState,
  resultDetails,
  testing,
} from "./code-mode.test-support.js";
import { SESSIONS_YIELD_ABORT_REASON } from "./embedded-agent-runner/run/attempt-sessions-yield.js";
import { createLazyExecTool } from "./lazy-exec-tool.js";
import {
  createAgentRunDirectAbortError,
  createAgentRunRestartAbortError,
} from "./run-termination.js";

const supervisorMockState = vi.hoisted(() => ({
  onSpawn: undefined as (() => void) | undefined,
  holdCancellation: false,
  finish: new Map<string, () => void>(),
  cancelled: [] as string[],
}));

vi.mock("../process/supervisor/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../process/supervisor/index.js")>();
  let counter = 0;
  return {
    ...actual,
    getProcessSupervisor: () => ({
      spawn: async (input: { runId?: string }) => {
        supervisorMockState.onSpawn?.();
        const runId = input.runId ?? `mock-run-${++counter}`;
        const activity = { resultSettled: false, lastOutputAtMs: Date.now() };
        const completion = createDeferredCore<RunExit>();
        const settle = (reason: "manual-cancel" | "exit") => {
          if (activity.resultSettled) {
            return;
          }
          activity.resultSettled = true;
          completion.resolve(
            createRunExit({
              reason,
              exitCode: reason === "exit" ? 0 : null,
            }),
          );
        };
        supervisorMockState.finish.set(runId, () => settle("exit"));
        return {
          activity,
          runId,
          startedAtMs: Date.now(),
          stdin: undefined,
          wait: () => completion.promise,
          cancel: () => {
            supervisorMockState.cancelled.push(runId);
            if (!supervisorMockState.holdCancellation) {
              settle("manual-cancel");
            }
          },
        };
      },
      cancel: vi.fn(),
      cancelScope: vi.fn(),
    }),
  };
});

vi.mock("../infra/shell-env.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/shell-env.js")>()),
  getShellPathFromLoginShell: vi.fn(() => null),
  resolveShellEnvFallbackTimeoutMs: vi.fn(() => 0),
}));

vi.mock("./bash-tools.exec-host-gateway.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./bash-tools.exec-host-gateway.js")>()),
  processGatewayAllowlist: vi.fn(async () => ({})),
}));

vi.mock("./bash-tools.exec-host-node.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./bash-tools.exec-host-node.js")>()),
  executeNodeHostCommand: vi.fn(async () => {
    throw new Error("node host not expected in background abort tests");
  }),
}));

const command = { command: "fixture-command", timeoutSeconds: 60 };
function identity(runId: string, sessionKey: string, sessionId: string) {
  return { runId, sessionKey, sessionId, agentId: "main" };
}
const makeTool = (owner: Partial<ReturnType<typeof identity>>, scopeKey: string) =>
  createLazyExecTool({
    host: "gateway",
    security: "full",
    ask: "off",
    allowBackground: true,
    notifyOnExit: false,
    ...owner,
    scopeKey,
  });

async function finishProcesses() {
  for (const finish of supervisorMockState.finish.values()) {
    finish();
  }
  await vi.advanceTimersByTimeAsync(60_000);
}

function runningSession(details: ReturnType<typeof resultDetails>) {
  if (details.status !== "running" || typeof details.sessionId !== "string") {
    throw new Error("Expected a supervised command");
  }
  return details.sessionId;
}

async function yieldExec(
  tool: ReturnType<typeof createLazyExecTool>,
  runId: string,
  args: Static<typeof execSchema>,
  signal: AbortSignal,
  codeMode = false,
  scopeKey?: string,
) {
  const spawned = createDeferredCore();
  supervisorMockState.onSpawn = () => spawned.resolve();
  const harness = codeMode ? createCodeModeHarness() : undefined;
  if (harness) {
    applyCodeModeCatalog({
      ...harness.ctx,
      tools: [...harness.tools, tool, createProcessTool({ scopeKey })],
    });
  }
  const pending = harness
    ? harness.tools[0]!.execute(
        runId,
        { code: `return await exec(${JSON.stringify(args)});` },
        signal,
      )
    : tool.execute(runId, args, signal);
  await Promise.race([
    spawned.promise,
    pending.then((result) => {
      throw new Error(`Exec did not start: ${JSON.stringify(resultDetails(result))}`);
    }),
  ]);
  await vi.advanceTimersByTimeAsync(args.awaitResults ? 120_000 : 10);
  const details = resultDetails(await pending);
  if (harness) {
    expect(details.status).toBe("completed");
  }
  return runningSession(harness ? resultDetails({ details: details.value }) : details);
}

beforeEach(() => {
  vi.clearAllMocks();
  supervisorMockState.onSpawn = undefined;
  supervisorMockState.holdCancellation = false;
  supervisorMockState.finish.clear();
  supervisorMockState.cancelled.length = 0;
});

afterEach(async () => {
  resetProcessRegistryForTests();
  vi.useRealTimers();
  await resetCodeModeTestState();
});

test("a direct command can release its foreground wait once and keep the same process", async () => {
  const scopeKey = "chat:bash";
  const released: boolean[] = [];
  const tool = createLazyExecTool({
    host: "gateway",
    security: "full",
    ask: "off",
    scopeKey,
    notifyOnExit: false,
    onForegroundWait: (background) => released.push(background(), background()),
  });
  try {
    const result = await tool.execute("chat-bash", { ...command, yieldMs: 30_000 });
    const id = runningSession(resultDetails(result));
    expect(released).toEqual([true, false]);
    expect([...supervisorMockState.finish.keys()]).toEqual([id]);
    expect(getSession(id)?.backgrounded).toBe(true);
    expect(supervisorMockState.cancelled).toEqual([]);
  } finally {
    for (const finish of supervisorMockState.finish.values()) {
      finish();
    }
    await waitForExecScope(scopeKey);
  }
});

test("a new message ends a foreground exec wait and leaves the command running", async () => {
  const owner = identity("steer-now", "agent:main:steer-now", "steer-now-session");
  const runAbort = new AbortController();
  const callAbort = new AbortController();
  const spawned = createDeferredCore();
  supervisorMockState.onSpawn = () => spawned.resolve();
  const tool = wrapToolWithAbortSignal(makeTool(owner, owner.sessionKey), runAbort.signal);
  const pending = tool.execute("foreground", { ...command, awaitResults: true }, callAbort.signal);
  try {
    await spawned.promise;
    callAbort.abort(new ToolInterruptedByUser());
    const sessionId = runningSession(resultDetails(await pending));
    expect(runAbort.signal.aborted).toBe(false);
    expect(supervisorMockState.cancelled).toEqual([]);
    expect(getSession(sessionId)?.backgrounded).toBe(true);
  } finally {
    for (const finish of supervisorMockState.finish.values()) {
      finish();
    }
    await waitForExecScope(owner.sessionKey);
  }
});

test.each([
  ["finish", SESSIONS_YIELD_ABORT_REASON],
  ["request stop", SESSIONS_YIELD_ABORT_REASON],
  ["call stop", createAgentRunDirectAbortError("rpc")],
  ["handoff without process", SESSIONS_YIELD_ABORT_REASON],
  ["caller copy of handoff", { ...SESSIONS_YIELD_ABORT_REASON }],
] as const)("a parked pending exec handles %s", async (outcome, reason) => {
  const owner = identity("parked-exec", "agent:main:parked-exec", "parked-exec-session");
  const request = new AbortController();
  const invocation = new AbortController();
  await withExecRequestTurn({ identity: owner, abortSignal: request.signal }, async () => {
    const spawned = createDeferredCore();
    supervisorMockState.onSpawn = () => spawned.resolve();
    const harness = createCodeModeHarness({ abortSignal: invocation.signal });
    const tools = [...harness.tools, makeTool(owner, owner.sessionKey)];
    if (outcome !== "handoff without process") {
      tools.push(createProcessTool({ scopeKey: owner.sessionKey }));
    }
    applyCodeModeCatalog({ ...harness.ctx, tools });
    const result = harness.tools[0]!.execute(
      "park-command",
      {
        code: `const pending = exec(${JSON.stringify({ ...command, yieldMs: 15_000 })}); await yield_control(); return await pending;`,
        awaitResults: false,
      },
      invocation.signal,
    );
    try {
      await spawned.promise;
      const parked = resultDetails(await result);
      expect(parked.status).toBe("waiting");
      const pending = testing.activeRuns.get(String(parked.runId))?.pending ?? [];
      expect(pending.some((entry) => entry.method === "callValue" && !entry.settled)).toBe(true);
      const sessionId = [...supervisorMockState.finish.keys()][0]!;
      expect(getSession(sessionId)?.backgrounded).toBe(false);
      invocation.abort(reason);
      await waitForPendingBridgeSettlement(pending, {
        kind: "draining",
        requiredRequestIds: pending.map((entry) => entry.id),
      });
      if (outcome !== "finish" && outcome !== "request stop") {
        expect(supervisorMockState.cancelled).toEqual([sessionId]);
        await waitForExecScope(owner.sessionKey);
        expect(getSession(sessionId)).toBeUndefined();
        return;
      }
      expect(supervisorMockState.cancelled).toEqual([]);
      expect(getSession(sessionId)?.backgrounded).toBe(true);
      if (outcome === "request stop") {
        request.abort(createAgentRunDirectAbortError("rpc"));
      } else {
        supervisorMockState.finish.get(sessionId)?.();
      }
      await waitForExecScope(owner.sessionKey);
      expect(getFinishedSession(sessionId)?.exitReason).toBe(
        outcome === "finish" ? "exit" : "manual-cancel",
      );
    } finally {
      for (const finish of supervisorMockState.finish.values()) {
        finish();
      }
      await result;
      await waitForExecScope(owner.sessionKey);
    }
  });
});

test.each([
  { owned: false, reason: "unowned", abort: () => createAgentRunDirectAbortError("rpc") },
  {
    owned: true,
    reason: "Stop after required handoff",
    required: true,
    abort: () => createAgentRunDirectAbortError("rpc"),
  },
  { owned: true, reason: "Stop", abort: () => createAgentRunDirectAbortError("rpc") },
  { owned: true, reason: "restart", abort: createAgentRunRestartAbortError },
])("yielded exec survives disposal until $reason", async (scenario) => {
  const { owned, abort } = scenario;
  vi.useFakeTimers();
  const returned = createDeferredCore<string>();
  const finishTurn = createDeferredCore();
  const owner = identity("yielded-stop", "agent:main:yielded-stop", "yielded-session");
  const request = new AbortController();
  const invocation = new AbortController();
  const execute = async () => {
    const tool = makeTool(owned ? owner : {}, owner.sessionKey);
    const args =
      "required" in scenario && scenario.required
        ? { ...command, timeoutSeconds: 0, awaitResults: true }
        : { ...command, yieldMs: 10 };
    returned.resolve(await yieldExec(tool, "ordinary-command", args, invocation.signal));
    await finishTurn.promise;
  };
  const running = owned
    ? withExecRequestTurn({ identity: owner, abortSignal: request.signal }, execute)
    : execute();
  try {
    const sessionId = await returned.promise;
    invocation.abort();
    expect(supervisorMockState.cancelled).toEqual([]);
    if (owned) {
      request.abort(abort());
    } else {
      supervisorMockState.finish.get(sessionId)?.();
    }
    finishTurn.resolve();
    expect(supervisorMockState.cancelled).toEqual(owned ? [sessionId] : []);
    await running;
    await waitForExecScope(owner.sessionKey);
    expect(getFinishedSession(sessionId)).toMatchObject({
      exited: true,
      exitReason: owned ? "manual-cancel" : "exit",
    });
  } finally {
    finishTurn.resolve();
    await finishProcesses();
    await running;
    await waitForExecScope(owner.sessionKey);
  }
});

test.each([false, true])(
  "request Stop preserves tool disposal, services and new requests (Code Mode=%s)",
  async (codeMode) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    const sessionKey = "agent:main:request-stop";
    const source = new AbortController();
    const toolLifetime = new AbortController();
    async function launch(runId: string, independent = false) {
      const owner = identity(runId, sessionKey, "request-stop-session");
      return withExecRequestTurn({ identity: owner, abortSignal: source.signal }, () =>
        yieldExec(
          makeTool(owner, sessionKey),
          runId,
          { ...command, ...(independent ? { background: true } : { yieldMs: 10 }) },
          toolLifetime.signal,
          codeMode,
          sessionKey,
        ),
      );
    }
    const ordinary = await launch("original");
    const service = await launch("service", true);
    const cancellation = captureExecRequestCancellation(
      identity("original", sessionKey, "request-stop-session"),
    );
    const next = await launch("new-human-request");
    toolLifetime.abort();
    expect(supervisorMockState.cancelled).toEqual([]);
    try {
      expect(cancellation.cancel()).toBe(true);
      await cancellation.settle();
      expect(supervisorMockState.cancelled).toEqual([ordinary]);
      expect(getFinishedSession(ordinary)).toMatchObject({
        exited: true,
        exitReason: "manual-cancel",
      });
      expect(getSession(service)?.exited).toBe(false);
      expect(getSession(next)?.exited).toBe(false);
      supervisorMockState.finish.get(service)?.();
      supervisorMockState.finish.get(next)?.();
      await waitForExecScope(sessionKey);
      expect(getFinishedSession(next)).toMatchObject({ exitCode: 0, exitReason: "exit" });
    } finally {
      await finishProcesses();
      await waitForExecScope(sessionKey);
    }
  },
);

test("access loss stops only the named person's independent service", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  const sessionKey = "agent:main:service-access-loss";
  const launch = async (runId: string, profileId: string) => {
    const owner = {
      ...identity(runId, sessionKey, "service-access-session"),
      initiatingPersonalOperator: createTestOperatorAuthority({ profileId, scopes: [] }),
    };
    return withExecRequestTurn({ identity: owner }, () =>
      yieldExec(
        makeTool(owner, sessionKey),
        runId,
        { ...command, background: true },
        new AbortController().signal,
      ),
    );
  };
  const selected = await launch("service-selected", "selected");
  const unrelated = await launch("service-unrelated", "unrelated");
  try {
    expect(captureExecRequestCancellation({ runId: "service-selected" }).cancel()).toBe(false);
    const stopped = captureExecRequestCancellation(
      {},
      (requester) => requester.initiatingPersonalOperator?.profileId === "selected",
      { includeIndependentServices: true },
    );
    expect(stopped.cancel()).toBe(true);
    await stopped.settle();
    expect(supervisorMockState.cancelled).toEqual([selected]);
    expect(getFinishedSession(selected)).toMatchObject({ exitReason: "manual-cancel" });
    expect(getSession(unrelated)?.exited).toBe(false);
  } finally {
    await finishProcesses();
    await waitForExecScope(sessionKey);
  }
});
