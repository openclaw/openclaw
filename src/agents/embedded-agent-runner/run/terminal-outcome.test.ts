import type { AssistantMessage } from "openclaw/plugin-sdk/llm";
import { afterEach, describe, expect, it } from "vitest";
import { PROVIDER_REFUSAL_NOTICE } from "../../../shared/provider-refusal-notice.test-support.js";
import { addSession, type ProcessSession } from "../../bash-process-registry.js";
import { createProcessSessionFixture } from "../../bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "../../bash-process-registry.test-support.js";
import {
  createMediaGenerationOperation,
  supersedeMediaGenerationOperation,
  updateMediaGenerationOperation,
} from "../../media-generation-activity.js";
import { resetGeneratedMediaTaskActivityForTests } from "../../media-generation-activity.test-support.js";
import {
  createAgentRunRestartAbortError,
  createAgentRunSupersededAbortError,
} from "../../run-termination.js";
import { makeEmbeddedRunnerAttempt } from "../../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { createZeroUsageFixture } from "../../test-helpers/usage-fixtures.js";
import {
  isEmbeddedRunTerminalAbort,
  isEmbeddedRunTerminalInterrupted,
  isEmbeddedRunTerminalTimeout,
  resolveEmbeddedRunAttemptTerminalOutcome,
  resolveEmbeddedRunAttemptTerminalState,
  yieldSilentTurnToOwedResult,
} from "./terminal-outcome.js";

type EmbeddedRunAttemptTerminalInput = Parameters<
  typeof resolveEmbeddedRunAttemptTerminalOutcome
>[0]["attempt"];

function makeAttempt(
  overrides: Partial<EmbeddedRunAttemptTerminalInput> = {},
): EmbeddedRunAttemptTerminalInput {
  return {
    promptTimeoutOutcome: undefined,
    terminal: { kind: "ok" },
    ...overrides,
  };
}

function makeAssistant(stopReason: AssistantMessage["stopReason"]): AssistantMessage {
  return {
    api: "responses",
    provider: "openai",
    model: "gpt-5.4",
    usage: createZeroUsageFixture(),
    role: "assistant",
    content: [],
    timestamp: 0,
    stopReason,
  };
}

