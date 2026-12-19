import { afterEach, expect, it, vi } from "vitest";
import { recordAgentRunTerminalOutcome } from "../channels/turn/agent-run-terminal-outcome.js";
import type { RuntimeEnv } from "../runtime.js";
import { runLocalAgentCliTurn } from "./agent-local-turn.js";

const mocks = vi.hoisted(() => ({
  agentCommand: vi.fn(),
  listUnsettledRequesterChildren: vi.fn(),
  killSubagentRunAdmin: vi.fn(),
  listCollectorRunsForRequester: vi.fn(async (): Promise<unknown[]> => []),
}));

vi.mock("./agent.js", () => ({ agentCommand: mocks.agentCommand }));
vi.mock("../config/io.js", () => ({ captureRuntimeConfigAsyncReader: () => async () => ({}) }));
vi.mock("../config/config.js", () => ({ getRuntimeConfig: () => ({}) }));
vi.mock("../plugins/one-shot-diagnostics.js", () => ({
  startOneShotDiagnosticsExporters: async () => null,
}));
vi.mock("../agents/subagents/registry/subagent-registry.js", () => ({
  listUnsettledRequesterChildren: mocks.listUnsettledRequesterChildren,
  listCollectorRunsForRequester: mocks.listCollectorRunsForRequester,
}));
vi.mock("../agents/subagents/registry/subagent-control.js", () => ({
  killSubagentRunAdmin: mocks.killSubagentRunAdmin,
}));
vi.mock("../agents/embedded-agent-runner/runs.js", () => ({
  abortAndDrainEmbeddedAgentRun: async () => ({ aborted: false, drained: true }),
}));
vi.mock("../process/gateway-work-admission.js", () => ({
  waitForGatewayRootWorkIdle: async () => undefined,
}));

afterEach(() => {
  vi.clearAllMocks();
  process.exitCode = undefined;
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
