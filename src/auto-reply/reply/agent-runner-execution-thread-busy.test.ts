import { afterEach, describe, expect, it, vi } from "vitest";
import type { runEmbeddedAgent } from "../../agents/embedded-agent.js";
import { AgentHarnessPreflightError } from "../../agents/harness/errors.js";
import { createAgentRunDirectAbortError } from "../../agents/run-termination.js";
import {
  createMinimalRunAgentTurnParams,
  createMockReplyOperation,
  getExecuteAgentTurnForTest,
  getRawExecuteAgentTurnForTest,
  setupAgentRunnerExecutionTestState,
} from "./agent-runner-execution.test-support.js";

type EmbeddedAgentParams = Parameters<typeof runEmbeddedAgent>[0];

const state = await setupAgentRunnerExecutionTestState();

// Mirrors the owner-certified refusal a native harness raises while another run holds
// its thread, before any native turn starts (openclaw#206500).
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

  // The busy code is opt-in: harness plugins that never set it keep terminal refusals.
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
