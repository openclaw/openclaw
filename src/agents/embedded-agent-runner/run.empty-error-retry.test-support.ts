import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { writeSessionEntry } from "../../config/sessions/session-accessor.sqlite-entry-store.js";
import {
  resolveSqliteScope,
  toDatabaseOptions,
} from "../../config/sessions/session-accessor.sqlite-scope.js";
import {
  acceptProviderReviewAcknowledgment,
  createSessionProviderReview,
  issueProviderReviewAcknowledgment,
} from "../../sessions/provider-review.js";
import { PROVIDER_REFUSAL_NOTICE } from "../../shared/provider-refusal-notice.test-support.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import type { OpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { hasRecordedModelFallbackStop } from "../failover-error.js";
import { resolveAgentRunErrorLifecycleFields } from "../run-termination.js";
import { makeAssistantMessageFixture } from "../test-helpers/assistant-message-fixtures.js";
import { classifyEmbeddedAgentRunResultForModelFallback } from "./result-fallback-classifier.js";
import { makeAttemptResult } from "./run.overflow-compaction.fixture.js";
import {
  mockedClassifyAssistantFailoverReason,
  mockedClassifyFailoverReason,
  mockedGlobalHookRunner,
  mockedRunEmbeddedAttempt,
  createOverflowRunParams,
  useOpenAIPlatformAuthFixture,
} from "./run.overflow-compaction.harness.js";
import {
  createFreshRunIntegrationState,
  loadSharedRunIntegrationHarness,
} from "./run.shared-integration-harness.test-support.js";
import type { EmbeddedRunAttemptResult } from "./run/types.js";

let state: OpenClawTestState;
let runEmbeddedAgent: Awaited<ReturnType<typeof loadSharedRunIntegrationHarness>>;
let sessionAccess: typeof import("../../config/sessions/session-accessor.js");
const anthropic = { provider: "anthropic", model: "claude-opus-4-8" };
const openai = { provider: "openai", model: "gpt-5.6-sol" };
const reviewPrompt = {
  explanation: "Review the pending operation.",
  continuation: { message: "/literal confirmation" },
};

function run(overrides: Partial<Parameters<typeof runEmbeddedAgent>[0]> = {}) {
  return runEmbeddedAgent({
    ...createOverflowRunParams(state),
    ...anthropic,
    runId: "run-empty-error-retry",
    ...overrides,
  });
}

type AssistantContent = NonNullable<EmbeddedRunAttemptResult["lastAssistant"]>["content"];

function emptyErrorAttempt(
  provider: string,
  model: string,
  outputTokens = 0,
  content: AssistantContent = [],
  errorMessage?: string,
): EmbeddedRunAttemptResult {
  const assistant = {
    role: "assistant",
    stopReason: "error",
    provider,
    model,
    content,
    usage: { input: 100, output: outputTokens, totalTokens: 100 + outputTokens },
    ...(errorMessage ? { errorMessage } : {}),
  } as unknown as NonNullable<EmbeddedRunAttemptResult["lastAssistant"]>;
  return makeAttemptResult({
    assistantTexts: [],
    lastAssistant: assistant,
    currentAttemptAssistant: assistant,
  });
}

function successAttempt(provider: string, model: string): EmbeddedRunAttemptResult {
  const assistant = {
    role: "assistant",
    stopReason: "stop",
    provider,
    model,
    content: [{ type: "text", text: "Done." }],
    usage: { input: 100, output: 5, totalTokens: 105 },
  } as unknown as NonNullable<EmbeddedRunAttemptResult["lastAssistant"]>;
  return makeAttemptResult({
    assistantTexts: ["Done."],
    lastAssistant: assistant,
    currentAttemptAssistant: assistant,
  });
}

function makeRefusalAssistant(errorMessage: string, timestamp: number) {
  return makeAssistantMessageFixture({
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-opus-5",
    stopReason: "error",
    content: [],
    errorMessage,
    diagnostics: [{ type: "provider_refusal", timestamp, details: { category: "cyber" } }],
  });
}