describe("embedded run attempt terminal outcome", () => {
  it.each([
    { name: "ordinary error", refusal: false, category: undefined, expected: "Provider detail." },
    {
      name: "bounded refusal category",
      refusal: true,
      category: "cyber",
      expected: PROVIDER_REFUSAL_NOTICE,
    },
    {
      name: "untrusted refusal category",
      refusal: true,
      category: "cyber\nProvider detail.",
      expected: PROVIDER_REFUSAL_NOTICE,
    },
    {
      name: "missing refusal category",
      refusal: true,
      category: undefined,
      expected: PROVIDER_REFUSAL_NOTICE,
    },
  ])("projects $name without exposing refusal explanations", ({ refusal, category, expected }) => {
    const assistant: AssistantMessage = {
      ...makeAssistant("error"),
      errorMessage: "Provider detail.",
      diagnostics: refusal
        ? [
            {
              type: "provider_refusal",
              timestamp: 0,
              details: { category, explanation: "Provider detail." },
            },
          ]
        : undefined,
    };
    const original = structuredClone(assistant);

    expect(
      resolveEmbeddedRunAttemptTerminalOutcome({ attempt: makeAttempt(), assistant }),
    ).toMatchObject({ reason: "failed", status: "error", error: expected });
    expect(assistant).toEqual(original);
  });

  it("keeps a refusal terminal when its explanation resembles a retryable error", () => {
    const explanation = "Service unavailable. Try again.";
    const category = "reasoning_extraction";
    const assistant: AssistantMessage = {
      ...makeAssistant("error"),
      errorMessage: `Anthropic refusal (category: ${category}): ${explanation}`,
      diagnostics: [{ type: "provider_refusal", timestamp: 0, details: { category, explanation } }],
    };
    expect(
      resolveEmbeddedRunAttemptTerminalOutcome({ attempt: makeAttempt(), assistant }),
    ).toMatchObject({
      reason: "failed",
      status: "error",
      error: PROVIDER_REFUSAL_NOTICE,
    });
  });

  it.each([
    {
      name: "run-budget prompt timeout",
      terminal: { kind: "timeout", phase: "prompt", source: "run_budget" },
      reason: "hard_timeout",
      aborted: false,
      timedOut: true,
    },
    {
      name: "idle prompt timeout",
      terminal: { kind: "timeout", phase: "prompt", source: "idle" },
      reason: "hard_timeout",
      aborted: false,
      timedOut: true,
    },
    {
      name: "yield-only cleanup",
      terminal: { kind: "aborted", source: "yield_cleanup" },
      reason: "completed",
      aborted: false,
      timedOut: false,
    },
    {
      name: "external attempt cancellation",
      terminal: { kind: "aborted", source: "external" },
      reason: "aborted",
      aborted: true,
      timedOut: false,
    },
  ] as const)("carries $name through canonical interruption predicates", (testCase) => {
    const outcome = resolveEmbeddedRunAttemptTerminalOutcome({
      attempt: makeAttempt({ terminal: testCase.terminal }),
      assistant: makeAssistant("stop"),
    });

    expect(outcome.reason).toBe(testCase.reason);
    expect(isEmbeddedRunTerminalAbort(outcome)).toBe(testCase.aborted);
    expect(isEmbeddedRunTerminalTimeout(outcome)).toBe(testCase.timedOut);
    expect(isEmbeddedRunTerminalInterrupted(outcome)).toBe(testCase.aborted || testCase.timedOut);
  });

  it("keeps user-signal cancellation authoritative before assistant completion", () => {
    const controller = new AbortController();
    controller.abort();

    const outcome = resolveEmbeddedRunAttemptTerminalOutcome({
      attempt: makeAttempt(),
      assistant: undefined,
      abortSignal: controller.signal,
    });

    expect(outcome).toMatchObject({
      reason: "aborted",
      status: "error",
      stopReason: "aborted",
    });
    expect(isEmbeddedRunTerminalAbort(outcome)).toBe(true);
    expect(isEmbeddedRunTerminalTimeout(outcome)).toBe(false);
    expect(isEmbeddedRunTerminalInterrupted(outcome)).toBe(true);
  });

  it("projects the typed writer takeover abort as superseded", () => {
    const error = createAgentRunSupersededAbortError();
    const controller = new AbortController();
    controller.abort(error);

    const outcome = resolveEmbeddedRunAttemptTerminalOutcome({
      attempt: makeAttempt({
        terminal: {
          kind: "aborted",
          source: "external",
          failure: { source: "prompt", error },
        },
      }),
      assistant: undefined,
      abortSignal: controller.signal,
    });

    expect(outcome).toMatchObject({
      reason: "superseded",
      status: "error",
      stopReason: "superseded",
    });
    expect(isEmbeddedRunTerminalAbort(outcome)).toBe(true);
  });

  it("captures signal ownership before a later cancellation can reclassify completion", () => {
    const controller = new AbortController();
    const terminal = resolveEmbeddedRunAttemptTerminalState({
      attempt: makeAttempt(),
      assistant: makeAssistant("stop"),
      abortSignal: controller.signal,
    });

    controller.abort();

    expect(terminal).toEqual({
      outcome: { reason: "completed", status: "ok", stopReason: "stop" },
      signalOwnedInterruption: false,
    });
  });

  it("captures user cancellation with the same terminal that owns the interruption", () => {
    const controller = new AbortController();
    controller.abort();

    expect(
      resolveEmbeddedRunAttemptTerminalState({
        attempt: makeAttempt(),
        assistant: undefined,
        abortSignal: controller.signal,
      }),
    ).toMatchObject({
      outcome: { reason: "aborted", status: "error", stopReason: "aborted" },
      signalOwnedInterruption: true,
    });
  });

  it("starts successful settled finalization without inheriting the original abort signal", () => {
    const controller = new AbortController();
    controller.abort();
    const originalTerminal = resolveEmbeddedRunAttemptTerminalState({
      attempt: makeAttempt(),
      assistant: undefined,
      abortSignal: controller.signal,
    });

    expect(originalTerminal.signalOwnedInterruption).toBe(true);
    expect(
      resolveEmbeddedRunAttemptTerminalState({
        attempt: makeAttempt(),
        assistant: makeAssistant("stop"),
      }),
    ).toEqual({
      outcome: { reason: "completed", status: "ok", stopReason: "stop" },
      signalOwnedInterruption: false,
    });
  });

  it("keeps prompt timeout ownership ahead of generic abort metadata", () => {
    const outcome = resolveEmbeddedRunAttemptTerminalOutcome({
      attempt: makeAttempt({
        terminal: { kind: "timeout", phase: "prompt", source: "runtime" },
      }),
      assistant: makeAssistant("aborted"),
    });

    expect(outcome).toMatchObject({
      reason: "hard_timeout",
      status: "timeout",
      timeoutPhase: "provider",
      providerStarted: true,
    });
    expect(outcome).not.toHaveProperty("stopReason");
  });

  it("keeps restart cancellation ahead of generic abort metadata", () => {
    const restartError = createAgentRunRestartAbortError();
    const wrappedRestartError = new Error(restartError.message, { cause: restartError });
    wrappedRestartError.name = "AbortError";

    expect(
      resolveEmbeddedRunAttemptTerminalOutcome({
        attempt: makeAttempt({
          terminal: {
            kind: "aborted",
            source: "runtime",
            failure: { error: wrappedRestartError, source: "prompt" },
          },
        }),
        assistant: makeAssistant("aborted"),
      }),
    ).toMatchObject({
      reason: "cancelled",
      status: "error",
      stopReason: "restart",
    });
  });

  it("keeps generic abort metadata ahead of a non-abort assistant stop reason", () => {
    expect(
      resolveEmbeddedRunAttemptTerminalOutcome({
        attempt: makeAttempt({
          terminal: { kind: "aborted", source: "runtime" },
        }),
        assistant: makeAssistant("stop"),
      }),
    ).toMatchObject({
      reason: "aborted",
      status: "error",
      stopReason: "aborted",
    });
  });

  it("keeps an attributed prompt timeout ahead of restart cancellation", () => {
    const controller = new AbortController();
    controller.abort(createAgentRunRestartAbortError());

    expect(
      resolveEmbeddedRunAttemptTerminalOutcome({
        attempt: makeAttempt({
          terminal: { kind: "timeout", phase: "prompt", source: "runtime" },
        }),
        assistant: undefined,
        abortSignal: controller.signal,
      }),
    ).toMatchObject({
      reason: "hard_timeout",
      status: "timeout",
      stopReason: "restart",
      timeoutPhase: "provider",
    });
  });

  it("classifies caller timeout aborts before attempt timeout flags settle", () => {
    const controller = new AbortController();
    const timeoutError = new Error("request timed out");
    timeoutError.name = "TimeoutError";
    controller.abort(timeoutError);

    const outcome = resolveEmbeddedRunAttemptTerminalOutcome({
      attempt: makeAttempt(),
      assistant: undefined,
      abortSignal: controller.signal,
    });

    expect(outcome).toMatchObject({
      reason: "timed_out",
      status: "timeout",
      stopReason: "timeout",
    });
    expect(outcome).not.toHaveProperty("timeoutPhase");
    expect(outcome).not.toHaveProperty("providerStarted");
  });

  it("ignores stale successful stop metadata when the current prompt failed", () => {
    expect(
      resolveEmbeddedRunAttemptTerminalOutcome({
        attempt: makeAttempt({
          terminal: { kind: "failed", source: "prompt", error: new Error("database is locked") },
        }),
        assistant: makeAssistant("stop"),
      }),
    ).toMatchObject({
      reason: "failed",
      status: "error",
      error: "database is locked",
    });
    const nullFailure = resolveEmbeddedRunAttemptTerminalOutcome({
      attempt: makeAttempt({
        terminal: { kind: "failed", source: "prompt", error: null },
      }),
      assistant: {
        ...makeAssistant("error"),
        errorMessage: "stale assistant error",
        diagnostics: [{ type: "provider_refusal", timestamp: 0, details: { category: "cyber" } }],
      },
    });
    expect(nullFailure).toMatchObject({ reason: "failed", status: "error" });
    expect(nullFailure).not.toHaveProperty("error");
  });

  it.each(["compaction", "tool_execution"] as const)(
    "keeps %s timeouts ahead of their mechanical abort flag",
    (phase) => {
      expect(
        resolveEmbeddedRunAttemptTerminalOutcome({
          attempt: makeAttempt({
            terminal: { kind: "timeout", phase, source: "runtime" },
          }),
          assistant: undefined,
        }),
      ).toMatchObject({
        reason: phase === "tool_execution" ? "hard_timeout" : "timed_out",
        status: "timeout",
        ...(phase === "tool_execution" && { timeoutPhase: "tool_execution" }),
      });
    },
  );

  it("keeps a recovered compaction timeout observation non-terminal", () => {
    expect(
      resolveEmbeddedRunAttemptTerminalOutcome({
        attempt: makeAttempt({
          terminal: { kind: "timeout", phase: "compaction", source: "observation" },
        }),
        assistant: makeAssistant("stop"),
      }),
    ).toEqual({ reason: "completed", status: "ok", stopReason: "stop" });
  });

  it("keeps failure detail terminal on a non-terminal timeout observation", () => {
    expect(
      resolveEmbeddedRunAttemptTerminalOutcome({
        attempt: makeAttempt({
          terminal: {
            kind: "timeout",
            phase: "compaction",
            source: "observation",
            failure: { source: "compaction", error: new Error("settlement failed") },
          },
        }),
        assistant: makeAssistant("stop"),
      }),
    ).toMatchObject({ reason: "failed", status: "error", error: "settlement failed" });
  });

  it("preserves nested failure details without exposing credentials", () => {
    const credential = "sk-test-" + "x".repeat(32);
    const outcome = resolveEmbeddedRunAttemptTerminalOutcome({
      attempt: makeAttempt({
        terminal: {
          kind: "failed",
          source: "prompt",
          error: new Error("request failed", {
            cause: new Error(`database is locked; api_key=${credential}`),
          }),
        },
      }),
      assistant: undefined,
    });

    expect(outcome.error).toContain("request failed");
    expect(outcome.error).toContain("database is locked");
    expect(outcome.error).not.toContain(credential);
  });
});

