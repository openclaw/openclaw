import { afterEach, expect, it, vi } from "vitest";
import { isEmbeddedAgentRunHandleActive } from "../agents/embedded-agent-runner/runs.js";
import {
  clearTestEmbeddedRun,
  createEmbeddedRunHandle,
  registerTestEmbeddedRun,
} from "../agents/embedded-agent-runner/runs.test-support.js";
import { recordAgentRunTerminalOutcome } from "../channels/turn/agent-run-terminal-outcome.js";
import { setGatewayDedupeEntry } from "../gateway/agent-turn/agent-job.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import { recordResumedAgentRunReply } from "../infra/resumed-agent-run-replies.js";
import type { RuntimeEnv } from "../runtime.js";
import { runLocalAgentCliTurn } from "./agent-local-turn.js";

const mocks = vi.hoisted(() => ({
  agentCommand: vi.fn(),
  listUnsettledRequesterChildren: vi.fn(),
  killSubagentRunAdmin: vi.fn(),
  listCollectorRunsForRequester: vi.fn(async (): Promise<unknown[]> => []),
}));

vi.mock("./agent.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent.js")>()),
  agentCommand: mocks.agentCommand,
}));
vi.mock("../config/io.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/io.js")>()),
  captureRuntimeConfigAsyncReader: () => async () => ({}),
}));
vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  getRuntimeConfig: () => ({}),
}));
vi.mock("../plugins/one-shot-diagnostics.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/one-shot-diagnostics.js")>()),
  startOneShotDiagnosticsExporters: async () => null,
}));
vi.mock("../agents/subagents/registry/subagent-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/subagents/registry/subagent-registry.js")>()),
  listUnsettledRequesterChildren: mocks.listUnsettledRequesterChildren,
  listCollectorRunsForRequester: mocks.listCollectorRunsForRequester,
}));
vi.mock("../agents/subagents/registry/subagent-control.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/subagents/registry/subagent-control.js")>()),
  killSubagentRunAdmin: mocks.killSubagentRunAdmin,
}));
vi.mock("../process/gateway-work-admission.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../process/gateway-work-admission.js")>()),
  waitForGatewayRootWorkIdle: async () => undefined,
}));

afterEach(() => {
  vi.clearAllMocks();
  process.exitCode = undefined;
});

it.each(["ok", "error"])("reports the yielded follow-up in plain mode (%s)", async (status) => {
  const sessionKey = "agent:main:yield";
  const runId = `follow-up-${status}`;
  const child = {
    runId: "child",
    childSessionKey: "agent:main:subagent:child",
    expectsCompletionMessage: true,
  };
  mocks.listUnsettledRequesterChildren.mockResolvedValue([]);
  mocks.agentCommand.mockImplementationOnce(async () => {
    const lifecycle = (id: string, key: string, phase: string) =>
      emitAgentEvent({
        runId: id,
        sessionKey: key,
        stream: "lifecycle",
        data: { phase, startedAt: Date.now() },
      });
    lifecycle(child.runId, child.childSessionKey, "end");
    lifecycle(runId, sessionKey, "start");
    lifecycle(runId, sessionKey, status === "ok" ? "end" : "error");
    const payload = status === "ok" ? { status } : { status, error: "Request rejected" };
    if (status === "ok") {
      recordResumedAgentRunReply(runId, [{ text: "Final answer" }]);
    }
    setGatewayDedupeEntry({
      dedupe: new Map(),
      key: `agent:${runId}`,
      entry: { ts: Date.now(), ok: status === "ok", payload },
    });
    return recordAgentRunTerminalOutcome(
      { payloads: [], meta: { yielded: true }, acceptedSessionSpawns: [child] },
      "completed",
    );
  });
  const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
  await runLocalAgentCliTurn(
    { message: "hi", sessionKey, abortSignal: new AbortController().signal },
    runtime,
  );
  if (status === "ok") {
    expect(runtime.log).toHaveBeenCalledExactlyOnceWith("Final answer");
    expect(process.exitCode).toBe(0);
  } else {
    expect(process.exitCode).toBe(1);
    expect(runtime.error).toHaveBeenCalledWith("The follow-up reply failed: Request rejected");
  }
});

