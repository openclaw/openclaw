import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { buildPreparedCliRunContext } from "../../agents/cli-runner.test-helpers.js";
import {
  assertCliLiveSessionCapacity,
  createCliLiveSessionCapability,
} from "../../agents/cli-runner/cli-live-session-registry.js";
import type { runEmbeddedAgent } from "../../agents/embedded-agent.js";
import { FailoverError } from "../../agents/failover-error.js";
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

describe("user turns waiting for a Claude slot", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function userTurn(wait?: boolean, budgetMs?: number, abortSignal?: AbortSignal) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const turn = createTurn(abortSignal);
    turn.params.followupRun.run.config = {
      ...(wait !== undefined && { agents: { defaults: { cliLiveSessionWait: wait } } }),
      ...(budgetMs && { timeouts: { "cli-live-session-wait": budgetMs } }),
    };
    return turn;
  }

  const full = new FailoverError("Too many CLI live sessions are active.", {
    reason: "overloaded",
    code: "cli_live_session_limit",
    provider: "claude-cli",
  });
  const hostLimit = "This host is already running as many sessions as it allows";

  it.each([undefined, false])("fails immediately when wait is %s", async (wait) => {
    const { params, failMock } = userTurn(wait);
    state.runWithModelFallbackMock.mockRejectedValue(full);
    const execute = await getExecuteAgentTurnForTest();
    const result = await runWithTimers(execute(params));
    expect(failMock).toHaveBeenCalledWith("run_failed", full);
    expect(state.runWithModelFallbackMock).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      kind: "final",
      payload: { isError: true, text: expect.stringContaining(hostLimit) },
    });
  });

  it.each([undefined, 1_000])(
    "answers once after a slot opens with budget %s",
    async (budgetMs) => {
      const { params, failMock } = userTurn(true, budgetMs);
      const busy = createCliLiveSessionCapability({
        context: buildPreparedCliRunContext({ sessionId: "busy" }),
        argv: [],
        env: {},
        beginCapture: () => {},
        abortSignal: new AbortController().signal,
      });
      const handle = {
        generation: "busy",
        fingerprint: busy.fingerprint,
        isIdle: () => false,
        close: () => busy.remove(handle),
        waitForExit: async () => {},
      };
      busy.register(handle);
      onTestFinished(handle.close);
      const waiting = buildPreparedCliRunContext({
        sessionId: "waiting",
        backend: { liveSession: "claude-stdio" },
      });
      waiting.params.config = {
        agents: {
          defaults: { cliLiveSessionMax: 1, cliLiveSessionWait: true, cliLiveSessionMinFreeMiB: 0 },
        },
      };
      waiting.params.trigger = "user";
      waiting.executionTarget = {
        kind: "plugin",
        async *execute() {
          yield { type: "result" };
        },
      };
      const calls: number[] = [];
      state.runWithModelFallbackMock.mockImplementation(async (candidate: FallbackRunnerParams) => {
        calls.push(Date.now());
        await assertCliLiveSessionCapacity(waiting);
        return await runFallbackCandidate(candidate, "anthropic", "claude");
      });
      state.runEmbeddedAgentMock.mockResolvedValue({ payloads: [{ text: "answer" }], meta: {} });
      const execute = await getExecuteAgentTurnForTest();
      const pending = execute(params);
      await vi.waitUntil(() => calls.length > 0);
      await vi.advanceTimersByTimeAsync(100);
      handle.close();
      const result = await runWithTimers(pending);
      expect(result).toMatchObject({
        kind: "success",
        runResult: { payloads: [{ text: "answer" }] },
      });
      expect(calls).toHaveLength(2);
      expect(calls[1]! - calls[0]!).toBeGreaterThanOrEqual(100);
      expect(calls[1]! - calls[0]!).toBeLessThan(budgetMs ?? 120_000);
      expect(state.runEmbeddedAgentMock).toHaveBeenCalledOnce();
      expect(failMock).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, 3500, 135_000])(
    "uses one total slot wait budget (%s ms)",
    async (budgetMs) => {
      const { params, failMock } = userTurn(true, budgetMs);
      let started: number | undefined;
      let ended = 0;
      state.runWithModelFallbackMock.mockImplementation(async () => {
        started ??= Date.now();
        throw full;
      });
      failMock.mockImplementation(() => {
        ended = Date.now();
      });
      const execute = await getExecuteAgentTurnForTest();
      const result = await runWithTimers(execute(params));
      expect(ended - started!).toBe(budgetMs ?? 120_000);
      expect(result).toMatchObject({
        kind: "final",
        payload: { isError: true, text: expect.stringContaining(hostLimit) },
      });
    },
  );

  it("stops during the slot wait without starting another attempt", async () => {
    const stop = new AbortController();
    const { params, failMock } = userTurn(true, undefined, stop.signal);
    state.runWithModelFallbackMock.mockRejectedValue(full);
    const execute = await getRawExecuteAgentTurnForTest();
    const pending = execute(params);
    await vi.waitUntil(() => state.runWithModelFallbackMock.mock.calls.length > 0);
    await vi.advanceTimersByTimeAsync(100);
    stop.abort(createAgentRunDirectAbortError("rpc"));
    expect((await runWithTimers(pending)).outcome).toMatchObject({
      kind: "aborted",
      reason: "user",
    });
    expect(state.runWithModelFallbackMock).toHaveBeenCalledOnce();
    expect(failMock).not.toHaveBeenCalled();
  });

  it("does not wait for memory or retry internal messages", async () => {
    const execute = await getExecuteAgentTurnForTest();
    const memory = new FailoverError("Host memory is too low for another CLI live session.", {
      reason: "overloaded",
      code: "cli_live_session_host_memory",
    });
    const user = userTurn(true);
    state.runWithModelFallbackMock.mockRejectedValue(memory);
    await runWithTimers(execute(user.params));
    expect(user.failMock).toHaveBeenCalledWith("run_failed", memory);
    expect(state.runWithModelFallbackMock).toHaveBeenCalledOnce();
    const internal = userTurn(true);
    internal.params.followupRun.run.inputProvenance = { kind: "internal_system" };
    state.runWithModelFallbackMock.mockRejectedValue(full);
    await runWithTimers(execute(internal.params));
    expect(internal.failMock).toHaveBeenCalledWith("run_failed", full);
    expect(state.runWithModelFallbackMock).toHaveBeenCalledTimes(2);
  });

  it("does not replay a slot refusal after native work started", async () => {
    const { params } = userTurn(true);
    state.runEmbeddedAgentMock.mockImplementation(async (run: EmbeddedAgentParams) => {
      run.onExecutionPhase?.({ phase: "process_spawned" });
      throw full;
    });
    const execute = await getExecuteAgentTurnForTest();
    await runWithTimers(execute(params));
    expect(state.runEmbeddedAgentMock).toHaveBeenCalledOnce();
  });
});

describe("waiting for a Claude slot with a skipped fallback", () => {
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

  it("keeps the session active when the user turn can retry", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    using suspend = vi.spyOn(sessionSuspension, "suspendSession").mockResolvedValue(undefined);
    const { params } = createTurn();
    params.followupRun.run.config = { agents: { defaults: { cliLiveSessionWait: true } } };
    state.runWithModelFallbackMock.mockImplementationOnce(
      async (candidate: FallbackRunnerParams) => {
        expect(candidate.onCliSlotSuspension).toBeDefined();
        refuseForSlot(candidate);
      },
    );
    state.runEmbeddedAgentMock.mockResolvedValue({ payloads: [{ text: "answer" }], meta: {} });
    const execute = await getExecuteAgentTurnForTest();
    expect((await runWithTimers(execute(params))).kind).toBe("success");
    expect(suspend).not.toHaveBeenCalled();
  });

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
