import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { PROVIDER_REFUSAL_NOTICE } from "../shared/provider-refusal-notice.test-support.js";
import type { RunModelWorkState } from "./embedded-agent-runner/run/retry-budget.js";
import type {
  EmbeddedRunAttemptParams,
  EmbeddedRunAttemptResult,
} from "./embedded-agent-runner/run/types.js";
import { resetFallbackSkipCacheForTest } from "./fallback-skip-cache.test-support.js";
import type { ModelFallbackStepFields } from "./model-fallback-observation.js";
import { resetStickySessionFallbacksForTest } from "./model-fallback-sticky.test-support.js";
import { createFallbackE2eMocks } from "./model-fallback.e2e.test-support.js";
import { createModelFallbackAttemptMocks } from "./model-fallback.run-embedded.attempts.test-support.js";
import {
  createEmbeddedFallbackEntryRunner,
  type EmbeddedAttemptParams,
  makeModelFallbackConfig,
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

let runEmbeddedEntryFallback: Awaited<ReturnType<typeof createEmbeddedFallbackEntryRunner>>;

beforeAll(async () => {
  fallbackMocks.install();
  runEmbeddedEntryFallback = await createEmbeddedFallbackEntryRunner();
});

beforeEach(() => {
  resetFallbackSkipCacheForTest();
  resetStickySessionFallbacksForTest();
  runEmbeddedAttemptMock.mockReset();
  fallbackMocks.clear();
});

const { mockPrimaryFailureThenFallbackSuccess, mockPrimaryErrorThenFallbackSuccess } =
  createModelFallbackAttemptMocks(runEmbeddedAttemptMock);

async function runCommand(
  name: string,
  options: {
    trigger?: "cron";
    delivered?: boolean;
    fallbacksOverride?: string[];
    runId?: string;
    sessionId?: string;
    config?: OpenClawConfig;
  } = {},
) {
  const steps: ModelFallbackStepFields[] = [];
  let modelWorkState: RunModelWorkState | undefined;
  const run = await withModelFallbackWorkspace(async (workspace) => {
    const work = new AsyncWorkScope();
    try {
      return await work.run(() =>
        runEmbeddedEntryFallback(workspace, name, {
          trigger: options.trigger,
          onCandidate: (candidate) => {
            modelWorkState = candidate.modelWorkState;
          },
          behavior: {
            kind: "command-rpc",
            hasCommittedSideEffect: () => options.delivered === true,
          },
          fallbacksOverride: options.fallbacksOverride,
          runId: options.runId,
          sessionId: options.sessionId,
          config: options.config,
          onFallbackStep: (step) => steps.push(step),
        }),
      );
    } finally {
      await work.drain();
    }
  });
  return { run, steps, modelWorkState };
}

const PARTIAL_TEXT = "Working on it";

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

  expect(providedBy()).toEqual(["openai"]);
  const texts = payloadTexts(run);
  expect(texts.length).toBeGreaterThan(0);
  expect(texts.every((text) => text.trim().length > 0)).toBe(true);
  expect(texts).not.toContain("fallback ok");
});

function safetyRefusal(category: string) {
  return (params: EmbeddedAttemptParams) =>
    makeEmbeddedRunnerAttempt({
      agentHarnessId: "openclaw",
      lastAssistant: buildEmbeddedRunnerAssistant({
        provider: params.provider,
        model: params.modelId,
        stopReason: "error",
        errorMessage: `Anthropic refusal (category: ${category}).`,
        diagnostics: [
          {
            type: "provider_refusal",
            timestamp: 1,
            details: { provider: params.provider, category, explanation: null },
          },
        ],
      }),
    });
}

function refusalRecoveryOff(): OpenClawConfig {
  const cfg = makeModelFallbackConfig();
  return {
    ...cfg,
    agents: {
      ...cfg.agents,
      defaults: { ...cfg.agents?.defaults, embeddedAgent: { cyberFailover: { mode: "off" } } },
    },
  };
}

