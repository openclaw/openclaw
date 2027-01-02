import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { makeTextToolResult } from "../../../test/helpers/text-tool-result.js";
import { createAgentLifecycleTerminalBackstop } from "../../auto-reply/reply/agent-lifecycle-terminal.js";
import { reportAgentHarnessUnconsumedUserInput } from "../harness/user-input-continuation.js";
import { makeAssistantMessageFixture } from "../test-helpers/assistant-message-fixtures.js";
import { makeCompactionSuccess, makeOverflowError } from "./run.overflow-compaction.fixture.js";
import {
  mockedBuildEmbeddedRunPayloads,
  mockedClassifyAssistantFailoverReason,
  mockedClassifyFailoverReason,
  mockedCompactDirect,
  mockedGlobalHookRunner,
  mockedIsFailoverAssistantError,
  mockedIsRateLimitAssistantError,
  mockedRunEmbeddedAttempt,
  resetSharedRunIntegrationHarnessMocks,
  useOpenAIPlatformAuthFixture,
} from "./run.overflow-compaction.harness.js";
import {
  createSharedRunIntegrationSession,
  loadSharedRunIntegrationHarness,
} from "./run.shared-integration-harness.test-support.js";

function makeRetryAssistant(failed: boolean, errorMessage: string) {
  return makeAssistantMessageFixture({
    provider: "mock",
    model: "model",
    stopReason: failed ? "error" : "stop",
    content: failed ? [] : [{ type: "text", text: "Recovered reply" }],
    errorMessage: failed ? errorMessage : undefined,
  });
}

