// A candidate whose run returns (rather than throws) a provider failure after partial
// text has not answered; the next candidate may, unless that would repeat or redeliver.
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import type {
  EmbeddedRunAttemptParams,
  EmbeddedRunAttemptResult,
} from "./embedded-agent-runner/run/types.js";
import { resetFallbackSkipCacheForTest } from "./fallback-skip-cache.test-support.js";
import type { ModelFallbackStepFields } from "./model-fallback-observation.js";
import { createFallbackE2eMocks } from "./model-fallback.e2e.test-support.js";
import { createModelFallbackAttemptMocks } from "./model-fallback.run-embedded.attempts.test-support.js";
import {
  createEmbeddedFallbackEntryRunner,
  type EmbeddedAttemptParams,
  withModelFallbackWorkspace,
} from "./model-fallback.run-embedded.e2e.test-support.js";
import {
  buildEmbeddedRunnerAssistant,
  makeEmbeddedRunnerAttempt,
} from "./test-helpers/embedded-agent-runner-e2e-fixtures.js";

const runEmbeddedAttemptMock =
  vi.fn<(params: EmbeddedRunAttemptParams) => Promise<EmbeddedRunAttemptResult>>();
const fallbackMocks = createFallbackE2eMocks((params) => runEmbeddedAttemptMock(params));
// mock-isolation: keep model config writes out of the isolated fallback workspace.
vi.mock("./models-config.js", () => ({
  ensureOpenClawModelsJson: vi.fn(async () => ({ wrote: false })),
}));

let runEmbeddedEntryFallback: ReturnType<typeof createEmbeddedFallbackEntryRunner>;

// Dynamic imports load the real owners only after the transport mocks are installed.
beforeAll(async () => {
  fallbackMocks.install();
  runEmbeddedEntryFallback = createEmbeddedFallbackEntryRunner({
    runEmbeddedAgent: (await import("./embedded-agent-runner/run.js")).runEmbeddedAgent,
    runEmbeddedAgentEntry: (await import("./embedded-agent-runner/run-entry.js"))
      .runEmbeddedAgentEntry,
    createModelRoutingTestAdmission: (
      await import("./test-helpers/model-routing-decision-e2e-fixtures.js")
    ).createModelRoutingTestAdmission,
  });
});

beforeEach(() => {
  resetFallbackSkipCacheForTest();
  runEmbeddedAttemptMock.mockReset();
  fallbackMocks.clear();
});

const { mockPrimaryFailureThenFallbackSuccess, mockPrimaryErrorThenFallbackSuccess } =
  createModelFallbackAttemptMocks(runEmbeddedAttemptMock);

async function runCommand(
  name: string,
  options: { delivered?: boolean; fallbacksOverride?: string[] } = {},
) {
  const steps: ModelFallbackStepFields[] = [];
  const run = await withModelFallbackWorkspace(async (workspace) => {
    const work = new AsyncWorkScope();
    try {
      return await work.run(() =>
        runEmbeddedEntryFallback(workspace, name, {
          behavior: {
            kind: "command-rpc",
            hasCommittedSideEffect: () => options.delivered === true,
          },
          fallbacksOverride: options.fallbacksOverride,
          onFallbackStep: (step) => steps.push(step),
        }),
      );
    } finally {
      await work.drain();
    }
  });
  return { run, steps };
}

const PARTIAL_TEXT = "Working on it";

// Visible partial text, then a provider error no failover rule classifies (#212905, #201443).
function partialThenUnclassifiedError(params: EmbeddedAttemptParams) {
  return makeEmbeddedRunnerAttempt({
    assistantTexts: [PARTIAL_TEXT],
    lastAssistant: buildEmbeddedRunnerAssistant({
      provider: params.provider,
      model: params.modelId,
      content: [{ type: "text", text: PARTIAL_TEXT }],
      stopReason: "error",
      errorMessage: "UNIQUE constraint failed: transcript_events.session_id, transcript_events.seq",
    }),
  });
}

function providedBy() {
  return runEmbeddedAttemptMock.mock.calls.map(([attempt]) => attempt.provider);
}

function payloadTexts(run: Awaited<ReturnType<typeof runCommand>>["run"]) {
  return (run.result.payloads ?? []).map((payload) => payload.text ?? "");
}

it("answers with the next candidate after partial text and an unclassified provider error", async () => {
  mockPrimaryFailureThenFallbackSuccess(partialThenUnclassifiedError);

  const { run } = await runCommand("partial-unclassified");

  expect(providedBy()).toEqual(["openai", "groq"]);
  expect(payloadTexts(run)).toEqual(["fallback ok"]);
});

it("does not run the next candidate after the partial text was delivered", async () => {
  mockPrimaryFailureThenFallbackSuccess(partialThenUnclassifiedError);

  await runCommand("partial-delivered", { delivered: true });

  expect(providedBy()).toEqual(["openai"]);
});

it("keeps a provider error after a write tool on the same candidate", async () => {
  mockPrimaryFailureThenFallbackSuccess((params) =>
    makeEmbeddedRunnerAttempt({
      toolMetas: [{ toolName: "write", replaySafe: false }],
      lastAssistant: buildEmbeddedRunnerAssistant({
        provider: params.provider,
        model: params.modelId,
        stopReason: "error",
        errorMessage: "The server is overloaded. Please try again later.",
      }),
    }),
  );

  await runCommand("write-then-overloaded");

  expect(providedBy()).not.toContain("groq");
});

it("falls back from a recognised overload with its real reason", async () => {
  mockPrimaryErrorThenFallbackSuccess("The server is overloaded. Please try again later.");

  const { run, steps } = await runCommand("recognised-overloaded");

  expect(providedBy().at(-1)).toBe("groq");
  expect(payloadTexts(run)).toEqual(["fallback ok"]);
  expect(steps[0]?.fallbackStepFromFailureReason).toBe("overloaded");
});

it("delivers a length-truncated partial reply without falling back", async () => {
  mockPrimaryFailureThenFallbackSuccess((params) =>
    makeEmbeddedRunnerAttempt({
      assistantTexts: [PARTIAL_TEXT],
      lastAssistant: buildEmbeddedRunnerAssistant({
        provider: params.provider,
        model: params.modelId,
        content: [{ type: "text", text: PARTIAL_TEXT }],
        stopReason: "length",
      }),
    }),
  );

  const { run } = await runCommand("length-partial");

  expect(providedBy()).toEqual(["openai"]);
  expect(payloadTexts(run).join("\n")).toContain(PARTIAL_TEXT);
});

it("keeps the failed candidate's reply when no fallback model is configured", async () => {
  mockPrimaryFailureThenFallbackSuccess(partialThenUnclassifiedError);

  const { run } = await runCommand("partial-no-fallback", { fallbacksOverride: [] });

  // Main returns the candidate's own result here (no error payload in this fixture);
  // the user still gets a visible reply instead of a thrown failure.
  expect(providedBy()).toEqual(["openai"]);
  const texts = payloadTexts(run);
  expect(texts.length).toBeGreaterThan(0);
  expect(texts.every((text) => text.trim().length > 0)).toBe(true);
  expect(texts).not.toContain("fallback ok");
});