describe("silent model with background work", () => {
  afterEach(() => {
    resetGeneratedMediaTaskActivityForTests();
    resetProcessRegistryForTests();
  });

  const startPicture = (requesterRunId: string) =>
    createMediaGenerationOperation({
      taskId: "picture",
      runId: "picture",
      taskKind: "image_generation",
      requesterSessionKey: "agent:main:main",
      requesterRunId,
      status: "running",
    });
  const startCommand = (facts: Partial<ProcessSession>) =>
    addSession(
      Object.assign(createProcessSessionFixture({ id: "command", backgrounded: true }), {
        sessionKey: "agent:main:main",
        startedByRunId: "run-1",
        notifyOnExit: true,
        ...facts,
      }),
    );
  const child = {
    runId: "child",
    childSessionKey: "agent:main:subagent:child",
    expectsCompletionMessage: true,
  };
  const idle = { kind: "timeout", phase: "prompt", source: "idle" } as const;

  it.each([
    { name: "a picture", start: () => startPicture("run-1"), yields: true },
    { name: "a command", start: () => startCommand({ replyOnExit: true }), yields: true },
    {
      name: "a service the user is waiting for",
      start: () => startCommand({ replyOnExit: true, independentService: true }),
      yields: true,
    },
    { name: "a sub-agent", spawns: [child], yields: true },
    { name: "nothing", yields: false },
    { name: "another run's picture", start: () => startPicture("run-0"), yields: false },
    {
      name: "a settled picture",
      start: () => {
        startPicture("run-1");
        updateMediaGenerationOperation("picture", { status: "succeeded", endedAt: 1 });
      },
      yields: false,
    },
    {
      name: "a superseded picture",
      start: () => {
        startPicture("run-1");
        supersedeMediaGenerationOperation("picture");
      },
      yields: false,
    },
    {
      name: "a command whose silent success is not reported",
      start: () => startCommand({ replyOnExit: true, notifyOnExitEmptySuccess: false }),
      yields: false,
    },
    {
      name: "a command that only wakes a yielded run",
      start: () =>
        startCommand({
          replyOnExit: true,
          exitWakeAfterYield: true,
          requiredSubagentHandoff: true,
        }),
      yields: false,
    },
    {
      name: "a sub-agent's own child",
      spawns: [child],
      run: { sessionKey: "agent:main:subagent:worker" },
      yields: false,
    },
    { name: "a command nobody is waiting for", start: () => startCommand({}), yields: false },
    { name: "a one-shot CLI run", spawns: [child], run: { oneShotCliRun: true }, yields: false },
    {
      name: "an automation's command",
      start: () => startCommand({ replyOnExit: true }),
      run: { jobId: "job-1" },
      yields: false,
    },
    {
      name: "a run-budget timeout",
      spawns: [child],
      terminal: { ...idle, source: "run_budget" } as const,
      yields: false,
    },
  ])("with $name: waits for the result=$yields", (row) => {
    row.start?.();
    const attempt = makeEmbeddedRunnerAttempt({
      terminal: row.terminal ?? idle,
      promptTimeoutOutcome: { message: "silent", timeoutPhase: "provider" },
      acceptedSessionSpawns: row.spawns ?? [],
    });
    const terminalState = resolveEmbeddedRunAttemptTerminalState({
      attempt,
      assistant: undefined,
    });
    const resolved = yieldSilentTurnToOwedResult(attempt, terminalState, {
      runId: "run-1",
      ...row.run,
    });

    expect(resolved.attempt.yieldDetected === true).toBe(row.yields);
    expect(resolved.terminalState.outcome.status).toBe(row.yields ? "ok" : "timeout");
  });
});
