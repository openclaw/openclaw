import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { makeAssistantMessageFixture } from "../test-helpers/assistant-message-fixtures.js";
import {
  mockedGlobalHookRunner as hooks,
  mockedRunEmbeddedAttempt as attempt,
  resetSharedRunIntegrationHarnessMocks,
  useOpenAIPlatformAuthFixture,
} from "./run.overflow-compaction.harness.js";
import {
  createSharedRunIntegrationSession,
  loadSharedRunIntegrationHarness,
} from "./run.shared-integration-harness.test-support.js";
import { MAX_BEFORE_AGENT_FINALIZE_REVISIONS } from "./run/terminal-retry-state.js";
import type { EmbeddedRunAttemptResult } from "./run/types.js";

const REASONING_ONLY_RETRY_INSTRUCTION =
  "Your turn ended without a final reply. Continue from the current conversation and answer the user's request now. Do not repeat completed actions or restart the task. Do not restate your reasoning.";

let session: Awaited<ReturnType<typeof createSharedRunIntegrationSession>>;
let runEmbeddedAgent: Awaited<ReturnType<typeof loadSharedRunIntegrationHarness>>;

function finalAnswer(text: string, overrides?: Partial<EmbeddedRunAttemptResult>) {
  const assistant = makeAssistantMessageFixture({
    stopReason: "stop",
    errorMessage: undefined,
    model: "gpt-5.5",
    content: [{ type: "text", text }],
  });
  return session.makeAttemptResult({
    assistantTexts: [text],
    lastAssistant: assistant,
    messagesSnapshot: [assistant],
    ...overrides,
  });
}

function runFinalize(runId: string) {
  return runEmbeddedAgent({ ...session.runParams, provider: "openai", model: "gpt-5.5", runId });
}

const SILENT_ROUTES = [
  { provider: "acp-opencode", model: "test-model", api: "openai-responses" as const },
  { provider: "anthropic", model: "test-model", api: "google-generative-ai" as const },
] as const;
type SilentRoute = (typeof SILENT_ROUTES)[number];

function silentAnswer(route: SilentRoute, beforeAgentFinalizeRevisionReason?: string) {
  const assistant = makeAssistantMessageFixture({
    stopReason: "stop",
    errorMessage: undefined,
    ...route,
    content: [{ type: "text", text: "NO_REPLY" }],
  });
  return session.makeAttemptResult({
    assistantTexts: ["NO_REPLY"],
    lastAssistant: assistant,
    currentAttemptAssistant: assistant,
    messagesSnapshot: [assistant],
    beforeAgentFinalizeRevisionReason,
  });
}

function runRequiredResultTurn({ provider, model, api }: SilentRoute) {
  return runEmbeddedAgent({
    ...session.runParams,
    provider,
    model,
    runId: `run-before-finalize-silent-${provider}`,
    terminalReplyExpectation: "result-required",
    config: {
      ...session.runParams.config,
      models: { providers: { [provider]: { api, baseUrl: "https://model.test", models: [] } } },
    },
  });
}

describe("runEmbeddedAgent before_agent_finalize", () => {
  beforeAll(async () => {
    runEmbeddedAgent = await loadSharedRunIntegrationHarness();
  });

  beforeEach(async () => {
    resetSharedRunIntegrationHarnessMocks();
    session = await createSharedRunIntegrationSession();
    useOpenAIPlatformAuthFixture();
    hooks.hasHooks.mockImplementation((name) => name === "before_agent_finalize");
  });

  afterEach(() => session?.cleanup());

  it("replaces an incomplete-turn continuation with a finalize revision", async () => {
    const reasoning = session.makeAttemptResult({
      assistantTexts: [],
      lastAssistant: {
        role: "assistant",
        stopReason: "end_turn",
        provider: "openai",
        model: "gpt-5.5",
        content: [
          {
            type: "thinking",
            thinking: "internal reasoning",
            thinkingSignature: JSON.stringify({ id: "rs_before_finalize", type: "reasoning" }),
          },
        ],
      } as unknown as EmbeddedRunAttemptResult["lastAssistant"],
    });
    attempt
      .mockResolvedValueOnce(reasoning)
      .mockResolvedValueOnce(
        finalAnswer("Visible draft.", {
          beforeAgentFinalizeRevisionReason: "Tighten the recovered answer.",
        }),
      )
      .mockResolvedValueOnce(finalAnswer("Revised recovered answer."));

    await runFinalize("run-before-finalize-after-incomplete-turn");

    expect(attempt).toHaveBeenCalledTimes(3);
    const prompts = attempt.mock.calls.map(([params]) => params.prompt);
    expect(prompts[1]).toBe(REASONING_ONLY_RETRY_INSTRUCTION);
    expect(prompts[2]).toContain("Tighten the recovered answer.");
  });

  it.each(SILENT_ROUTES)(
    "prefers a finalize revision over silent required-result recovery on $api",
    async (route) => {
      attempt
        .mockResolvedValueOnce(silentAnswer(route, "Report the task result."))
        .mockResolvedValue(finalAnswer("Task result."));

      await runRequiredResultTurn(route);

      expect(attempt).toHaveBeenCalledTimes(2);
      expect(attempt.mock.calls[1]?.[0].prompt).toContain("Report the task result.");
    },
  );

  it("ends once when the plugin keeps revising a silent required result", async () => {
    attempt.mockImplementation(async (params) =>
      silentAnswer(
        SILENT_ROUTES[0],
        (params.beforeAgentFinalizeRevisionAttempts ?? 0) <
          (params.maxBeforeAgentFinalizeRevisions ?? 0)
          ? "Report the task result."
          : undefined,
      ),
    );

    const result = await runRequiredResultTurn(SILENT_ROUTES[0]);

    const revised = attempt.mock.calls.filter(([params]) =>
      params.prompt.includes("Report the task result."),
    );
    expect(revised).toHaveLength(MAX_BEFORE_AGENT_FINALIZE_REVISIONS);
    expect(attempt).toHaveBeenCalledTimes(MAX_BEFORE_AGENT_FINALIZE_REVISIONS + 2);
    expect(result.meta.error).toMatchObject({ kind: "incomplete_turn" });
    expect(result.payloads).toBeUndefined();
  });

  it("does not retry finalize revisions after a timed-out attempt", async () => {
    attempt.mockResolvedValueOnce(
      finalAnswer("Late answer.", {
        terminal: { kind: "timeout", phase: "prompt", source: "runtime" },
        beforeAgentFinalizeRevisionReason: "Revise the late answer.",
        promptTimeoutOutcome: {
          message: "Request timed out.",
          replayInvalid: true,
          livenessState: "blocked",
          timeoutPhase: "provider",
          providerStarted: true,
        },
      }),
    );

    await runFinalize("run-before-finalize-timeout");

    expect(attempt).toHaveBeenCalledTimes(1);
  });
});
