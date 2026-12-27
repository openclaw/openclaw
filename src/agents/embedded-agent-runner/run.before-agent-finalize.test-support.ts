import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearAgentRunContext,
  getAgentRunContext,
  registerAgentRunContext,
} from "../../infra/agent-run-registry.js";
import { prepareAgentRunTerminalReply } from "../agent-run-terminal-reply.js";
import { makeAssistantMessageFixture } from "../test-helpers/assistant-message-fixtures.js";
import {
  mockedBuildEmbeddedRunPayloads as payloadBuilder,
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

function runRequiredResultTurn(
  { provider, model, api }: SilentRoute,
  runId = `run-before-finalize-silent-${provider}`,
) {
  return runEmbeddedAgent({
    ...session.runParams,
    provider,
    model,
    runId,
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

  const READ_TOOL = { toolName: "read", replaySafe: true };
  const WRITE_TOOL = { toolName: "write", replaySafe: false };
  const UNREPORTED_TOOL = { toolName: "edit" };

  it.each([
    { label: "only reads", first: [READ_TOOL], second: [READ_TOOL], mayHaveChanged: false },
    { label: "a late write", first: [READ_TOOL], second: [WRITE_TOOL], mayHaveChanged: true },
    { label: "an early write", first: [WRITE_TOOL], second: [READ_TOOL], mayHaveChanged: true },
    {
      label: "unreported tools",
      first: [UNREPORTED_TOOL],
      second: [UNREPORTED_TOOL],
      mayHaveChanged: false,
    },
  ])(
    "words the run limit after a revision with $label",
    async ({ first, second, mayHaveChanged }) => {
      const replayMetadata = { hadPotentialSideEffects: true, replaySafe: false };
      attempt
        .mockResolvedValueOnce({
          ...finalAnswer("Draft.", {
            replayMetadata,
            beforeAgentFinalizeRevisionReason: "Read it again.",
          }),
          toolMetas: first,
        })
        .mockResolvedValueOnce({
          ...session.makeAttemptResult({
            terminal: { kind: "timeout", phase: "prompt", source: "runtime", aborted: true },
            assistantTexts: [],
            replayMetadata,
          }),
          toolMetas: second,
        });

      const result = await runFinalize("run-before-finalize-revision-timeout");

      expect(attempt).toHaveBeenCalledTimes(2);
      const text = result.payloads?.map((payload) => payload.text).join("\n");
      if (mayHaveChanged) {
        expect(text).toContain("Check what already happened before trying again.");
      } else {
        expect(text).toContain("the run reached its");
        expect(text).toContain("Please try again, or raise the limit");
        expect(text).not.toContain("Check what already happened");
      }
    },
  );

  it.each([true, false])(
    "words the run limit after a model handoff with write evidence: %s",
    async (sideEffectEvidence) => {
      const runId = `run-before-finalize-handoff-${sideEffectEvidence}`;
      registerAgentRunContext(runId, {});
      Object.assign(getAgentRunContext(runId) ?? {}, {
        transcriptContinuation: { unsettledTail: false, sideEffectEvidence },
      });
      attempt.mockResolvedValueOnce(
        session.makeAttemptResult({
          terminal: { kind: "timeout", phase: "prompt", source: "runtime", aborted: true },
          assistantTexts: [],
          replayMetadata: { hadPotentialSideEffects: true, replaySafe: false },
        }),
      );

      const result = await runRequiredResultTurn(SILENT_ROUTES[1], runId);
      clearAgentRunContext(runId);

      expect(result.payloads?.map((payload) => payload.text).join("\n")).toContain(
        sideEffectEvidence ? "Check what already happened" : "the run reached its",
      );
    },
  );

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

  describe.each([
    ["ACPX", false],
    ["built-in", true],
  ] as const)("a rejected draft in an %s attempt result", (_shape, completedAnswer) => {
    it.each<[string, Partial<EmbeddedRunAttemptResult>, { oneShotCliRun?: boolean }?]>([
      ["an external abort", { terminal: { kind: "aborted", source: "external" } }],
      [
        "a failed prompt after a side effect",
        {
          terminal: { kind: "failed", source: "prompt", error: new Error("Provider failed") },
          replayMetadata: { hadPotentialSideEffects: true, replaySafe: false },
        },
      ],
      ["a prompt timeout", { terminal: { kind: "timeout", phase: "prompt", source: "runtime" } }],
      [
        "a final prompt timeout",
        {
          terminal: { kind: "timeout", phase: "prompt", source: "runtime" },
          promptTimeoutOutcome: { message: "Request timed out.", replayInvalid: true },
        },
      ],
      [
        "a command timeout in a one-shot CLI run",
        {
          terminal: {
            kind: "timeout",
            phase: "tool_execution",
            source: "run_budget",
            aborted: true,
          },
          promptTimeoutOutcome: { replayInvalid: true },
        },
        { oneShotCliRun: true },
      ],
    ])("stays out of the whole run result after %s", async (_name, overrides, runParams) => {
      const { buildEmbeddedRunPayloads } =
        await vi.importActual<typeof import("./run/payloads.js")>("./run/payloads.js");
      payloadBuilder.mockImplementation(buildEmbeddedRunPayloads);
      const draft = "Rejected draft.";
      const rejected = finalAnswer(draft, {
        ...overrides,
        beforeAgentFinalizeRevisionReason: "Rewrite the answer.",
      });
      attempt.mockResolvedValueOnce({
        ...rejected,
        currentAttemptAssistant: rejected.lastAssistant,
        ...(completedAnswer
          ? {
              currentAttemptCompletedAssistant: rejected.lastAssistant,
              preparedTerminalReply: prepareAgentRunTerminalReply({ rawText: draft }),
            }
          : {}),
      });

      const result = await runEmbeddedAgent({
        ...session.runParams,
        ...runParams,
        provider: "openai",
        model: "gpt-5.5",
        runId: "run-before-finalize-rejected-draft",
      });

      expect(attempt).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(result)).not.toContain(draft);
      expect(result.payloads?.map((payload) => payload.isError) ?? []).toEqual(
        overrides.terminal?.kind === "timeout" ? [true] : [],
      );
    });
  });
});
