/** Controller-to-cron regression: watchdog stop facts reach persisted run history. */
import { describe, expect, it, vi } from "vitest";
import { CommandLaneTaskTimeoutError } from "../../process/command-queue.js";
import { CommandLane } from "../../process/lanes.js";
import { getCurrentSessionControllerOwner } from "../../sessions/session-controller.context.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
import { CronSessionLifecycleClaimError } from "../run-authority.js";
import { resolveTransientCronRetryDecision } from "../service/timer-trigger.js";
import { makeIsolatedAgentParamsFixture } from "./job-fixtures.js";
import * as sessionState from "./run-session-state.js";
import { setupRunCronIsolatedAgentTurnSuite } from "./run.suite-helpers.js";
import * as harness from "./run.test-harness.js";

const runCron = await harness.loadRunCronIsolatedAgentTurn();

/** Fail the mocked model call after recording facts on the live controller operation. */
function stopOwnOperation(
  record: (operation: ReplyOperation) => void,
  error: Error = new Error("Reply operation stalled"),
): void {
  harness.runWithModelFallbackMock.mockImplementationOnce(async () => {
    const operation = getCurrentSessionControllerOwner();
    expect(operation).toBeDefined();
    record(operation!);
    throw error;
  });
}

describe("runCronIsolatedAgentTurn watchdog cause", () => {
  setupRunCronIsolatedAgentTurnSuite();

  it.each([
    "Synthetic failure HTTP 503",
    'Session "agent:main:cron:job-1" changed while starting work. Retry.',
  ])(
    "keeps unknown execution failures non-retryable without invalidating the source: %s",
    async (message) => {
      harness.runWithModelFallbackMock.mockRejectedValueOnce(new Error(message));
      const result = await runCron(makeIsolatedAgentParamsFixture());
      expect(result).toMatchObject({
        status: "error",
        errorClassification: { kind: "reason", reason: "unknown" },
      });
      expect(
        resolveTransientCronRetryDecision({ ...result, error: result.error, consecutiveErrors: 1 })
          .retryable,
      ).toBe(false);
    },
  );

  it.each([false, true])(
    "preserves a nested-lane timeout without caller abort (user stop=%s)",
    async (userStop) => {
      harness.mockRunCronFallbackPassthrough();
      harness.runEmbeddedAgentMock.mockImplementationOnce(async () => {
        if (userStop) {
          getCurrentSessionControllerOwner()!.abortByUser();
        }
        throw new CommandLaneTaskTimeoutError(CommandLane.CronNested, {
          cause: "owner-deadline",
          elapsedMs: 1000,
          taskBudgetMs: 1000,
        });
      });
      const signal = new AbortController().signal;
      const result = await runCron({ ...makeIsolatedAgentParamsFixture(), abortSignal: signal });
      const expectedDiagnostic =
        'Command lane "cron-nested" task timed out: owner deadline reached after 1000ms';
      expect(signal.aborted).toBe(false);
      expect(result).toMatchObject({
        status: "error",
        error: "cron: job execution timed out",
        errorClassification: userStop ? { kind: "aborted" } : { kind: "reason", reason: "timeout" },
        diagnostics: {
          summary: expectedDiagnostic,
          entries: [
            expect.objectContaining({
              source: "cron-setup",
              severity: "error",
              message: expectedDiagnostic,
            }),
          ],
        },
      });
      expect(
        resolveTransientCronRetryDecision({ ...result, error: result.error, consecutiveErrors: 1 })
          .retryable,
      ).toBe(!userStop);
    },
  );

  it("preserves abort-grace nested-lane timeout diagnostics when caller abort also fired", async () => {
    const abortGraceController = new AbortController();
    harness.runWithModelFallbackMock.mockImplementationOnce(async () => {
      abortGraceController.abort("cron: job execution timed out");
      throw new CommandLaneTaskTimeoutError(CommandLane.CronNested, {
        cause: "abort-grace",
        elapsedMs: 31_000,
        graceMs: 30_000,
        taskBudgetMs: 31_000,
      });
    });
    const abortGraceResult = await runCron({
      ...makeIsolatedAgentParamsFixture(),
      abortSignal: abortGraceController.signal,
    });
    const expectedAbortGrace =
      'Command lane "cron-nested" task timed out: abort grace 30000ms elapsed (task budget 31000ms, elapsed 31000ms)';
    expect(abortGraceResult).toMatchObject({
      status: "error",
      error: "cron: job execution timed out",
      diagnostics: {
        summary: expectedAbortGrace,
        entries: [
          expect.objectContaining({
            source: "cron-setup",
            severity: "error",
            message: expectedAbortGrace,
          }),
        ],
      },
    });
  });

  it("redacts sensitive detail in nested-lane timeout diagnostics", async () => {
    harness.runWithModelFallbackMock.mockRejectedValueOnce(
      Object.assign(
        new Error('Command lane "cron-nested" task timed out: token sk-1234567890abcdef'),
        { name: "CommandLaneTaskTimeoutError" },
      ),
    );
    const redactedResult = await runCron(makeIsolatedAgentParamsFixture());
    expect(redactedResult).toMatchObject({
      status: "error",
      error: "cron: job execution timed out",
      diagnostics: {
        summary: expect.stringContaining('Command lane "cron-nested" task timed out:'),
        entries: [
          expect.objectContaining({
            source: "cron-setup",
            severity: "error",
          }),
        ],
      },
    });
    expect(redactedResult.diagnostics?.summary).not.toContain("sk-1234567890abcdef");
  });

  it("keeps canonical abortReason in diagnostics for plain caller aborts without a lane timeout", async () => {
    const plainAbortController = new AbortController();
    harness.runWithModelFallbackMock.mockImplementationOnce(async () => {
      plainAbortController.abort("cron: job execution timed out");
      throw new Error("raw internal abort");
    });
    const plainAbortResult = await runCron({
      ...makeIsolatedAgentParamsFixture(),
      abortSignal: plainAbortController.signal,
    });
    expect(plainAbortResult).toMatchObject({
      status: "error",
      error: "cron: job execution timed out",
      diagnostics: {
        summary: "cron: job execution timed out",
        entries: [
          expect.objectContaining({
            source: "cron-setup",
            severity: "error",
            message: "cron: job execution timed out",
          }),
        ],
      },
    });
  });

  it.each(["initialize", "recordScheduledMemoryParent"] as const)(
    "retries a continuation claim conflict during %s before model execution",
    async (phase) => {
      const create = sessionState.createCronRunContinuationSession;
      const claim = vi
        .spyOn(sessionState, "createCronRunContinuationSession")
        .mockImplementation((params) => ({
          ...create(params),
          [phase]: async () => {
            throw new CronSessionLifecycleClaimError(
              params.runSessionKey,
              "Synthetic admission conflict",
            );
          },
        }));
      try {
        const result = await runCron(makeIsolatedAgentParamsFixture());
        expect(result).toMatchObject({
          status: "error",
          executionStarted: false,
          errorClassification: { kind: "session-conflict" },
          admissionDisposition: "session-conflict",
        });
        expect(
          resolveTransientCronRetryDecision({
            ...result,
            error: result.error,
            consecutiveErrors: 1,
          }),
        ).toMatchObject({
          retryable: true,
          backoffMs: 30_000,
        });
        expect(harness.runEmbeddedAgentMock).not.toHaveBeenCalled();
      } finally {
        claim.mockRestore();
      }
    },
  );

  it.each(["user", "watchdog"] as const)(
    "classifies returned aborted metadata after %s",
    async (stop) => {
      harness.runWithModelFallbackMock.mockImplementationOnce(async () => {
        const operation = getCurrentSessionControllerOwner();
        expect(operation).toBeDefined();
        if (stop === "user") {
          operation!.abortByUser();
        } else {
          operation!.abortForStall();
        }
        return {
          result: {
            result: {
              payloads: [],
              meta: {
                aborted: true,
                stopReason: "aborted",
                ...(stop === "watchdog" ? { livenessState: "blocked" } : {}),
              },
            },
          },
          provider: "openai",
          model: "test-model",
          attempts: [],
        };
      });
      const result = await runCron(makeIsolatedAgentParamsFixture());
      expect(result).toMatchObject({
        status: "error",
        errorClassification:
          stop === "user" ? { kind: "aborted" } : { kind: "reason", reason: "timeout" },
      });
    },
  );

  it("persists the controller's recovery classification instead of the generic stall text", async () => {
    stopOwnOperation((operation) => {
      operation.recoveryClassification = "blocked_tool_call";
      operation.watchdog.attachAttempt({ assertCurrent() {} }).beginTool({
        toolName: "hang_forever",
        toolCallId: "host-call-1",
      });
      operation.abortForStall();
    });

    const result = await runCron(makeIsolatedAgentParamsFixture());

    expect(result).toMatchObject({
      status: "error",
      error: expect.stringMatching(
        /^blocked_tool_call staleReason=no_activity pendingTools=\[\{"toolName":"hang_forever","toolCallId":"host-call-1","elapsedMs":\d+,"explicitDeadline":false\}\]$/,
      ),
      errorClassification: { kind: "reason", reason: "timeout" },
      failureNotificationDetail: { kind: "agent-stall", classification: "blocked_tool_call" },
    });
  });

  it("ignores the classification when the operation recorded a rate-limited stop", async () => {
    stopOwnOperation((operation) => {
      operation.recoveryClassification = "semantic_stall";
      // abortForStall records the stop fact; mirror it on the live operation.
      Object.defineProperty(operation, "staleExpiryReason", { value: "rate_limited" });
    }, new Error("Rate limited by anthropic; retrying in 30s."));

    const result = await runCron(makeIsolatedAgentParamsFixture());

    expect(result).toMatchObject({
      status: "error",
      error: "Rate limited by anthropic; retrying in 30s.",
    });
    expect(result.failureNotificationDetail).toBeUndefined();
  });
});