it.each([false, true])("reports unfinished child work (retired: %s)", async (retired) => {
  const sessionKey = "agent:main:main";
  let pending = true;
  const child = {
    runId: "run-child",
    childSessionKey: "agent:main:subagent:child",
    label: "stuck-child-7\n\u001b[31mforged (cancelled)",
    state: retired ? "completing" : "running",
    wakeArmed: retired,
  };
  mocks.agentCommand.mockResolvedValue(
    recordAgentRunTerminalOutcome(
      { payloads: [], meta: { agentMeta: { sessionId: "s1" } }, acceptedSessionSpawns: [{}] },
      "completed",
    ),
  );
  mocks.listUnsettledRequesterChildren.mockImplementation(async () =>
    pending ? [{ ...child, startedAt: Date.now() }] : [],
  );
  mocks.killSubagentRunAdmin.mockImplementation(async () => {
    pending = !retired;
    return {
      found: true,
      killed: false,
      ...(retired ? { continuationRetired: true } : { error: "authority mismatch" }),
    };
  });
  const errors: string[] = [];
  const runtime: RuntimeEnv = {
    log: vi.fn(),
    error: (line) => errors.push(String(line)),
    exit: vi.fn(),
  };

  await runLocalAgentCliTurn(
    { message: "hi", sessionKey, abortSignal: new AbortController().signal },
    runtime,
  );

  expect(mocks.killSubagentRunAdmin).toHaveBeenCalledWith(
    expect.objectContaining({
      expectedRunId: "run-child",
      expectedOwnerKey: sessionKey,
      suppressTaskDelivery: true,
    }),
  );
  expect(process.exitCode).toBe(1);
  expect(errors).toEqual([
    `Stopped unfinished work this run started: stuck-child-7\\nforged (cancelled) (${retired ? "cancelled" : "still running"})`,
  ]);
});

it("aborts and drains an active follow-up at the local timeout", { timeout: 10_000 }, async () => {
  const sessionKey = "agent:main:active-follow-up";
  const sessionId = "active-follow-up-session";
  const handle = createEmbeddedRunHandle({
    runId: "active-follow-up-run",
    abort: () => clearTestEmbeddedRun(sessionId, handle),
  });
  const operation = registerTestEmbeddedRun(sessionId, handle, sessionKey);
  operation.setPhase("running");
  mocks.agentCommand.mockResolvedValue(
    recordAgentRunTerminalOutcome(
      {
        payloads: [],
        meta: { agentMeta: { sessionId }, yielded: true },
        acceptedSessionSpawns: [
          {
            runId: "finished-child-run",
            childSessionKey: "agent:main:subagent:finished-child",
            expectsCompletionMessage: true,
          },
        ],
      },
      "completed",
    ),
  );
  mocks.listUnsettledRequesterChildren.mockResolvedValue([]);
  const errors: string[] = [];
  const runtime: RuntimeEnv = {
    log: vi.fn(),
    error: (line) => errors.push(String(line)),
    exit: vi.fn(),
  };

  try {
    expect(isEmbeddedAgentRunHandleActive(sessionId)).toBe(true);
    await runLocalAgentCliTurn(
      {
        message: "hi",
        sessionKey,
        json: true,
        timeout: "1",
        abortSignal: new AbortController().signal,
      },
      runtime,
    );

    expect(operation.abortSignal.aborted).toBe(true);
    expect(isEmbeddedAgentRunHandleActive(sessionId)).toBe(false);
    expect(errors).toContain(
      "Stopped unfinished work this run started: the follow-up turn (cancelled)",
    );
    expect(process.exitCode).toBe(1);
  } finally {
    clearTestEmbeddedRun(sessionId, handle);
  }
});

