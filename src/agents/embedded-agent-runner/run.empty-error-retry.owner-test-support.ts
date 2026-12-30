import type { AssistantMessage } from "openclaw/plugin-sdk/llm";
import { describe, expect, it, vi } from "vitest";
import { createUsageFixture } from "../test-helpers/usage-fixtures.js";
import { makeAttemptResult } from "./run.overflow-compaction.fixture.js";
import { handleEmbeddedAssistantFailure } from "./run/assistant-failure.js";
import { resolveEmbeddedRunAttemptTerminalState } from "./run/terminal-outcome.js";
import type { EmbeddedRunAttemptResult } from "./run/types.js";

type FailureInput = Parameters<typeof handleEmbeddedAssistantFailure>[0];

function makeAssistant(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    api: "openai-responses",
    provider: "openai",
    model: "gpt-5.6-luna",
    content: [],
    usage: createUsageFixture(100, 0, 100),
    stopReason: "error",
    timestamp: 1,
    ...overrides,
  };
}

function makeInput(
  options: {
    assistant?: AssistantMessage;
    attempt?: Partial<EmbeddedRunAttemptResult>;
  } = {},
): FailureInput {
  const assistant = options.assistant ?? makeAssistant();
  const attempt = makeAttemptResult({
    assistantTexts: [],
    lastAssistant: assistant,
    currentAttemptAssistant: assistant,
    ...options.attempt,
  });
  return {
    runInput: {
      runParams: {
        sessionId: "session:empty-error",
        sessionKey: "agent:main:empty-error",
        runId: "run:empty-error",
        config: undefined,
      } as FailureInput["runInput"]["runParams"],
      fallbackConfigured: false,
      suspendForFailure: vi.fn(),
      agentDir: "/tmp/openclaw-empty-error-test",
      isProbeSession: false,
    },
    normalizedAttempt: {
      attempt,
      attemptAssistant: assistant,
      currentAttemptAssistant: assistant,
      terminalState: resolveEmbeddedRunAttemptTerminalState({ attempt, assistant }),
      activeErrorContext: { provider: "openai", model: "gpt-5.6-luna" },
    },
    preparedRuntime: {
      provider: "openai",
      modelId: "gpt-5.6-luna",
      model: { id: "gpt-5.6-luna" },
      attemptAuthProfileStore: { version: 1, profiles: {} },
      maybeRefreshRuntimeAuthForAuthError: vi.fn(async () => false),
    },
    runtime: {
      thinkLevel: "off",
      attemptedThinking: new Set(["off"]),
      lastProfileId: undefined,
      pluginHarnessOwnsTransport: false,
    },
    providerOwner: undefined,
    getThinkLevel: () => "off",
    runtimeAuthRetry: false,
    emptyErrorRetries: 0,
    overloadProfileRotations: 0,
    previousRetryFailoverReason: null,
    failover: {
      resolveAuthProfileFailureReason: () => null,
      overloadProfileRotationLimit: 1,
      rateLimitProfileRotations: 0,
      maybeMarkAuthProfileFailure: vi.fn(async () => {}),
      transientRetryCount: 0,
      advanceAuthProfile: vi.fn(async () => false),
    },
    traceAttempts: [],
    suspensionSessionId: "session:empty-error",
  };
}

describe("silent assistant-error retry owner", () => {
  it.each([undefined, "reasoning_disabled"])(
    "only stops suppressed-reasoning retries for a configuration error (%s)",
    async (errorCode) => {
      const assistant = makeAssistant({
        errorCode,
        errorMessage: errorCode ? "Set reasoning: true for this model." : "Unknown failure",
        diagnostics: [{ type: "reasoning_suppressed", timestamp: 0 }],
      });
      expect(await handleEmbeddedAssistantFailure(makeInput({ assistant }))).toMatchObject({
        action: errorCode ? "proceed" : "retry",
        emptyErrorRetries: errorCode ? 0 : 1,
      });
    },
  );

  it("retries reasoning-only errors without treating hidden output as a reply", async () => {
    const assistant = makeAssistant({
      content: [{ type: "thinking", thinking: "internal" }],
      usage: createUsageFixture(100, 20, 120),
    });

    expect(await handleEmbeddedAssistantFailure(makeInput({ assistant }))).toMatchObject({
      action: "retry",
      emptyErrorRetries: 1,
    });
  });

  it.each([400, 422])("does not replay bodyless HTTP %s client errors", async (status) => {
    const assistant = makeAssistant({ errorMessage: `${status} status code (no body)` });

    expect(await handleEmbeddedAssistantFailure(makeInput({ assistant }))).toMatchObject({
      action: "proceed",
      emptyErrorRetries: 0,
    });
  });

  it("preserves silent-error recovery for a bodyless HTTP 409 conflict", async () => {
    const assistant = makeAssistant({ errorMessage: "409 status code (no body)" });

    expect(await handleEmbeddedAssistantFailure(makeInput({ assistant }))).toMatchObject({
      action: "retry",
      emptyErrorRetries: 1,
    });
  });

  it("does not retry an error attempt after replay-unsafe tool activity", async () => {
    const outcome = await handleEmbeddedAssistantFailure(
      makeInput({
        attempt: {
          toolMetas: [{ toolName: "write", replaySafe: false }],
        },
      }),
    );

    expect(outcome.action).toBe("proceed");
  });
});