describe("direct embedded retry lifecycle", () => {
  let run: Awaited<ReturnType<typeof loadSharedRunIntegrationHarness>>;
  let session: Awaited<ReturnType<typeof createSharedRunIntegrationSession>>;
  beforeAll(async () => {
    run = await loadSharedRunIntegrationHarness();
  });
  beforeEach(async () => {
    resetSharedRunIntegrationHarnessMocks();
    mockedGlobalHookRunner.hasHooks.mockReturnValue(false);
    mockedClassifyAssistantFailoverReason.mockReturnValue(null);
    mockedClassifyFailoverReason.mockReturnValue(null);
    session = await createSharedRunIntegrationSession();
  });
  afterEach(async () => {
    await session?.cleanup();
  });

  it.each([false, true])(
    "continues accepted late user input unless stopped (%s)",
    async (stopped) => {
      const controller = new AbortController();
      const answer = makeRetryAssistant(false, "");
      const input = JSON.stringify({ status: "answered", answers: { color: ["Blue"] } });
      const mediaUrl = "https://example.test/generated.png";
      mockedBuildEmbeddedRunPayloads.mockImplementation(({ assistantTexts }) =>
        assistantTexts.map((text) => ({ text })),
      );
      mockedRunEmbeddedAttempt.mockImplementationOnce(async () => {
        reportAgentHarnessUnconsumedUserInput([input]);
        if (stopped) {
          controller.abort();
        }
        return session.makeAttemptResult({
          assistantTexts: ["Which color should I use?"],
          lastAssistant: answer,
          currentAttemptAssistant: answer,
          toolMediaUrls: [mediaUrl],
        });
      });
      mockedRunEmbeddedAttempt.mockImplementationOnce(async (attempt) => {
        expect(attempt.prompt).toContain(input);
        expect(attempt.suppressNextUserMessagePersistence).toBe(true);
        expect(attempt.runId).toBe(session.runParams.runId);
        return session.makeAttemptResult({
          assistantTexts: ["I will use Blue."],
          lastAssistant: answer,
          currentAttemptAssistant: answer,
        });
      });
      const result = run({
        ...session.runParams,
        provider: "mock",
        model: "model",
        abortSignal: controller.signal,
      });
      if (stopped) {
        await expect(result).rejects.toMatchObject({ name: "AbortError" });
      } else {
        const completed = await result;
        expect(completed.payloads?.flatMap((payload) => payload.mediaUrls ?? [])).toEqual([
          mediaUrl,
        ]);
        expect(completed.payloads?.map((payload) => payload.text).join("\n")).toBe(
          "I will use Blue.",
        );
      }
      expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(stopped ? 1 : 2);
    },
  );

  it("preserves the active turn through a deferred item conflict after a rate limit", async () => {
    const limited = makeRetryAssistant(true, "429 rate limit exceeded. Please try again in 221ms.");
    const conflict = {
      ...makeRetryAssistant(true, "item_conflict"),
      itemConflictRecovery: "deferred" as const,
    };
    for (const assistant of [limited, conflict, makeRetryAssistant(false, "")]) {
      mockedRunEmbeddedAttempt.mockResolvedValueOnce(
        session.makeAttemptResult({
          lastAssistant: assistant,
          currentAttemptAssistant: assistant,
        }),
      );
    }
    await run({
      ...session.runParams,
      provider: "mock",
      model: "model",
      onContextEngineTurnCandidate: vi.fn(),
    });
    expect(
      mockedRunEmbeddedAttempt.mock.calls.map(([attempt]) =>
        "preserveActiveTurn" in attempt ? attempt.preserveActiveTurn : undefined,
      ),
    ).toEqual([undefined, true, true]);
  });

  it.each(["default", "finish", "repeat"] as const)(
    "dispatches only an opted-in repetition continuation after a settled write: %s",
    async (mode) => {
      useOpenAIPlatformAuthFixture();
      const provider = "openai";
      const model = "gpt-5.6-sol";
      const prompt = "Write once and summarize.";
      const marker = "[Repetitive output stopped]";
      const written = makeAssistantMessageFixture({
        provider,
        model,
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "write-once", name: "write", arguments: {} }],
      });
      const stopped = makeAssistantMessageFixture({
        provider,
        model,
        stopReason: "error",
        errorCode: "openclaw_repetitive_output",
        errorMessage:
          "Repetitive output stopped. Shorten or rephrase your request before retrying.",
        content: [{ type: "text", text: marker }],
      });
      const answer = makeAssistantMessageFixture({
        provider,
        model,
        stopReason: "stop",
        content: [{ type: "text", text: "Written." }],
      });
      const messages = [
        { role: "user" as const, content: prompt, timestamp: 1 },
        written,
        makeTextToolResult("write-once", "write", "receipt=37", false, 3),
        stopped,
      ];
      let attempts = 0;
      mockedRunEmbeddedAttempt.mockImplementation(async (attempt) => {
        attempts++;
        expect(attempts).toBeLessThanOrEqual(2);
        expect(attempt.provider).toBe(provider);
        expect(attempt.modelId).toBe(model);
        if (attempts === 1) {
          expect(attempt.prompt).toBe(prompt);
        } else {
          expect(attempt.skipPreparedUserTurnMessage).toBe(true);
          expect(attempt.prompt).toContain(
            "Continue the current task from the existing transcript",
          );
          if (mode === "finish") {
            return session.makeAttemptResult({
              assistantTexts: ["Written."],
              lastAssistant: answer,
              currentAttemptAssistant: answer,
              messagesSnapshot: [...messages, answer],
            });
          }
        }
        return session.makeAttemptResult({
          assistantTexts: [marker],
          messagesSnapshot: messages,
          lastAssistant: stopped,
          currentAttemptAssistant: stopped,
          toolMetas: [{ toolName: "write", toolCallId: "write-once", replaySafe: false }],
          itemLifecycle: { startedCount: 1, completedCount: 1, activeCount: 0 },
        });
      });
      const retryReasons: unknown[] = [];
      const config = session.runParams.config;
      const result = await run({
        ...session.runParams,
        provider,
        model,
        prompt,
        agentHarnessRuntimeOverride: "openclaw",
        onAgentEvent: async ({ stream, data }) => {
          if (stream === "run_status" && data.phase === "retrying") {
            retryReasons.push(data.reason);
            if (mode === "finish") {
              throw new Error("Retry status delivery failed");
            }
          }
        },
        config: {
          ...config,
          agents: {
            ...config.agents,
            defaults: {
              ...config.agents?.defaults,
              models:
                mode === "default"
                  ? {}
                  : {
                      [`${provider}/${model}`]: { params: { repetitionRecovery: "continue-once" } },
                    },
            },
          },
        },
      });
      expect(retryReasons).toEqual(mode === "default" ? [] : ["openclaw_repetitive_output"]);
      expect(attempts).toBe(mode === "default" ? 1 : 2);
      if (mode === "finish") {
        expect(result.meta.error).toBeUndefined();
      } else {
        expect(result.meta.error?.code).toBe("openclaw_repetitive_output");
      }
    },
  );

  it.each(
    [0, 1].flatMap((maxRetries) =>
      [false, true].flatMap((deferred) =>
        (maxRetries === 0 ? [false, true] : [false]).map((finalizerStart) => ({
          maxRetries,
          deferred,
          finalizerStart,
        })),
      ),
    ),
  )(
    "honors host retry count $maxRetries before settled-write finalization (deferred=$deferred, finalizerStart=$finalizerStart)",
    async ({ maxRetries, deferred, finalizerStart }) => {
      useOpenAIPlatformAuthFixture();
      const settingsDir = path.join(session.runParams.workspaceDir, ".openclaw");
      await fs.mkdir(settingsDir);
      await fs.writeFile(
        path.join(settingsDir, "settings.json"),
        JSON.stringify({ retry: { provider: { maxRetries } } }),
      );
      mockedBuildEmbeddedRunPayloads.mockImplementation(({ assistantTexts }) =>
        assistantTexts.map((text) => ({ text })),
      );
      mockedClassifyFailoverReason.mockReturnValue("overloaded");
      const completedTool = makeAssistantMessageFixture({
        provider: "openai",
        model: "gpt-5.6-sol",
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "write-once", name: "write", arguments: {} }],
      });
      const messages = [
        { role: "user" as const, content: "Write once and summarize.", timestamp: 1 },
        completedTool,
        makeTextToolResult("write-once", "write", "written", false, 3),
      ];
      const answer = makeAssistantMessageFixture({
        provider: "openai",
        model: "gpt-5.6-sol",
        stopReason: "stop",
        content: [{ type: "text", text: "The write completed once." }],
      });
      const onAgentEvent = vi.fn();
      const outerTerminal = createAgentLifecycleTerminalBackstop({
        runId: session.runParams.runId,
        getLifecycleGeneration: () => "test-generation",
        resolveTerminationFields: () => ({}),
        onTerminalEvent: onAgentEvent,
      });
      const onAttemptTerminalReplaced = vi.fn(outerTerminal.replaceAttemptTerminal);
      let failedAttempts = 0;
      let continuations = 0;
      let finalizations = 0;
      mockedRunEmbeddedAttempt.mockImplementation(async (attempt) => {
        expect(attempt).not.toHaveProperty("onAttemptStart");
        expect(attempt).not.toHaveProperty("onAttemptTerminalReplaced");
        attempt.hostCapabilities?.prepareContinuationRetryCount?.({
          cwd: attempt.cwd ?? attempt.workspaceDir,
        });
        if (attempt.operation === "settled-tool-finalization") {
          finalizations += 1;
          expect(attempt.disableTools).toBe(true);
          if (finalizerStart) {
            await attempt.onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
          }
        } else if (failedAttempts === 0) {
          failedAttempts += 1;
          await attempt.onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
          await attempt.onAgentEvent?.({
            stream: "lifecycle",
            data: {
              phase: "finishing",
              error: "old capacity error",
              stopReason: "error",
              errorObservation: { httpStatus: 503 },
              assistantTranscriptIdempotencyKey: "old-receipt",
            },
          });
          return session.makeAttemptResult({
            terminal: {
              kind: "failed",
              source: "prompt",
              error: new Error("server_is_overloaded"),
            },
            providerRetryMaxRetries: 9,
            assistantTexts: [],
            messagesSnapshot: messages,
            lastAssistant: completedTool,
            currentAttemptAssistant: completedTool,
            currentAttemptCompletedAssistant: undefined,
            toolMetas: [{ toolName: "write", toolCallId: "write-once", replaySafe: false }],
            itemLifecycle: { startedCount: 1, completedCount: 1, activeCount: 0 },
            settledTurnFinalizationContext: { source: "openclaw-transcript", messages },
          });
        } else {
          continuations += 1;
          await attempt.onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
          expect(attempt.skipPreparedUserTurnMessage).toBe(true);
          expect(attempt.prompt).toContain(
            "Continue the current task from the existing transcript",
          );
          expect(attempt.disableTools).not.toBe(true);
        }
        return session.makeAttemptResult({
          assistantTexts: ["The write completed once."],
          assistantTranscriptIdempotencyKey: "selected",
          lastAssistant: answer,
          currentAttemptAssistant: answer,
          currentAttemptCompletedAssistant: answer,
        });
      });
      const result = await run({
        ...session.runParams,
        provider: "openai",
        model: "gpt-5.6-sol",
        agentHarnessRuntimeOverride: "codex",
        prompt: "Write once and summarize.",
        deferTerminalLifecycle: deferred,
        onAttemptStart: outerTerminal.beginAttempt,
        onAttemptTerminalReplaced,
        onAgentEvent: (event) => {
          outerTerminal.note(event);
          onAgentEvent(event);
        },
      });
      expect(result.meta.error).toBeUndefined();
      expect(outerTerminal.getDeferredError()).toBeUndefined();
      expect(onAttemptTerminalReplaced).toHaveBeenCalledTimes(maxRetries === 0 ? 1 : 0);
      if (deferred) {
        outerTerminal.emit("end", result, {
          assistantTranscriptIdempotencyKey:
            result.meta.agentMeta?.terminalReceipt?.assistantTranscriptIdempotencyKey,
        });
      }
      const terminals = onAgentEvent.mock.calls
        .map(([event]) => event)
        .filter(
          (event) => event.stream === "lifecycle" && ["end", "error"].includes(event.data.phase),
        );
      expect(terminals).toHaveLength(1);
      expect(terminals[0].data).toMatchObject({
        phase: "end",
        executionSettled: true,
        assistantTranscriptIdempotencyKey: "selected",
      });
      expect(terminals[0].data).not.toHaveProperty("error");
      expect(terminals[0].data).not.toHaveProperty("errorObservation");
      expect(result.payloads).toEqual([{ text: "The write completed once." }]);
      expect(failedAttempts).toBe(1);
      expect(continuations).toBe(maxRetries);
      expect(finalizations).toBe(maxRetries === 0 ? 1 : 0);
      expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(2);
    },
  );

  it.each(
    [false, true].flatMap((compact) =>
      ["reasoning", "empty", "whitespace", "zero-width"].map((output) => ({ compact, output })),
    ),
  )(
    "records private $output failure without a chat notice (compaction=$compact)",
    async ({ compact, output }) => {
      useOpenAIPlatformAuthFixture();
      const { buildEmbeddedRunPayloads } =
        await vi.importActual<typeof import("./run/payloads.js")>("./run/payloads.js");
      mockedBuildEmbeddedRunPayloads.mockImplementation(buildEmbeddedRunPayloads);
      mockedCompactDirect.mockResolvedValue(makeCompactionSuccess({ summary: "Earlier context" }));
      const text =
        output === "zero-width"
          ? " \u200b\u200d\u2060 "
          : output === "whitespace"
            ? " \t\n\u0085"
            : "";
      const onAgentEvent = vi.fn();
      let attempts = 0;
      mockedRunEmbeddedAttempt.mockImplementation(async (params) => {
        attempts += 1;
        await params.onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
        if (compact && attempts === 2) {
          return session.makeAttemptResult({
            assistantTexts: [],
            promptError: makeOverflowError(),
          });
        }
        const assistant = makeAssistantMessageFixture({
          provider: "openai",
          model: "gpt-5.6-sol",
          stopReason: "stop",
          errorMessage: undefined,
          content:
            output === "reasoning"
              ? [{ type: "thinking", thinking: "Internal reasoning", thinkingSignature: "fixture" }]
              : [{ type: "text", text }],
        });
        await params.onAgentEvent?.({
          stream: "lifecycle",
          data: { phase: "finishing", stopReason: "stop" },
        });
        return session.makeAttemptResult({
          assistantTexts: text ? [text] : [],
          lastAssistant: assistant,
          currentAttemptAssistant: assistant,
        });
      });
      const result = await run({
        ...session.runParams,
        provider: "openai",
        model: "gpt-5.6-sol",
        agentHarnessRuntimeOverride: "openclaw",
        terminalReplyExpectation: "result-required",
        onAgentEvent,
      });
      const notice = "No answer was returned. Ask again if you still need one.";
      expect(result.payloads).toBeUndefined();
      expect(result.meta).toMatchObject({
        aborted: false,
        stopReason: "error",
        error: { kind: "incomplete_turn", message: notice },
      });
      const terminals = onAgentEvent.mock.calls
        .map(([event]) => event)
        .filter(
          (event) => event.stream === "lifecycle" && ["end", "error"].includes(event.data.phase),
        );
      expect(terminals).toEqual([
        expect.objectContaining({
          data: expect.objectContaining({
            phase: "error",
            stopReason: "error",
            error: notice,
            executionSettled: true,
          }),
        }),
      ]);
      expect(mockedCompactDirect).toHaveBeenCalledTimes(compact ? 1 : 0);
      expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(
        (output === "reasoning" ? 3 : 2) + (compact ? 1 : 0),
      );
    },
  );

  it.each([
    { progress: true, budget: 8, expectedAttempts: 3, expectedRetries: [1, 1] },
    { progress: false, budget: 8, expectedAttempts: 3, expectedRetries: [1, 2] },
    { progress: true, budget: 1, expectedAttempts: 3, expectedRetries: [1, 1] },
    { progress: false, budget: 1, expectedAttempts: 2, expectedRetries: [1] },
  ])(
    "handles a later outage after model progress=$progress with retry budget=$budget",
    async ({ progress, budget, expectedAttempts, expectedRetries }) => {
      const { buildEmbeddedRunPayloads } =
        await vi.importActual<typeof import("./run/payloads.js")>("./run/payloads.js");
      mockedBuildEmbeddedRunPayloads.mockImplementation(buildEmbeddedRunPayloads);
      let nowMs = performance.now();
      const now = vi.spyOn(performance, "now").mockImplementation(() => nowMs);
      const onAgentEvent = vi.fn();
      let attempts = 0;
      try {
        mockedRunEmbeddedAttempt.mockImplementation(async () => {
          attempts += 1;
          if (attempts === 2) {
            nowMs += 130_000;
          }
          const failed = attempts < 3;
          const assistant = makeRetryAssistant(
            failed,
            "An error occurred while processing the request.",
          );
          return session.makeAttemptResult({
            providerRetryMaxRetries: budget,
            hasSuccessfulModelResponse: attempts === 2 ? progress : false,
            assistantTexts: failed ? [] : ["Recovered reply"],
            lastAssistant: assistant,
            currentAttemptAssistant: assistant,
            toolMetas: [{ toolName: "exec", replaySafe: false }],
          });
        });
        const result = await run({
          ...session.runParams,
          provider: "mock",
          model: "model",
          timeoutMs: 30 * 60_000,
          onAgentEvent,
        });
        expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(expectedAttempts);
        const retries = onAgentEvent.mock.calls
          .map(([event]) => event)
          .filter((event) => event.stream === "run_status" && event.data.phase === "retrying");
        expect(retries.map((event) => event.data.retryAttempt)).toEqual(expectedRetries);
        if (expectedAttempts === 3) {
          expect(result.payloads).toEqual(
            expect.arrayContaining([expect.objectContaining({ text: "Recovered reply" })]),
          );
        } else {
          expect(result.meta.stopReason).toBe("error");
          expect(result.payloads).toEqual([expect.objectContaining({ isError: true })]);
          expect(result.payloads).not.toContainEqual(
            expect.objectContaining({ text: "Recovered reply" }),
          );
        }
        for (const [attempt] of mockedRunEmbeddedAttempt.mock.calls.slice(1)) {
          expect(attempt.skipPreparedUserTurnMessage).toBe(true);
          expect(attempt.prompt).not.toBe(session.runParams.prompt);
        }
      } finally {
        now.mockRestore();
      }
    },
  );

  it.each([
    ["a retry window", 32, { providerRetryMaxRetries: 40, providerRetryMaxWindowMs: 30 * 60_000 }],
    ["default settings", 40, {}],
  ])("keeps silent requests out of the run limit with %s", async (_name, silences, limits) => {
    mockedClassifyAssistantFailoverReason.mockReturnValue("timeout");
    mockedClassifyFailoverReason.mockReturnValue("timeout");
    mockedBuildEmbeddedRunPayloads.mockImplementation(({ assistantTexts }) =>
      assistantTexts.map((text) => ({ text })),
    );
    const { sleepWithAbort } = await import("../../infra/backoff.js");
    const mockedSleep = vi.mocked(sleepWithAbort);
    const sleep = mockedSleep.getMockImplementation()!;
    const startedAt = Date.now();
    let elapsedMs = 0;
    const wallClock = vi.spyOn(Date, "now").mockImplementation(() => startedAt + elapsedMs);
    const monotonic = vi.spyOn(performance, "now").mockImplementation(() => elapsedMs);
    mockedSleep.mockImplementation(async (ms) => {
      elapsedMs += ms;
    });
    let attempts = 0;
    mockedRunEmbeddedAttempt.mockImplementation(async () => {
      attempts += 1;
      const failed = attempts <= silences;
      const assistant = makeRetryAssistant(failed, "Request timed out.");
      return session.makeAttemptResult({
        ...limits,
        assistantTexts: failed ? [] : ["Recovered reply"],
        lastAssistant: assistant,
        currentAttemptAssistant: assistant,
      });
    });

    try {
      const result = await run({
        ...session.runParams,
        provider: "mock",
        model: "model",
        timeoutMs: 24 * 60 * 60_000,
      });

      expect(attempts).toBe(silences + 1);
      expect(result.payloads).toEqual([expect.objectContaining({ text: "Recovered reply" })]);
    } finally {
      wallClock.mockRestore();
      monotonic.mockRestore();
      mockedSleep.mockImplementation(sleep);
    }
  });

  it.each([true, false])(
    "bounds consecutive rate limits, not productive turns (progress=%s)",
    async (progress) => {
      const { buildEmbeddedRunPayloads } =
        await vi.importActual<typeof import("./run/payloads.js")>("./run/payloads.js");
      mockedBuildEmbeddedRunPayloads.mockImplementation(buildEmbeddedRunPayloads);
      const onAgentEvent = vi.fn();
      const providerError = "429 rate limit exceeded. Please try again in 221ms.";
      let attempts = 0;
      mockedRunEmbeddedAttempt.mockImplementation(async () => {
        attempts += 1;
        const failed = attempts < 40;
        const assistant = makeRetryAssistant(failed, providerError);
        return session.makeAttemptResult({
          hasSuccessfulModelResponse: progress && attempts > 1 && attempts % 3 === 1,
          assistantTexts: failed ? [] : ["Recovered reply"],
          lastAssistant: assistant,
          currentAttemptAssistant: assistant,
          toolMetas: [{ toolName: "exec", replaySafe: false }],
        });
      });
      const result = await run({
        ...session.runParams,
        provider: "mock",
        model: "model",
        timeoutMs: 30 * 60_000,
        onAgentEvent,
      });
      expect(attempts).toBe(progress ? 40 : 16);
      const retries = onAgentEvent.mock.calls
        .map(([event]) => event)
        .filter((event) => event.stream === "run_status" && event.data.phase === "retrying");
      expect(retries.map((event) => event.data.retryAttempt)).toEqual(
        Array.from({ length: progress ? 39 : 15 }, (_, index) =>
          progress ? (index % 3) + 1 : index + 1,
        ),
      );
      if (progress) {
        expect(result.payloads).toEqual([expect.objectContaining({ text: "Recovered reply" })]);
      } else {
        expect(result.payloads).toEqual([
          expect.objectContaining({
            isError: true,
            text: expect.stringContaining(
              "15 automatic retries without a completed model response",
            ),
          }),
        ]);
        const lastResult = await mockedRunEmbeddedAttempt.mock.results.at(-1)?.value;
        expect(lastResult?.lastAssistant?.errorMessage).toBe(providerError);
      }
      for (const [attempt] of mockedRunEmbeddedAttempt.mock.calls.slice(1)) {
        expect(attempt.skipPreparedUserTurnMessage).toBe(true);
        expect(attempt.prompt).not.toBe(session.runParams.prompt);
      }
    },
  );

  it.each(["assistant", "prompt"] as const)(
    "explains exhausted rate-limit retries through the replay-safe %s failure path",
    async (source) => {
      const failover = await import("../failover-error.js");
      const actualFailover =
        await vi.importActual<typeof import("../failover-error.js")>("../failover-error.js");
      vi.mocked(failover.coerceToFailoverError).mockImplementation(
        actualFailover.coerceToFailoverError,
      );
      const providerError = "429 rate limit exceeded. Please try again in 221ms.";
      mockedClassifyAssistantFailoverReason.mockReturnValue("rate_limit");
      mockedIsFailoverAssistantError.mockReturnValue(true);
      mockedIsRateLimitAssistantError.mockReturnValue(true);
      mockedClassifyFailoverReason.mockReturnValue("rate_limit");
      const assistant = makeAssistantMessageFixture({
        stopReason: "error",
        content: [],
        errorMessage: providerError,
      });
      mockedRunEmbeddedAttempt.mockResolvedValue(
        session.makeAttemptResult({
          providerRetryMaxRetries: 1,
          assistantTexts: [],
          ...(source === "assistant"
            ? { lastAssistant: assistant, currentAttemptAssistant: assistant }
            : { promptError: new Error(providerError), promptErrorSource: "prompt" }),
        }),
      );
      await expect(run({ ...session.runParams, provider: "mock", model: "model" })).rejects.toThrow(
        "1 automatic retry without a completed model response",
      );
      expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(2);
      expect(assistant.errorMessage).toBe(providerError);
    },
  );

  it.each([
    { progress: false, retryAfterSeconds: 3_600 },
    { progress: true, retryAfterSeconds: 3_600 },
    { progress: false, retryAfterSeconds: 30 * 24 * 60 * 60 },
  ])(
    "cancels retry waits on lane expiry or caller abort after progress (progress=$progress, floor=$retryAfterSeconds)",
    async ({ progress, retryAfterSeconds }) => {
      const { sleepWithAbort } = await import("../../infra/backoff.js");
      const { sleepWithAbort: sleep } = await import("../../../packages/retry/src/index.js");
      const mockedSleep = vi.mocked(sleepWithAbort);
      const previousSleep = mockedSleep.getMockImplementation();
      const caller = new AbortController();
      let sleepSignal: AbortSignal | undefined;
      let wait: Promise<void> | undefined;
      let waitSettled = false;
      let pending: ReturnType<typeof run> | undefined;
      const sleepStarted = createDeferred();
      const firstRetrySleepMs = Math.min(retryAfterSeconds * 1_000, 24 * 60 * 60 * 1_000);
      const shortSleepsStarted = [createDeferred(), createDeferred(), createDeferred()];
      const remainingShortSleeps = [...shortSleepsStarted];
      const random = vi.spyOn(Math, "random").mockReturnValue(0);
      vi.useFakeTimers();
      try {
        mockedSleep.mockImplementation((delayMs, signal) => {
          sleepSignal = signal;
          waitSettled = false;
          wait = sleep(delayMs, signal).finally(() => {
            waitSettled = true;
          });
          if (delayMs === firstRetrySleepMs) {
            sleepStarted.resolve();
          } else {
            remainingShortSleeps.shift()?.resolve();
          }
          return wait;
        });
        let attempts = 0;
        mockedRunEmbeddedAttempt.mockImplementation(async (params) => {
          attempts += 1;
          expect(params.timeoutMs).toBe(30_000);
          params.onAttemptDeadlineChanged?.({
            kind: "bounded",
            deadlineAtMs: Date.now() + params.timeoutMs,
          });
          const assistant = makeAssistantMessageFixture({
            stopReason: "error",
            content: [],
            errorMessage: `429 rate limit exceeded; Retry-After: ${progress && attempts < 4 ? 1 : retryAfterSeconds}`,
          });
          return session.makeAttemptResult({
            lastAssistant: assistant,
            currentAttemptAssistant: assistant,
            hasSuccessfulModelResponse: progress && attempts > 1,
          });
        });
        pending = run({
          ...session.runParams,
          runId: "run-retry-lane-expiry",
          provider: "mock",
          model: "model",
          agentHarnessRuntimeOverride: "openclaw",
          timeoutMs: 30_000,
          abortSignal: caller.signal,
        });
        const outcome = pending.catch((error: unknown) => error);
        if (progress) {
          for (const started of shortSleepsStarted) {
            await Promise.race([started.promise, pending]);
            await vi.advanceTimersByTimeAsync(1_000);
          }
        }
        await Promise.race([sleepStarted.promise, pending]);
        expect(mockedSleep).toHaveBeenCalledWith(firstRetrySleepMs, expect.any(AbortSignal));
        expect(waitSettled).toBe(false);
        if (progress) {
          caller.abort();
          expect(await outcome).toMatchObject({ name: "AbortError" });
        } else {
          await vi.advanceTimersByTimeAsync(60_001);
          expect(await outcome).toMatchObject({ name: "CommandLaneTaskTimeoutError" });
        }
        expect(caller.signal.aborted).toBe(progress);
        expect(sleepSignal?.aborted).toBe(true);
        expect(waitSettled).toBe(true);
        expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(progress ? 4 : 1);
      } finally {
        caller.abort();
        await wait?.catch(() => undefined);
        await pending?.catch(() => undefined);
        mockedSleep.mockImplementation(previousSleep ?? (async () => {}));
        random.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it("clears a failed attempt receipt before a retry fails ahead of lifecycle start", async () => {
    const onAgentEvent = vi.fn();
    const onAttemptStart = vi.fn();
    mockedRunEmbeddedAttempt
      .mockImplementationOnce(async (params) => {
        const assistant = makeAssistantMessageFixture({
          provider: "mock",
          model: "model",
          stopReason: "error",
          content: [],
          errorMessage: "provider failure",
        });
        await params.onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
        await params.onAgentEvent?.({
          stream: "lifecycle",
          data: {
            phase: "finishing",
            error: "provider failure",
            assistantTranscriptIdempotencyKey: "saved-A",
          },
        });
        return session.makeAttemptResult({
          assistantTexts: [],
          lastAssistant: assistant,
          currentAttemptAssistant: assistant,
          assistantTranscriptIdempotencyKey: "saved-A",
        });
      })
      .mockImplementationOnce(async (params) => {
        expect(params).not.toHaveProperty("onAttemptStart");
        throw new Error("preparation B failed");
      });
    await expect(
      run({ ...session.runParams, provider: "mock", model: "model", onAgentEvent, onAttemptStart }),
    ).rejects.toThrow("preparation B failed");
    expect(onAttemptStart).toHaveBeenCalledTimes(2);
    const terminals = onAgentEvent.mock.calls
      .map(([event]) => event)
      .filter(
        (event) => event.stream === "lifecycle" && ["end", "error"].includes(event.data.phase),
      );
    expect(terminals).toHaveLength(1);
    expect(terminals[0].data).toMatchObject({
      error: "preparation B failed",
      executionSettled: true,
    });
    expect(terminals[0].data.assistantTranscriptIdempotencyKey).toBeUndefined();
  });

  it.each(["recovered", "exhausted", "caller-deferred"] as const)(
    "publishes only the owning terminal after %s attempts",
    async (outcome) => {
      let attempts = 0;
      const onAgentEvent = vi.fn();
      mockedRunEmbeddedAttempt.mockImplementation(async (params) => {
        expect(params).not.toHaveProperty("onAttemptStart");
        const failed = ++attempts === 1 || outcome === "exhausted";
        const assistant = makeRetryAssistant(failed, "provider failure");
        await params.onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
        await params.onAgentEvent?.({
          stream: "lifecycle",
          data: {
            phase: params.deferTerminalLifecycle ? "finishing" : failed ? "error" : "end",
            ...(failed ? { error: "provider failure" } : {}),
            assistantTranscriptIdempotencyKey: `saved-${attempts}`,
          },
        });
        return session.makeAttemptResult({
          assistantTexts: failed ? [] : ["Recovered reply"],
          lastAssistant: assistant,
          currentAttemptAssistant: assistant,
          assistantTranscriptIdempotencyKey: `saved-${attempts}`,
        });
      });
      await run({
        ...session.runParams,
        provider: "mock",
        model: "model",
        onAgentEvent,
        deferTerminalLifecycle: outcome === "caller-deferred",
      });
      const terminals = onAgentEvent.mock.calls
        .map(([event]) => event)
        .filter(
          (event) => event.stream === "lifecycle" && ["end", "error"].includes(event.data.phase),
        );
      expect(attempts).toBe(outcome === "exhausted" ? 4 : 2);
      expect(terminals).toEqual(
        outcome === "caller-deferred"
          ? []
          : [
              expect.objectContaining({
                stream: "lifecycle",
                data: expect.objectContaining({
                  phase: outcome === "exhausted" ? "error" : "end",
                  executionSettled: true,
                  assistantTranscriptIdempotencyKey: `saved-${attempts}`,
                }),
              }),
            ],
      );
    },
  );
});
