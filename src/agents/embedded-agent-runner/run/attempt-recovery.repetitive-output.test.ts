import { beforeEach, expect, it, vi } from "vitest";
import {
  clearAgentRunContext,
  registerAgentRunContext,
} from "../../../infra/agent-run-registry.js";
import { sleepWithAbort } from "../../../infra/backoff.js";
import {
  handleAssistantFailureAfterRecovery,
  recoverAfterTransportDrop,
  settledEffectsCoveringReply,
  settledEffectsOwingReply,
  type TransportDropScenario,
} from "./attempt-recovery.test-support.js";

vi.mock("../../../infra/backoff.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../infra/backoff.js")>()),
  sleepWithAbort: vi.fn(async () => {}),
}));
beforeEach(() => vi.mocked(sleepWithAbort).mockClear());

const stopped = {
  errorCode: "openclaw_repetitive_output",
  errorMessage: "Repetitive output stopped. Shorten or rephrase your request before retrying.",
  diagnostics: [],
  content: [{ type: "text", text: "[Repetitive output stopped]" }],
  assistantTexts: ["[Repetitive output stopped]"],
  fallbackConfigured: true,
} satisfies TransportDropScenario;

function forModel(repetitionRecovery: unknown) {
  return {
    agents: { defaults: { models: { "openai/mock-1": { params: { repetitionRecovery } } } } },
  };
}

it.each([undefined, "stop", "invalid", true])(
  "reports a repetition stop without an exact opt-in: %s",
  async (value) => {
    const fixture = await recoverAfterTransportDrop({
      ...stopped,
      config: value === undefined ? undefined : forModel(value),
      replaySafe: false,
    });
    expect(fixture.recovery).toEqual({ action: "proceed" });
    expect(fixture.continueFromCurrentTranscript).not.toHaveBeenCalled();
    expect(await handleAssistantFailureAfterRecovery(fixture)).toMatchObject({ action: "proceed" });
    expect(fixture.failoverRetryController.advanceAuthProfile).not.toHaveBeenCalled();
  },
);

it.each<[string, TransportDropScenario]>([
  ["ordinary retries disabled", { retryTransientErrors: false }],
  ["zero provider retry budget", { retryAvailable: false }],
  ["an external cancellation", { terminal: { kind: "aborted", source: "external" } }],
  ["no prior completed tools", { noTools: true }],
  ["admitted tools still active", { activeCount: 1 }],
  [
    "answer text kept before the stop",
    {
      content: [
        { type: "text", text: "The note is written." },
        { type: "text", text: "[Repetitive output stopped]" },
      ],
      assistantTexts: ["The note is written.", "[Repetitive output stopped]"],
    },
  ],
])("does not continue a repetition stop with %s", async (_name, scenario) => {
  const fixture = await recoverAfterTransportDrop({
    ...stopped,
    config: forModel("continue-once"),
    ...scenario,
  });
  expect(fixture.recovery).toEqual({ action: "proceed" });
  expect(fixture.continueFromCurrentTranscript).not.toHaveBeenCalled();
  expect(fixture.failoverRetryController.transientRetryCount).toBe(0);
});

it.each(settledEffectsOwingReply)(
  "continues once after a repetition stop that follows %s",
  async (_name, priorEffects) => {
    const fixture = await recoverAfterTransportDrop({
      ...stopped,
      config: forModel("continue-once"),
      priorEffects,
    });
    expect(fixture.recovery).toMatchObject({ action: "retry", lastRetryFailoverReason: null });
    expect(fixture.continueFromCurrentTranscript).toHaveBeenCalledExactlyOnceWith({
      unsettledTail: true,
      transcript: fixture.attempt.messagesSnapshot,
      afterRepetition: true,
    });
    expect(fixture.failoverRetryController.transientRetryCount).toBe(0);
  },
);

it.each(settledEffectsCoveringReply)(
  "does not continue after a repetition stop with %s",
  async (_name, scenario) => {
    const fixture = await recoverAfterTransportDrop({
      ...stopped,
      config: forModel("continue-once"),
      ...scenario,
    });
    expect(fixture.recovery).toEqual({ action: "proceed" });
    expect(fixture.continueFromCurrentTranscript).not.toHaveBeenCalled();
  },
);

it("continues settled tool results once per run after a repetition stop", async () => {
  const fixture = await recoverAfterTransportDrop({
    ...stopped,
    config: forModel("continue-once"),
    replaySafe: false,
  });
  expect(fixture.recovery).toMatchObject({ action: "retry", lastRetryFailoverReason: null });
  expect(fixture.markOwnedTranscriptRetry).toHaveBeenCalledOnce();
  expect(fixture.continueFromCurrentTranscript).toHaveBeenCalledExactlyOnceWith({
    unsettledTail: true,
    transcript: fixture.attempt.messagesSnapshot,
    afterRepetition: true,
  });
  fixture.contextRecoveryState
    .beginAttempt(undefined)
    .onContextAccountingEvent({ kind: "model", contextTokens: undefined, successful: true });
  expect(await fixture.recover()).toEqual({ action: "proceed" });
  expect(fixture.continueFromCurrentTranscript).toHaveBeenCalledOnce();
  expect(sleepWithAbort).not.toHaveBeenCalled();
  expect(fixture.failoverRetryController.transientRetryCount).toBe(0);
  expect(await handleAssistantFailureAfterRecovery(fixture)).toMatchObject({ action: "proceed" });
  expect(fixture.failoverRetryController.advanceAuthProfile).not.toHaveBeenCalled();
});

it("hands a second repetition stop to the next model after the one continuation", async () => {
  registerAgentRunContext("run:transport-drop", {});
  try {
    const fixture = await recoverAfterTransportDrop({
      ...stopped,
      config: forModel("continue-once"),
      replaySafe: false,
      isFinalFallbackAttempt: false,
    });
    expect(fixture.recovery).toMatchObject({ action: "retry" });
    fixture.recovery = await fixture.recover();
    expect(fixture.recovery).toEqual({
      action: "proceed",
      settledToolContinuation: "model_fallback",
    });
    await expect(handleAssistantFailureAfterRecovery(fixture)).rejects.toMatchObject({
      name: "FailoverError",
      code: "openclaw_repetitive_output",
    });
  } finally {
    clearAgentRunContext("run:transport-drop");
  }
});