describe("runEmbeddedAgent silent-error retry", () => {
  beforeAll(async () => {
    runEmbeddedAgent = await loadSharedRunIntegrationHarness();
    sessionAccess = await import("../../config/sessions/session-accessor.js");
  });

  beforeEach(async () => {
    state = await createFreshRunIntegrationState("run.empty-error-retry");
    mockedGlobalHookRunner.hasHooks.mockImplementation(() => false);
    mockedClassifyFailoverReason.mockReturnValue(null);
  });

  afterEach(async () => {
    await state?.cleanup();
  });

  it("retries server_error when the attempt is otherwise silent and side-effect-free", async () => {
    mockedClassifyAssistantFailoverReason.mockReturnValue("server_error");
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(
      emptyErrorAttempt("anthropic", "claude-opus-4-8", 0, [], "Internal server error"),
    );
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(successAttempt("anthropic", "claude-opus-4-8"));

    const result = await run();

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(2);
    expect(result.payloads).toBeUndefined();
  });

  it.each([false, true])(
    "surfaces a local transcript conflict without provider classification or retry (preflight recovered: %s)",
    async (recovered) => {
      const { SqliteTranscriptMutationConflictError } =
        await import("../../config/sessions/session-mutation-conflict-error.js");
      const { ReplaySafeTranscriptConflictError } = await import("./transcript-conflict.js");
      const error = new SqliteTranscriptMutationConflictError("conflicting-session");
      mockedRunEmbeddedAttempt.mockResolvedValueOnce(
        makeAttemptResult({
          ...emptyErrorAttempt("anthropic", "claude-opus-4-8"),
          terminal: { kind: "failed", source: "prompt", error },
          ...(recovered
            ? {
                preflightRecovery: {
                  handled: true,
                  source: "mid-turn",
                  route: "compact_only",
                  pressure: "overflow",
                },
              }
            : {}),
        }),
      );

      const rejection = await run().then(
        () => undefined,
        (cause: unknown) => cause,
      );

      expect(rejection).toBeInstanceOf(ReplaySafeTranscriptConflictError);
      expect((rejection as InstanceType<typeof ReplaySafeTranscriptConflictError>).cause).toBe(
        error,
      );
      expect(mockedRunEmbeddedAttempt).toHaveBeenCalledOnce();
      expect(mockedClassifyFailoverReason).not.toHaveBeenCalled();
      expect(mockedClassifyAssistantFailoverReason).not.toHaveBeenCalled();
    },
  );

  it("does not intercept concrete non-transient failover errors", async () => {
    mockedClassifyFailoverReason.mockReturnValue("model_not_found");
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(
      emptyErrorAttempt(
        "anthropic",
        "missing-model",
        1120,
        [
          {
            type: "thinking",
            thinking: "internal reasoning before provider error",
            thinkingSignature: JSON.stringify({ id: "rs_missing_model", type: "reasoning" }),
          },
        ],
        "model not found",
      ),
    );

    await expect(run({ model: "missing-model" })).rejects.toThrow(
      "This model was not found. Choose another model in the OpenClaw app.",
    );

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(1);
  });

  it.each([
    { retryTransientErrors: undefined, attempts: 4 },
    { retryTransientErrors: false, attempts: 1 },
  ])(
    "records a private incomplete-turn failure with retryTransientErrors=$retryTransientErrors",
    async ({ retryTransientErrors, attempts }) => {
      for (let i = 0; i < attempts; i += 1) {
        mockedRunEmbeddedAttempt.mockResolvedValueOnce(
          emptyErrorAttempt("ollama", "glm-5.1:cloud"),
        );
      }

      const result = await run({
        provider: "ollama",
        model: "glm-5.1:cloud",
        retryTransientErrors,
      });

      expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(attempts);
      expect(result.payloads).toBeUndefined();
      expect(result.meta.error).toMatchObject({
        kind: "incomplete_turn",
        message: "No answer was returned. Ask again if you still need one.",
        fallbackSafe: true,
      });
    },
  );

  it("stops after one provider policy refusal without a format failure", async () => {
    useOpenAIPlatformAuthFixture();
    const refusal = makeAssistantMessageFixture({
      api: "openai-responses",
      ...openai,
      stopReason: "error",
      content: [],
      errorCode: "cyber_policy",
      errorType: "invalid_request",
      errorMessage: "This content was flagged for possible cybersecurity risk.",
    });
    mockedRunEmbeddedAttempt.mockResolvedValue(
      makeAttemptResult({
        assistantTexts: [],
        lastAssistant: refusal,
        currentAttemptAssistant: refusal,
      }),
    );

    const result = await run({ ...openai });

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledOnce();
    expect(result.meta.error).toMatchObject({
      kind: "incomplete_turn",
      code: "cyber_policy",
      fallbackSafe: false,
    });
    expect(classifyEmbeddedAgentRunResultForModelFallback({ ...openai, result })).toBeNull();
  });

  describe("current-assistant provenance", () => {
    it.each([
      { failure: "assistant error", accepted: false },
      { failure: "prompt error", accepted: false },
      { failure: "thrown error", accepted: false },
      { failure: "abort", accepted: false },
      { failure: "timeout", accepted: false },
      { failure: "assistant error", accepted: true },
      { failure: "timeout", accepted: true },
      { failure: "reasoning-only", accepted: true },
    ] as const)(
      "never retries an acknowledged continuation after $failure (accepted=$accepted)",
      async ({ failure, accepted }) => {
        useOpenAIPlatformAuthFixture();
        const params = createOverflowRunParams(state);
        const scope = { agentId: params.agentId, sessionKey: params.sessionKey };
        const options = toDatabaseOptions(resolveSqliteScope(scope));
        const database = openOpenClawAgentDatabase(options);
        const target = { ...scope, sessionId: params.sessionId, storePath: database.path };
        const review = createSessionProviderReview({
          sessionId: params.sessionId,
          refusal: {
            runId: "failed-run",
            ...openai,
            runtimeId: "codex",
            api: "openai-responses",
            nativeThreadId: "native-thread",
            nativeTurnId: "failed-turn",
            review: reviewPrompt,
          },
        });
        writeSessionEntry(
          database,
          params.sessionKey,
          { sessionId: params.sessionId, updatedAt: 1, providerReview: review },
          { providerReviewMutation: true },
        );
        const acknowledgment = await issueProviderReviewAcknowledgment({
          target,
          reviewId: review.id,
          nextRunId: "acknowledged-run",
          assertCurrent: () => {},
        });
        mockedClassifyAssistantFailoverReason.mockReturnValue("server_error");
        mockedRunEmbeddedAttempt.mockImplementationOnce(async () => {
          if (accepted) {
            await acceptProviderReviewAcknowledgment(acknowledgment, {
              runId: "acknowledged-run",
              nativeThreadId: "native-thread",
              nativeTurnId: "accepted-turn",
            });
          }
          if (failure === "thrown error") {
            throw new Error("Internal server error");
          }
          if (failure === "reasoning-only") {
            const assistant = makeAssistantMessageFixture({
              ...openai,
              api: "openai-responses",
              stopReason: "stop",
              content: [{ type: "thinking", thinking: "A final answer is still needed." }],
            });
            return makeAttemptResult({
              assistantTexts: [],
              currentAttemptAssistant: assistant,
              lastAssistant: assistant,
            });
          }
          return failure === "assistant error"
            ? emptyErrorAttempt("openai", "gpt-5.6-sol", 0, [], "Internal server error")
            : makeAttemptResult({
                assistantTexts: [],
                terminal:
                  failure === "prompt error"
                    ? {
                        kind: "failed",
                        source: "prompt",
                        error: new Error("Internal server error"),
                      }
                    : failure === "abort"
                      ? { kind: "aborted", source: "runtime" }
                      : { kind: "timeout", source: "runtime", phase: "prompt" },
              });
        });
        mockedRunEmbeddedAttempt.mockResolvedValueOnce(successAttempt("openai", "gpt-5.6-sol"));
        const error = await run({
          ...params,
          ...openai,
          runId: "acknowledged-run",
          providerReviewAcknowledgment: acknowledgment,
        }).then(
          () => undefined,
          (cause: unknown) => cause,
        );
        expect(error).toBeInstanceOf(Error);
        expect(hasRecordedModelFallbackStop(error)).toBe(true);
        expect(mockedRunEmbeddedAttempt).toHaveBeenCalledOnce();
        expect(
          sessionAccess.loadSessionEntry({ ...scope, readConsistency: "latest" })?.providerReview,
        ).toEqual(accepted ? undefined : review);
        if (failure === "abort") {
          expect(resolveAgentRunErrorLifecycleFields(error, undefined)).toMatchObject({
            aborted: true,
            stopReason: "aborted",
          });
        } else if (failure === "timeout") {
          expect(resolveAgentRunErrorLifecycleFields(error, undefined)).toMatchObject({
            stopReason: "timeout",
          });
        }
      },
    );

    it("persists a current misalignment review before a later run can dispatch", async () => {
      useOpenAIPlatformAuthFixture();
      const params = createOverflowRunParams(state);
      const scope = { agentId: params.agentId, sessionKey: params.sessionKey };
      await sessionAccess.replaceSessionEntry(scope, { sessionId: params.sessionId, updatedAt: 1 });
      const review = reviewPrompt;
      const refusal = makeAssistantMessageFixture({
        api: "openai-chatgpt-responses",
        ...openai,
        stopReason: "error",
        content: [],
        errorMessage: "current refusal",
        diagnostics: [
          {
            type: "provider_refusal",
            timestamp: 1,
            details: {
              provider: "openai",
              category: "misalignment",
              review,
              nativeThreadId: "native-thread",
              nativeTurnId: "native-failed-turn",
            },
          },
        ],
      });
      mockedRunEmbeddedAttempt.mockResolvedValueOnce(
        makeAttemptResult({
          assistantTexts: [],
          lastAssistant: undefined,
          currentAttemptAssistant: undefined,
          currentAttemptCompletedAssistant: refusal,
        }),
      );
      const result = await run({
        ...params,
        ...openai,
        runId: "run-misalignment",
      });
      expect(result.meta.agentMeta?.providerRefusal?.review).toEqual(review);
      expect(
        sessionAccess.loadSessionEntry({ ...scope, readConsistency: "latest" })?.providerReview,
      ).toMatchObject({
        sessionId: params.sessionId,
        runId: "run-misalignment",
        review,
        nativeThreadId: "native-thread",
        nativeTurnId: "native-failed-turn",
      });
      await expect(
        run({
          ...params,
          ...openai,
          runId: "ordinary-later-run",
        }),
      ).rejects.toThrow("paused as a precaution");
      expect(mockedRunEmbeddedAttempt).toHaveBeenCalledOnce();
    });

    it.each([false, true])(
      "honors only a current refusal after compaction (current: %s)",
      async (current) => {
        const refusal = makeRefusalAssistant(
          current ? "current refusal" : "historical refusal",
          current ? 2 : 1,
        );
        mockedRunEmbeddedAttempt
          .mockResolvedValueOnce(
            makeAttemptResult({
              assistantTexts: [],
              lastAssistant: current ? undefined : refusal,
              currentAttemptAssistant: undefined,
              currentAttemptCompletedAssistant: current ? refusal : undefined,
              compactionCount: 1,
            }),
          )
          .mockResolvedValueOnce(successAttempt("anthropic", "claude-opus-5"));

        const result = await run({ model: "claude-opus-5" });

        expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(current ? 1 : 2);
        if (current) {
          expect(result.payloads?.[0]).toMatchObject({
            isError: true,
            text: PROVIDER_REFUSAL_NOTICE,
          });
        } else {
          expect(result.meta.error).toBeUndefined();
          expect(
            result.payloads?.some((payload) => payload.text?.includes(PROVIDER_REFUSAL_NOTICE)),
          ).not.toBe(true);
        }
      },
    );
  });
});