it.each(["bio", "cyber"])(
  "answers a %s safety-classifier refusal with the next model and keeps the session there",
  async (category) => {
    mockPrimaryFailureThenFallbackSuccess(safetyRefusal(category));
    const sessionId = `session:refusal-${category}`;

    const { run } = await runCommand("refusal-sticky", {
      runId: `run:refusal-${category}-1`,
      sessionId,
    });

    expect(providedBy()).toEqual(["openai", "groq"]);
    expect(payloadTexts(run)).toEqual(["fallback ok"]);

    runEmbeddedAttemptMock.mockClear();
    const next = await runCommand("refusal-sticky", {
      runId: `run:refusal-${category}-2`,
      sessionId,
    });

    expect(providedBy()).toEqual(["groq"]);
    expect(payloadTexts(next.run)).toEqual(["fallback ok"]);

    runEmbeddedAttemptMock.mockClear();
    await runCommand("refusal-sticky", {
      runId: `run:refusal-${category}-3`,
      sessionId,
      config: refusalRecoveryOff(),
    });

    expect(providedBy()).toEqual(["openai"]);
  },
);

it.each([
  { label: "reasoning_extraction", category: "reasoning_extraction", options: {} },
  { label: "a delivered partial reply", category: "bio", options: { delivered: true } },
  {
    label: "refusal recovery turned off",
    category: "bio",
    options: { config: refusalRecoveryOff() },
  },
])("keeps the refusal for $label", async ({ category, options }) => {
  mockPrimaryFailureThenFallbackSuccess(safetyRefusal(category));

  await runCommand(`refusal-kept-${category}`, options);

  expect(providedBy()).toEqual(["openai"]);
});

it("shows the refusal when every model refuses", async () => {
  runEmbeddedAttemptMock.mockImplementation(async (params) =>
    safetyRefusal("bio")(params as EmbeddedAttemptParams),
  );

  const { run } = await runCommand("refusal-exhausted");

  expect(providedBy()).toEqual(["openai", "groq"]);
  expect(payloadTexts(run)).toEqual([PROVIDER_REFUSAL_NOTICE]);
  expect(payloadTexts(run)).not.toContain("fallback ok");
});

it("does not keep a fallback that also declined", async () => {
  runEmbeddedAttemptMock.mockImplementation(async (params) => {
    const attempt = params as EmbeddedAttemptParams;
    return safetyRefusal(attempt.provider === "openai" ? "bio" : "reasoning_extraction")(attempt);
  });
  const session = { sessionId: "session:declined-fallback" };

  await runCommand("declined-fallback", { ...session, runId: "run:declined-1" });
  expect(providedBy()).toEqual(["openai", "groq"]);

  runEmbeddedAttemptMock.mockClear();
  await runCommand("declined-fallback", { ...session, runId: "run:declined-2" });
  expect(providedBy()[0]).toBe("openai");
});

it("does not keep a fallback that a hook blocked", async () => {
  runEmbeddedAttemptMock.mockImplementation(async (params) => {
    const attempt = params as EmbeddedAttemptParams;
    if (attempt.provider === "openai") {
      return safetyRefusal("bio")(attempt);
    }
    return makeEmbeddedRunnerAttempt({
      agentHarnessId: "openclaw",
      terminal: {
        kind: "failed",
        source: "hook:before_agent_run",
        error: new Error("Blocked by before-run policy."),
      },
    });
  });
  const session = { sessionId: "session:blocked-fallback" };

  await runCommand("blocked-fallback", { ...session, runId: "run:blocked-1" });
  expect(providedBy()).toEqual(["openai", "groq"]);

  runEmbeddedAttemptMock.mockClear();
  await runCommand("blocked-fallback", { ...session, runId: "run:blocked-2" });
  expect(providedBy()[0]).toBe("openai");
});

