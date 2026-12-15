import { afterEach, describe, expect, it, vi } from "vitest";
import { buildPreparedCliRunContext } from "../cli-runner.test-helpers.js";
import { FailoverError } from "../failover-error.js";
import { SessionManager } from "../sessions/session-manager.js";
import { runCliRecovery } from "./cli-run-recovery.js";
import { markCliReusedProcessAuthFailure } from "./exit-error.js";
import { cliBackendLog } from "./log.js";

afterEach(() => vi.restoreAllMocks());

function recovery(timeoutMs = 60_000) {
  const context = buildPreparedCliRunContext({ sessionKey: "agent:main:main", timeoutMs });
  context.openClawHistoryPrompt = "…earlier history…";
  context.reusableCliSession = { mode: "reuse", sessionId: "s1" };
  const error = new FailoverError("selected session expired", {
    reason: "session_expired",
    provider: "claude-cli",
  });
  const executeAttempt = vi
    .fn<Parameters<typeof runCliRecovery<{ done: true }>>[0]["executeAttempt"]>()
    .mockRejectedValueOnce(error)
    .mockResolvedValue({ done: true });
  return {
    context,
    error,
    executeAttempt,
    run: () =>
      runCliRecovery({
        context,
        executeAttempt,
        finishAttempt: async (attempt) => ({ ...attempt, meta: { durationMs: 1 } }),
        finishDeliveredFailure: async () => undefined,
        onTerminalFailure: async () => {},
      }),
  };
}

describe("cli-run-recovery delivered failure", () => {
  it("logs the cause once when a failure after a message-tool send ends the run", async () => {
    const warn = vi.spyOn(cliBackendLog, "warn").mockImplementation(() => {});
    const context = buildPreparedCliRunContext({ runId: "run-delivered" });
    const delivered = { meta: { durationMs: 1 } };
    const result = await runCliRecovery({
      context,
      executeAttempt: async () => {
        throw new Error("CLI stream budget exceeded");
      },
      finishAttempt: async () => ({ meta: { durationMs: 0 } }),
      finishDeliveredFailure: async () => delivered,
      onTerminalFailure: async () => {},
    });

    expect(result).toBe(delivered);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]?.[0]).toMatch(
      /^cli delivered failure: provider=claude-cli model=\S+ durationMs=\d+ runId=run-delivered error=CLI stream budget exceeded$/,
    );
  });
});

describe("cli-run-recovery retry budget", () => {
  it("keeps an integer monotonic retry budget after a wall-clock step", async () => {
    const { context, executeAttempt, run } = recovery();
    vi.spyOn(Date, "now").mockReturnValue(context.started + 120_000);
    vi.spyOn(performance, "now").mockReturnValue(12_345.4);
    context.startedMonotonicMs = 0;

    expect(await run()).toEqual({ done: true, meta: { durationMs: 1 } });
    expect(executeAttempt).toHaveBeenCalledTimes(2);
    expect(executeAttempt).toHaveBeenNthCalledWith(2, undefined, {
      timeoutMs: 47_654,
      forkCliSessionOnResume: false,
    });
  });

  it("treats a consumed retry budget as expired instead of passing a non-positive timeout", async () => {
    const { context, error, executeAttempt, run } = recovery(1_000);
    vi.spyOn(performance, "now").mockReturnValue(2_000.9);
    context.startedMonotonicMs = 0;
    context.params.controlOperation = "fork";
    context.params.sessionManager = SessionManager.inMemory();
    const readHistory = vi.spyOn(context.params.sessionManager, "getBranch");

    await expect(run()).rejects.toBe(error);
    expect(executeAttempt).toHaveBeenCalledOnce();
    expect(readHistory).not.toHaveBeenCalled();
  });
});

