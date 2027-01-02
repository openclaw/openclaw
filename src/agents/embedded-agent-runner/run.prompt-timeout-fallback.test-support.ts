import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { OpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { buildEmbeddedRunnerAssistant } from "../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { createModelFallbackConfig } from "../test-helpers/model-fallback-config-fixture.js";
import { makeAttemptResult } from "./run.overflow-compaction.fixture.js";
import {
  MockedFailoverError,
  mockedBuildEmbeddedRunPayloads,
  mockedClassifyFailoverReason,
  mockedGetApiKeyForModel,
  mockedRunEmbeddedAttempt,
  createOverflowRunParams,
  useOpenAIPlatformAuthFixture,
} from "./run.overflow-compaction.harness.js";
import {
  createFreshRunIntegrationState,
  loadSharedRunIntegrationHarness,
} from "./run.shared-integration-harness.test-support.js";

let state: OpenClawTestState;
let runEmbeddedAgent: Awaited<ReturnType<typeof loadSharedRunIntegrationHarness>>;
const model = { provider: "openai", model: "gpt-5.4" };
const resultTurn = {
  kind: "internal_system",
  sourceTool: "exec",
  sourceRole: "subagent",
} as const;

function runPrompt(runId: string, overrides: Partial<Parameters<typeof runEmbeddedAgent>[0]>) {
  return runEmbeddedAgent({
    ...createOverflowRunParams(state),
    ...model,
    runId,
    ...overrides,
  });
}

async function fallbackConfig() {
  const config = createModelFallbackConfig("openai/gpt-5.4", ["anthropic/claude-opus-4-6"]);
  const { setRuntimeConfigSnapshot } = await import("../../config/runtime-snapshot.js");
  setRuntimeConfigSnapshot(config);
  return config;
}

function promptFailure(message = "LLM request timed out.") {
  return makeAttemptResult({
    assistantTexts: [],
    terminal: { kind: "failed", source: "prompt", error: new Error(message) },
  });
}

function completedAttempt(text?: string) {
  const assistant = buildEmbeddedRunnerAssistant({
    ...model,
    content: text ? [{ type: "text", text }] : [],
  });
  return makeAttemptResult({
    assistantTexts: text ? [text] : [],
    lastAssistant: assistant,
    currentAttemptAssistant: assistant,
    currentAttemptCompletedAssistant: assistant,
  });
}
function settledWriteTimeout(prompt: string, aborted: boolean) {
  const toolUseAssistant = buildEmbeddedRunnerAssistant({
    stopReason: "toolUse",
    ...model,
    content: [
      {
        type: "toolCall",
        id: "tool_write",
        name: "write",
        arguments: { path: "note.txt", content: "done" },
      },
    ],
  });
  const abortedAssistant = buildEmbeddedRunnerAssistant({ ...model, stopReason: "aborted" });
  return makeAttemptResult({
    assistantTexts: [],
    terminal: { kind: "timeout", phase: "prompt", source: "idle", ...(aborted ? { aborted } : {}) },
    toolMetas: [
      { ...(aborted ? { toolCallId: "tool_write" } : {}), toolName: "write", replaySafe: false },
    ],
    itemLifecycle: { startedCount: 1, completedCount: 1, activeCount: 0 },
    messagesSnapshot: [
      { role: "user", content: [{ type: "text", text: prompt }] },
      toolUseAssistant,
      { role: "toolResult", toolCallId: "tool_write", toolName: "write", isError: false },
      abortedAssistant,
    ] as never,
    lastAssistant: abortedAssistant,
    currentAttemptAssistant: abortedAssistant,
    currentAttemptReplayMetadata: { hadPotentialSideEffects: true, replaySafe: false },
  });
}

describe("runEmbeddedAgent prompt timeout fallback handoff", () => {
  beforeAll(async () => {
    runEmbeddedAgent = await loadSharedRunIntegrationHarness();
  });

  beforeEach(async () => {
    state = await createFreshRunIntegrationState("run.prompt-timeout-fallback");
    useOpenAIPlatformAuthFixture();
  });

  afterEach(async () => {
    await state?.cleanup();
  });

  it.each([
    ["timeout", "openclaw", undefined],
    ["timeout", "codex", undefined],
    ["overloaded", "openclaw", undefined],
    ["server_error", "openclaw", undefined],
    ["timeout", "openclaw", { disableTools: true }],
    ["timeout", "openclaw", { toolsAllow: ["message"] }],
  ] as const)(
    "preserves result-turn restrictions on retry (%s, %s, %j)",
    async (reason, harness, restriction) => {
      mockedClassifyFailoverReason.mockReturnValue(reason);
      mockedRunEmbeddedAttempt
        .mockResolvedValueOnce(
          promptFailure(
            reason === "timeout"
              ? "LLM request timed out."
              : reason === "server_error"
                ? "HTTP 520: controlled provider server error"
                : "overloaded",
          ),
        )
        .mockResolvedValueOnce(makeAttemptResult({ assistantTexts: ["Completion received."] }));

      await runPrompt("run-completion-transient-retry", {
        agentHarnessRuntimeOverride: harness,
        inputProvenance: resultTurn,
        ...(restriction
          ? {
              ...restriction,
              toolsAllow: "toolsAllow" in restriction ? [...restriction.toolsAllow] : undefined,
            }
          : { config: await fallbackConfig() }),
      });

      expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(2);
      for (const [attempt] of mockedRunEmbeddedAttempt.mock.calls) {
        expect(attempt).toMatchObject({
          ...(restriction ? {} : { provider: "openai", modelId: "gpt-5.4", fallbackReason: null }),
          fallbackActive: false,
          ...restriction,
        });
      }
    },
  );

  it.each([
    {
      requestedProvider: "anthropic",
      requestedModel: "claude-opus-4-6",
      fallbackReason: "timeout",
    },
    { requestedProvider: "anthropic", requestedModel: "gpt-5.4", fallbackReason: "overloaded" },
    { requestedProvider: "openai", requestedModel: "gpt-5.4", fallbackReason: undefined },
  ] as const)(
    "keeps an actual $requestedProvider/$requestedModel fallback result turn as active",
    async ({ requestedProvider, requestedModel, fallbackReason }) => {
      mockedRunEmbeddedAttempt.mockResolvedValueOnce(
        makeAttemptResult({ assistantTexts: ["Completion received."] }),
      );
      await runPrompt("run-completion-model-fallback", {
        inputProvenance: resultTurn,
        modelRoutingProvenance: {
          stage: "fallback",
          requestedProvider,
          requestedModel,
          fallbackReason,
        },
      });
      expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(1);
      const attempt = mockedRunEmbeddedAttempt.mock.calls[0]?.[0];
      expect(attempt).toMatchObject({
        fallbackActive: true,
        fallbackReason: fallbackReason ?? null,
      });
    },
  );

  it("throws FailoverError for persistent replay-safe prompt timeouts after transient retries", async () => {
    mockedClassifyFailoverReason.mockReturnValue("timeout");
    mockedRunEmbeddedAttempt.mockResolvedValue(promptFailure());
    const promise = runPrompt("run-prompt-timeout-fallback", { config: await fallbackConfig() });

    await expect(promise).rejects.toBeInstanceOf(MockedFailoverError);
    await expect(promise).rejects.toThrow("LLM request timed out.");
    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(9);
  });

  it.each([
    { harness: "openclaw", answered: true },
    { harness: "codex", answered: true },
    { harness: "openclaw", answered: false },
  ] as const)(
    "settles an idle timeout without replay under $harness (answered: $answered)",
    async ({ harness, answered }) => {
      const prompt = answered
        ? "Write note.txt, then read it to verify its contents."
        : "Write note.txt";
      mockedClassifyFailoverReason.mockReturnValue("timeout");
      mockedRunEmbeddedAttempt.mockResolvedValueOnce(settledWriteTimeout(prompt, answered));
      if (answered) {
        mockedRunEmbeddedAttempt.mockResolvedValueOnce(
          completedAttempt("The note was written once and verified."),
        );
        mockedBuildEmbeddedRunPayloads.mockImplementation(({ assistantTexts }) =>
          assistantTexts.map((text) => ({ text })),
        );
      } else {
        mockedRunEmbeddedAttempt.mockResolvedValue(completedAttempt());
      }
      const result = await runPrompt("run-post-tool-idle-continuation", {
        ...(answered ? { agentHarnessRuntimeOverride: harness, prompt } : {}),
        config: await fallbackConfig(),
      });
      expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(answered ? 2 : 3);
      if (!answered) {
        expect(result.meta.executionTrace?.fallbackUsed).not.toBe(true);
        expect(result.meta.error).toMatchObject({ kind: "incomplete_turn" });
        expect(result.payloads).toEqual([
          {
            text: expect.stringContaining("The steps it had already finished are saved"),
            isError: true,
          },
        ]);
        expect(JSON.stringify(result.payloads)).not.toContain("no final summary was produced");
        return;
      }
      expect(result.payloads).toEqual([{ text: "The note was written once and verified." }]);
      expect(result.meta.executionTrace?.fallbackUsed).toBe(false);
      const continuation = mockedRunEmbeddedAttempt.mock.calls[1]?.[0];
      expect(continuation?.skipPreparedUserTurnMessage).toBe(true);
      if (harness === "openclaw") {
        expect(continuation?.prompt).toContain(
          "Continue the current task from the existing transcript",
        );
        expect(continuation?.prompt).toContain(
          "Do not restart the task or repeat completed actions.",
        );
        expect(continuation?.disableTools).not.toBe(true);
        expect(continuation?.operation).not.toBe("settled-tool-finalization");
      } else {
        expect(continuation).toMatchObject({
          operation: "settled-tool-finalization",
          disableTools: true,
        });
      }
      expect(mockedGetApiKeyForModel).toHaveBeenCalledTimes(1);
    },
  );
});
