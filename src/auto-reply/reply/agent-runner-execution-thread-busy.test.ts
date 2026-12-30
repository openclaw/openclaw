import { afterEach, describe, expect, it, vi } from "vitest";
import type { runEmbeddedAgent } from "../../agents/embedded-agent.js";
import { AgentHarnessPreflightError } from "../../agents/harness/errors.js";
import { createAgentRunDirectAbortError } from "../../agents/run-termination.js";
import * as sessionSuspension from "../../agents/session-suspension.js";
import {
  createMinimalRunAgentTurnParams,
  createMockReplyOperation,
  createTestFallbackSummaryError,
  getExecuteAgentTurnForTest,
  getRawExecuteAgentTurnForTest,
  runFallbackCandidate,
  setupAgentRunnerExecutionTestState,
  type FallbackRunnerParams,
} from "./agent-runner-execution.test-support.js";

type EmbeddedAgentParams = Parameters<typeof runEmbeddedAgent>[0];

const state = await setupAgentRunnerExecutionTestState();

class ThreadBusyRefusal extends AgentHarnessPreflightError {
  override readonly code = "NATIVE_THREAD_BUSY";
  constructor() {
    super("Codex thread thread-1 still has background work after waiting for cleanup");
  }
}

async function runWithTimers<T>(promise: Promise<T>): Promise<T> {
  let settled = false;
  const markSettled = () => {
    settled = true;
  };
  void promise.then(markSettled, markSettled);
  await vi.waitUntil(
    async () => {
      await vi.advanceTimersByTimeAsync(5_000);
      return settled;
    },
    { interval: 1, timeout: 10_000 },
  );
  return await promise;
}

function createTurn(abortSignal?: AbortSignal) {
  const { replyOperation, failMock } = createMockReplyOperation({ abortSignal });
  const params = createMinimalRunAgentTurnParams({ replyOperation });
  return { params, failMock };
}

describe("busy native thread refusals", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("answers the queued input once after the thread frees, without a second inbound message", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    state.runEmbeddedAgentMock
      .mockImplementationOnce(async (params: EmbeddedAgentParams) => {
        await params.onAgentEvent?.({
          stream: "run_status",
          data: { phase: "waiting_for_model", reason: "slot" },
        });
        throw new ThreadBusyRefusal();
      })
      .mockRejectedValueOnce(new ThreadBusyRefusal())
      .mockImplementationOnce(async (params: EmbeddedAgentParams) => {
        params.onExecutionPhase?.({ phase: "turn_accepted" });
        return { payloads: [{ text: "answer" }], meta: {} };
      });
    const { params, failMock } = createTurn();
    const executeAgentTurn = await getExecuteAgentTurnForTest();

    const result = await runWithTimers(executeAgentTurn(params));

    expect(state.runEmbeddedAgentMock).toHaveBeenCalledTimes(3);
    expect(failMock).not.toHaveBeenCalled();
    expect(result.kind).toBe("success");
  });

  it("never replays a run once an attempt reached native work", async () => {
    const refusal = new ThreadBusyRefusal();
    state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
      params.onExecutionPhase?.({ phase: "turn_accepted" });
      throw refusal;
    });
    const { params, failMock } = createTurn();
    const executeAgentTurn = await getExecuteAgentTurnForTest();

    const result = await executeAgentTurn(params);

    expect(state.runEmbeddedAgentMock).toHaveBeenCalledOnce();
    expect(failMock).toHaveBeenCalledWith("run_failed", refusal);
    expect(result).toMatchObject({ kind: "final", payload: { isError: true } });
  });

  it.each([
    ["without a code", new AgentHarnessPreflightError("Codex thread thread-1 is claimed")],
    [
      "with another code",
      new (class extends AgentHarnessPreflightError {
        override readonly code = "PLUGIN_HARNESS_BUSY";
      })("Plugin harness refused"),
    ],
  ])("keeps uncertified preflight refusals terminal (%s)", async (_label, refusal) => {
    state.runEmbeddedAgentMock.mockRejectedValueOnce(refusal);
    const { params, failMock } = createTurn();
    const executeAgentTurn = await getExecuteAgentTurnForTest();

    await executeAgentTurn(params);

    expect(state.runEmbeddedAgentMock).toHaveBeenCalledOnce();
    expect(failMock).toHaveBeenCalledWith("run_failed", refusal);
  });

  it("stops after the retry budget and tells the sender the message was not processed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const attemptTimes: number[] = [];
    state.runEmbeddedAgentMock.mockImplementation(async () => {
      attemptTimes.push(Date.now());
      throw new ThreadBusyRefusal();
    });
    const { params, failMock } = createTurn();
    const executeAgentTurn = await getExecuteAgentTurnForTest();

    const result = await runWithTimers(executeAgentTurn(params));

    const waitedMs = attemptTimes.at(-1)! - attemptTimes[0]!;
    expect(attemptTimes.length).toBeGreaterThan(2);
    expect(attemptTimes.length).toBeLessThan(20);
    expect(waitedMs).toBeGreaterThan(5 * 60_000);
    expect(waitedMs).toBeLessThanOrEqual(10 * 60_000);
    expect(failMock).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      kind: "final",
      payload: {
        text: expect.stringMatching(/message was not processed.*send it again/i),
        isError: true,
      },
    });
  });

  it("lets Stop end the wait without another attempt", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    state.runEmbeddedAgentMock.mockRejectedValue(new ThreadBusyRefusal());
    const stop = new AbortController();
    const { params } = createTurn(stop.signal);
    const execute = await getRawExecuteAgentTurnForTest();

    const pending = execute(params);
    while (state.runEmbeddedAgentMock.mock.calls.length === 0) {
      await vi.advanceTimersByTimeAsync(100);
    }
    stop.abort(createAgentRunDirectAbortError("rpc"));
    const result = await runWithTimers(pending);

    expect(state.runEmbeddedAgentMock).toHaveBeenCalledOnce();
    expect(result.outcome).toMatchObject({ kind: "aborted", reason: "user" });
  });
});