describe("cli-run-recovery reused process auth failure", () => {
  function authRecovery(options: {
    reusedProcess: boolean;
    retryError?: Error;
    checkpoint?: boolean;
  }) {
    const context = buildPreparedCliRunContext({
      sessionKey: "agent:main:main",
      timeoutMs: 60_000,
    });
    context.reusableCliSession = { mode: "reuse", sessionId: "s1" };
    Object.assign(context.preparedBackend.backend, {
      forkArg: "--fork-session",
      resumeAtArg: "--resume-session-at",
    });
    const prepareFork = vi.fn(async () => true);
    context.params.onBeforeForkedCliSessionRetry = prepareFork;
    context.params.cliSessionBinding = {
      sessionId: "s1",
      ...(options.checkpoint === false ? {} : { resumeCheckpointId: "answer-1" }),
    };
    const error = new FailoverError(
      "Failed to authenticate. API Error: 401 OAuth access token has expired.",
      { reason: "auth", provider: "claude-cli", status: 401 },
    );
    if (options.reusedProcess) {
      markCliReusedProcessAuthFailure(error);
    }
    const executeAttempt = vi
      .fn<Parameters<typeof runCliRecovery<{ done: true }>>[0]["executeAttempt"]>()
      .mockRejectedValueOnce(error);
    if (options.retryError) {
      executeAttempt.mockRejectedValueOnce(options.retryError);
    } else {
      executeAttempt.mockResolvedValueOnce({ done: true });
    }
    const onTerminalFailure = vi.fn(async () => {});
    return {
      error,
      executeAttempt,
      onTerminalFailure,
      prepareFork,
      run: () =>
        runCliRecovery({
          context,
          executeAttempt,
          finishAttempt: async (attempt, fallbackCliSessionId) => ({
            ...attempt,
            ...(fallbackCliSessionId ? { fallbackCliSessionId } : {}),
            meta: { durationMs: 1 },
          }),
          finishDeliveredFailure: async () => undefined,
          onTerminalFailure,
        }),
    };
  }

  it("reruns the turn once from the last answer in a fresh process", async () => {
    const { executeAttempt, onTerminalFailure, prepareFork, run } = authRecovery({
      reusedProcess: true,
    });

    expect(await run()).toEqual({ done: true, meta: { durationMs: 1 } });
    expect(executeAttempt).toHaveBeenCalledTimes(2);
    expect(executeAttempt).toHaveBeenNthCalledWith(2, "s1", {
      timeoutMs: expect.any(Number),
      forkCliSessionOnResume: true,
      resumeAt: "answer-1",
      onForkSuccessorPersisted: expect.any(Function),
    });
    expect(prepareFork).toHaveBeenCalledExactlyOnceWith({
      provider: "claude-cli",
      reason: "auth",
      sessionId: "s1",
    });
    expect(onTerminalFailure).not.toHaveBeenCalled();
  });

  it("fails after one retry when the fresh process is refused too", async () => {
    const retryError = new FailoverError("Failed to authenticate: OAuth token revoked.", {
      reason: "auth",
      provider: "claude-cli",
      status: 401,
    });
    markCliReusedProcessAuthFailure(retryError);
    const { executeAttempt, onTerminalFailure, run } = authRecovery({
      reusedProcess: true,
      retryError,
    });

    await expect(run()).rejects.toBe(retryError);
    expect(executeAttempt).toHaveBeenCalledTimes(2);
    expect(onTerminalFailure).toHaveBeenCalledExactlyOnceWith(retryError);
  });

  it("resumes the same session once when no answer checkpoint allows a fork", async () => {
    const { executeAttempt, onTerminalFailure, prepareFork, run } = authRecovery({
      reusedProcess: true,
      checkpoint: false,
    });

    expect(await run()).toEqual({
      done: true,
      fallbackCliSessionId: "s1",
      meta: { durationMs: 1 },
    });
    expect(executeAttempt).toHaveBeenNthCalledWith(2, "s1", {
      timeoutMs: expect.any(Number),
      forkCliSessionOnResume: false,
    });
    expect(prepareFork).not.toHaveBeenCalled();
    expect(onTerminalFailure).not.toHaveBeenCalled();
  });

  it("keeps an auth failure terminal when the failed turn did not reuse a warm process", async () => {
    const { error, executeAttempt, onTerminalFailure, prepareFork, run } = authRecovery({
      reusedProcess: false,
    });

    await expect(run()).rejects.toBe(error);
    expect(executeAttempt).toHaveBeenCalledOnce();
    expect(prepareFork).not.toHaveBeenCalled();
    expect(onTerminalFailure).toHaveBeenCalledExactlyOnceWith(error);
  });
});