it.each([
  { retry: true, next: "text", cron: true, code: "SYSTEM_RUN_DENIED", denied: true },
  { retry: true, next: "provider-error", cron: true, code: "SYSTEM_RUN_DENIED", denied: true },
  { retry: false, next: "read", cron: true, code: "INVALID_REQUEST", denied: true },
  { retry: false, next: "exec", cron: true, code: "SYSTEM_RUN_DENIED", denied: false },
  { retry: true, next: "running", cron: true, code: "SYSTEM_RUN_DENIED", denied: true },
  { retry: true, next: "nonzero", cron: true, code: "SYSTEM_RUN_DENIED", denied: true },
  {
    retry: true,
    next: "approval-unavailable",
    cron: true,
    code: "SYSTEM_RUN_DENIED",
    denied: true,
  },
  { retry: true, next: "approval-pending", cron: true, code: "SYSTEM_RUN_DENIED", denied: true },
  { retry: true, next: "text", cron: false, code: "SYSTEM_RUN_DENIED", denied: false },
  { retry: true, next: "text", cron: true, code: "OTHER", denied: false },
])(
  "settles $code after 503 (cron=$cron, retry=$retry, next=$next)",
  async ({ retry, next, cron, code, denied }) => {
    runEmbeddedAttemptMock.mockImplementationOnce(
      async ({ provider, modelId, observeToolTerminal }) => {
        const failure = observeToolTerminal?.({
          toolName: "exec",
          outcome: "failure",
          executionStarted: false,
          failure: { errorCode: code, error: "allowlist miss" },
        });
        return makeEmbeddedRunnerAttempt({
          lastToolError: failure?.lastToolError,
          toolMetas: [{ toolName: "exec", isError: true, replaySafe: true }],
          providerRetryMaxRetries: retry ? 1 : 0,
          lastAssistant: buildEmbeddedRunnerAssistant({
            provider,
            model: modelId,
            stopReason: "error",
            errorMessage: "503 service unavailable",
          }),
        });
      },
    );
    if (next === "provider-error") {
      runEmbeddedAttemptMock.mockImplementationOnce(async (params) => ({
        ...partialThenUnclassifiedError(params),
        agentTerminal: {
          version: 1,
          agentSuccess: "false",
          lastMessageRole: "assistant",
          finalTextState: "visible",
          errorSource: "final_assistant",
          lastAssistantStopReason: "error",
          mediaObserved: "false",
        } as const,
      }));
    }
    runEmbeddedAttemptMock.mockImplementation(
      async ({ provider, modelId, observeToolTerminal }) => {
        if (next !== "text" && next !== "provider-error") {
          observeToolTerminal?.({
            toolName: next === "read" ? next : "exec",
            outcome: "success",
            executionStarted: true,
            result: {
              details:
                next === "exec" || next === "nonzero"
                  ? { status: "completed", exitCode: next === "exec" ? 0 : 1 }
                  : { status: next },
            },
          });
        }
        return makeEmbeddedRunnerAttempt({
          assistantTexts: ["done"],
          lastAssistant: buildEmbeddedRunnerAssistant({
            provider,
            model: modelId,
            stopReason: "stop",
            content: [{ type: "text", text: "done" }],
          }),
        });
      },
    );
    const { run, modelWorkState } = await runCommand("cron-denial", {
      trigger: cron ? "cron" : undefined,
      fallbacksOverride: next === "provider-error" ? [] : undefined,
    });
    expect(providedBy()).toEqual(["openai", retry ? "openai" : "groq"]);
    if (next === "provider-error") {
      expect(run.result.meta.error).toBeDefined();
      expect(run.result.meta.agentTerminal?.lastAssistantStopReason).toBe("error");
    } else {
      expect(payloadTexts(run)).toEqual(["done"]);
    }
    expect(run.result.meta.failureSignal).toBeUndefined();
    expect(modelWorkState?.pendingCronExecDenial).toEqual(
      denied
        ? expect.objectContaining({
            kind: "execution_denied",
            code,
            message: "allowlist miss",
            fatalForCron: true,
          })
        : undefined,
    );
    if (denied) {
      const fresh = await runCommand("cron-denial", { trigger: "cron" });
      expect(fresh.modelWorkState?.pendingCronExecDenial).toBeUndefined();
    }
  },
);