it.each([
  { alreadyActive: true, failed: false },
  { alreadyActive: false, failed: false },
  { alreadyActive: false, failed: true },
])(
  "drains the follow-up across child retirement (active: $alreadyActive, failure: $failed)",
  async ({ alreadyActive, failed }) => {
    const sessionKey = "agent:main:retiring-child-follow-up";
    const sessionId = "retiring-child-parent-session";
    const handle = createEmbeddedRunHandle({
      runId: "retiring-child-parent-run",
      abort: () => clearTestEmbeddedRun(sessionId, handle),
    });
    let operation: ReturnType<typeof registerTestEmbeddedRun> | undefined;
    if (alreadyActive) {
      operation = registerTestEmbeddedRun(sessionId, handle, sessionKey);
      operation.setPhase("running");
    }
    let pending = true;
    const child = {
      runId: "retiring-child-run",
      childSessionKey: "agent:main:subagent:retiring-child",
      label: "retiring-child",
    };
    mocks.agentCommand.mockResolvedValue(
      recordAgentRunTerminalOutcome(
        {
          payloads: [],
          meta: { agentMeta: { sessionId } },
          acceptedSessionSpawns: [child],
        },
        "failed",
      ),
    );
    mocks.listUnsettledRequesterChildren.mockImplementation(async () =>
      pending ? [{ ...child, startedAt: Date.now() }] : [],
    );
    const retirementError = new Error("child retirement failed");
    mocks.killSubagentRunAdmin.mockImplementation(async () => {
      if (alreadyActive) {
        expect(operation?.abortSignal.aborted).toBe(true);
      }
      if (!operation) {
        operation = registerTestEmbeddedRun(sessionId, handle, sessionKey);
        operation.setPhase("running");
      }
      if (failed) {
        throw retirementError;
      }
      pending = false;
      return { found: true, killed: false, continuationRetired: true };
    });

    try {
      const turn = runLocalAgentCliTurn(
        { message: "hi", sessionKey, abortSignal: new AbortController().signal },
        { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
      );
      if (failed) {
        await expect(turn).rejects.toBe(retirementError);
      } else {
        await turn;
      }
      expect(operation).toBeDefined();
      expect(operation?.abortSignal.aborted).toBe(true);
      expect(isEmbeddedAgentRunHandleActive(sessionId)).toBe(false);
    } finally {
      clearTestEmbeddedRun(sessionId, handle);
    }
  },
);

it("cancels a collector still queued for a slot when the turn fails", async () => {
  mocks.agentCommand.mockResolvedValue(
    recordAgentRunTerminalOutcome(
      { payloads: [], meta: { agentMeta: { sessionId: "s1" } }, acceptedSessionSpawns: [{}] },
      "failed",
    ),
  );
  mocks.listUnsettledRequesterChildren.mockResolvedValue([]);
  let queued = true;
  mocks.listCollectorRunsForRequester.mockImplementation(async () =>
    queued
      ? [
          {
            runId: "run-queued",
            childSessionKey: "agent:main:subagent:queued",
            label: "queued-collector",
            createdAt: Date.now(),
            execution: {},
          },
        ]
      : [],
  );
  mocks.killSubagentRunAdmin.mockImplementation(async () => {
    queued = false;
    return { found: true, killed: true };
  });
  const errors: string[] = [];
  const runtime: RuntimeEnv = {
    log: vi.fn(),
    error: (line) => errors.push(String(line)),
    exit: vi.fn(),
  };

  await runLocalAgentCliTurn(
    { message: "hi", sessionKey: "agent:main:main", abortSignal: new AbortController().signal },
    runtime,
  );

  expect(mocks.killSubagentRunAdmin).toHaveBeenCalledWith(
    expect.objectContaining({ expectedRunId: "run-queued" }),
  );
  expect(process.exitCode).toBe(1);
  expect(errors.join("\n")).toContain("queued-collector (cancelled)");
});