describe("command results waiting for a Claude slot", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const suspension = {
    cfg: {},
    sessionId: "session",
    reason: "circuit_open" as const,
    failedProvider: "backup-provider",
    failedModel: "backup",
  };

  function refuseForSlot(params: FallbackRunnerParams): never {
    params.onCliSlotSuspension?.(suspension);
    throw createTestFallbackSummaryError({
      message: "All models failed",
      attempts: [
        {
          provider: "claude-cli",
          model: "sonnet",
          error: "full",
          reason: "overloaded",
          code: "cli_live_session_limit",
        },
        {
          provider: "backup-provider",
          model: "backup",
          error: "skipped",
          reason: "auth",
          code: "MODEL_FALLBACK_SKIPPED",
        },
      ],
    });
  }

  function createCompletionTurn(abortSignal?: AbortSignal) {
    const { params } = createTurn(abortSignal);
    params.followupRun.run.internalEventExecution = {
      execCompletion: true,
      onStarted: () => {},
      onTerminal: async () => {},
    } as unknown as typeof params.followupRun.run.internalEventExecution;
    return params;
  }

  it.each([
    { outcome: "a slot opens", refusals: 3, suspended: 0, kind: "success" },
    { outcome: "no slot opens", refusals: Infinity, suspended: 1, kind: "final" },
  ])("suspends $suspended times when $outcome", async ({ refusals, suspended, kind }) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    using suspend = vi.spyOn(sessionSuspension, "suspendSession").mockResolvedValue(undefined);
    let attempts = 0;
    state.runWithModelFallbackMock.mockImplementation(async (params: FallbackRunnerParams) => {
      attempts += 1;
      if (attempts <= refusals) {
        refuseForSlot(params);
      }
      return await runFallbackCandidate(params, "anthropic", "claude");
    });
    state.runEmbeddedAgentMock.mockResolvedValue({ payloads: [{ text: "answer" }], meta: {} });
    const executeAgentTurn = await getExecuteAgentTurnForTest();

    const result = await runWithTimers(executeAgentTurn(createCompletionTurn()));

    expect(result.kind).toBe(kind);
    expect(attempts).toBeGreaterThan(3);
    expect(suspend.mock.calls).toEqual(Array.from({ length: suspended }, () => [suspension]));
  });

  it("lets Stop end the wait without suspending the session", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    using suspend = vi.spyOn(sessionSuspension, "suspendSession").mockResolvedValue(undefined);
    state.runWithModelFallbackMock.mockImplementation(async (params: FallbackRunnerParams) =>
      refuseForSlot(params),
    );
    const stop = new AbortController();
    const execute = await getRawExecuteAgentTurnForTest();

    const pending = execute(createCompletionTurn(stop.signal));
    while (state.runWithModelFallbackMock.mock.calls.length === 0) {
      await vi.advanceTimersByTimeAsync(100);
    }
    stop.abort(createAgentRunDirectAbortError("rpc"));
    const result = await runWithTimers(pending);

    expect(result.outcome).toMatchObject({ kind: "aborted", reason: "user" });
    expect(state.runWithModelFallbackMock).toHaveBeenCalledOnce();
    expect(suspend).not.toHaveBeenCalled();
  });
});
