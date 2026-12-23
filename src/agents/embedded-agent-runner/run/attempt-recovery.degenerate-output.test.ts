import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearAgentRunContext,
  getAgentRunContext,
  registerAgentRunContext,
} from "../../../infra/agent-run-registry.js";
import { sleepWithAbort } from "../../../infra/backoff.js";
import { prepareChildCompletionFindings } from "../../subagents/announce/subagent-announce-result.js";
import { resolveRunEntryTerminalOutcome } from "../run-entry-terminal.js";
import {
  collectedHelpers,
  handleAssistantFailureAfterRecovery,
  recoverAfterTransportDrop,
  settledEffectsCoveringReply,
  settledEffectsOwingReply,
  type TransportDropScenario,
} from "./attempt-recovery.test-support.js";
import { resolveEmbeddedRunTerminal } from "./terminal-resolution.js";
import { emptyAssistant, makeTerminalInput } from "./terminal-resolution.test-support.js";

vi.mock("../../../infra/backoff.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../infra/backoff.js")>()),
  sleepWithAbort: vi.fn(async () => {}),
}));
beforeEach(() => vi.mocked(sleepWithAbort).mockClear());

const runaway = {
  errorCode: "degenerate_output",
  errorMessage: "Tool-call argument stream exceeded the consecutive whitespace limit",
  diagnostics: [],
  fallbackConfigured: true,
} satisfies TransportDropScenario;

const commentary = {
  type: "text" as const,
  text: "I will check one more detail.",
  textSignature: JSON.stringify({ v: 1, id: "msg_progress", phase: "commentary" }),
};

it.each<[string, TransportDropScenario]>([
  ["no prior completed tools", { noTools: true }],
  ["unrecorded tool results", { missingToolResult: true }],
  ["admitted tools still active after commentary", { activeCount: 1, content: [commentary] }],
  ["a pending approval", { didSendDeterministicApprovalPrompt: true }],
  ["a composed answer", { content: [{ type: "text", text: "Already answered." }] }],
  [
    "a composed answer after commentary",
    {
      content: [
        commentary,
        {
          type: "text",
          text: "Already answered.",
          textSignature: JSON.stringify({ v: 1, id: "msg_answer", phase: "final_answer" }),
        },
      ],
    },
  ],
  ["a delivered source reply", { sourceReplyDelivered: true }],
  ["provider retries disabled", { retryAvailable: false }],
])("does not retry a whitespace runaway with %s", async (_name, scenario) => {
  const fixture = await recoverAfterTransportDrop({ ...runaway, ...scenario });
  expect(fixture.recovery).toEqual({ action: "proceed" });
  expect(sleepWithAbort).not.toHaveBeenCalled();
  expect(fixture.continueFromCurrentTranscript).not.toHaveBeenCalled();
  expect(fixture.failoverRetryController.transientRetryCount).toBe(0);
  expect(await handleAssistantFailureAfterRecovery(fixture)).toMatchObject({ action: "proceed" });
  expect(fixture.failoverRetryController.advanceAuthProfile).not.toHaveBeenCalled();
});

it("continues settled tool results once per model step without a transport retry or profile rotation", async () => {
  const fixture = await recoverAfterTransportDrop({ ...runaway, replaySafe: false });
  expect(fixture.recovery).toMatchObject({ action: "retry", lastRetryFailoverReason: null });
  expect(fixture.markOwnedTranscriptRetry).toHaveBeenCalledOnce();
  expect(fixture.continueFromCurrentTranscript).toHaveBeenCalledExactlyOnceWith({
    unsettledTail: true,
    transcript: fixture.attempt.messagesSnapshot,
  });
  expect(await fixture.recover()).toEqual({ action: "proceed" });
  expect(fixture.continueFromCurrentTranscript).toHaveBeenCalledOnce();
  fixture.contextRecoveryState
    .beginAttempt(undefined)
    .onContextAccountingEvent({ kind: "model", contextTokens: undefined, successful: true });
  expect(await fixture.recover()).toMatchObject({ action: "retry" });
  expect(fixture.continueFromCurrentTranscript).toHaveBeenCalledTimes(2);
  expect(sleepWithAbort).not.toHaveBeenCalled();
  expect(fixture.failoverRetryController.transientRetryCount).toBe(0);
  expect(await handleAssistantFailureAfterRecovery(fixture)).toMatchObject({ action: "proceed" });
  expect(fixture.failoverRetryController.advanceAuthProfile).not.toHaveBeenCalled();
});

describe("a second blank tool call with a fallback model", () => {
  const runId = "run:transport-drop";
  const withFallback = {
    ...runaway,
    replaySafe: false,
    isFinalFallbackAttempt: false,
  } satisfies TransportDropScenario;
  beforeEach(() => registerAgentRunContext(runId, {}));
  afterEach(() => clearAgentRunContext(runId));

  it("hands the settled transcript to the next model", async () => {
    const fixture = await recoverAfterTransportDrop(withFallback);
    expect(fixture.recovery).toMatchObject({ action: "retry" });
    fixture.recovery = await fixture.recover();
    expect(fixture.recovery).toEqual({
      action: "proceed",
      settledToolContinuation: "model_fallback",
    });
    expect(getAgentRunContext(runId)?.transcriptContinuation).toMatchObject({
      unsettledTail: true,
    });
    expect(sleepWithAbort).not.toHaveBeenCalled();
    expect(fixture.failoverRetryController.transientRetryCount).toBe(0);
    await expect(handleAssistantFailureAfterRecovery(fixture)).rejects.toMatchObject({
      name: "FailoverError",
      reason: "unknown",
      code: "degenerate_output",
    });
    expect(fixture.failoverRetryController.advanceAuthProfile).not.toHaveBeenCalled();
  });

  it.each<[string, Partial<TransportDropScenario>]>([
    ["no fallback is configured", { fallbackConfigured: false }],
    ["this is the last fallback", { isFinalFallbackAttempt: true }],
  ])("ends the turn when %s", async (_name, scenario) => {
    const fixture = await recoverAfterTransportDrop({ ...withFallback, ...scenario });
    expect(fixture.recovery).toMatchObject({ action: "retry" });
    fixture.recovery = await fixture.recover();
    expect(fixture.recovery).toEqual({ action: "proceed" });
    expect(fixture.continueFromCurrentTranscript).toHaveBeenCalledOnce();
    expect(getAgentRunContext(runId)?.transcriptContinuation).toBeUndefined();
    expect(await handleAssistantFailureAfterRecovery(fixture)).toMatchObject({ action: "proceed" });
  });

  it.each([
    [
      "an answer written before the second runaway",
      (attempt: { assistantTexts: string[]; messagesSnapshot: unknown[] }) => {
        attempt.assistantTexts.push("The note is written.");
        const last = attempt.messagesSnapshot.at(-1) as { content: unknown[] };
        last.content = [{ type: "text", text: "The note is written." }];
      },
    ],
    [
      "a reply already delivered",
      (attempt: { sourceReplyDelivered?: boolean }) => {
        attempt.sourceReplyDelivered = true;
      },
    ],
  ] as const)("does not hand off after %s", async (_name, settleReply) => {
    const fixture = await recoverAfterTransportDrop(withFallback);
    expect(fixture.recovery).toMatchObject({ action: "retry" });
    settleReply(fixture.attempt as never);
    fixture.recovery = await fixture.recover();
    expect(fixture.recovery).toEqual({ action: "proceed" });
    expect(getAgentRunContext(runId)?.transcriptContinuation).toBeUndefined();
    expect(await handleAssistantFailureAfterRecovery(fixture)).toMatchObject({ action: "proceed" });
  });

  it.each<[string, TransportDropScenario]>([
    ["no prior completed tools", { noTools: true }],
    ["unrecorded tool results", { missingToolResult: true }],
    ["admitted tools still active", { activeCount: 1, content: [commentary] }],
    ["the user cancelled", { terminal: { kind: "aborted", source: "external" } }],
  ])("does not hand off with %s", async (_name, scenario) => {
    const fixture = await recoverAfterTransportDrop({ ...withFallback, ...scenario });
    expect(fixture.recovery).toEqual({ action: "proceed" });
    expect(await fixture.recover()).toEqual({ action: "proceed" });
    expect(fixture.continueFromCurrentTranscript).not.toHaveBeenCalled();
    expect(getAgentRunContext(runId)?.transcriptContinuation).toBeUndefined();
  });
});

it.each(settledEffectsOwingReply)(
  "resumes once after a blank tool call that follows %s",
  async (_name, priorEffects) => {
    const fixture = await recoverAfterTransportDrop({ ...runaway, priorEffects });
    expect(fixture.recovery).toMatchObject({ action: "retry", lastRetryFailoverReason: null });
    expect(fixture.continueFromCurrentTranscript).toHaveBeenCalledExactlyOnceWith({
      unsettledTail: true,
      transcript: fixture.attempt.messagesSnapshot,
    });
    expect(await fixture.recover()).toEqual({ action: "proceed" });
    expect(fixture.continueFromCurrentTranscript).toHaveBeenCalledOnce();
    expect(sleepWithAbort).not.toHaveBeenCalled();
    expect(fixture.failoverRetryController.transientRetryCount).toBe(0);
    expect(await handleAssistantFailureAfterRecovery(fixture)).toMatchObject({ action: "proceed" });
    expect(fixture.failoverRetryController.advanceAuthProfile).not.toHaveBeenCalled();
  },
);

it.each(settledEffectsCoveringReply)(
  "does not resume after a blank tool call with %s",
  async (_name, scenario) => {
    const fixture = await recoverAfterTransportDrop({ ...runaway, ...scenario });
    expect(fixture.recovery).toEqual({ action: "proceed" });
    expect(fixture.continueFromCurrentTranscript).not.toHaveBeenCalled();
    expect(sleepWithAbort).not.toHaveBeenCalled();
  },
);

it.each<[string, TransportDropScenario]>([
  ["the user cancelled", { terminal: { kind: "aborted", source: "external" } }],
  ["provider retries are disabled", { retryAvailable: false }],
  ["transient retries are turned off", { retryTransientErrors: false }],
])("does not resume collected helpers after a blank tool call when %s", async (_name, scenario) => {
  const fixture = await recoverAfterTransportDrop({
    ...runaway,
    priorEffects: collectedHelpers,
    ...scenario,
  });
  expect(fixture.recovery).toEqual({ action: "proceed" });
  expect(fixture.continueFromCurrentTranscript).not.toHaveBeenCalled();
});

it.each([
  ["reasoning only", [{ type: "thinking" as const, thinking: "Checking which files changed." }]],
  ["no output", []],
  ["visible progress first", [{ type: "text" as const, text: "Found the failing test." }]],
])("hands a whitespace runaway with %s back to the parent as a failure", async (_name, content) => {
  const assistant = emptyAssistant({
    content,
    stopReason: "error",
    errorCode: "degenerate_output",
    errorMessage: "Tool-call argument stream exceeded the consecutive whitespace limit",
  });
  const resolved = await resolveEmbeddedRunTerminal(makeTerminalInput({ assistant }));
  if (resolved.action !== "complete") {
    throw new Error(`expected a completed terminal, got ${resolved.action}`);
  }
  expect(resolved.result.meta).toMatchObject({
    stopReason: "error",
    error: { code: "degenerate_output" },
  });
  const outcome = resolveRunEntryTerminalOutcome({
    result: resolved.result,
    fallbackExhausted: false,
  });
  expect(outcome).toMatchObject({ status: "error" });
  const findings = prepareChildCompletionFindings([
    {
      childSessionKey: "agent:main:subagent:runaway",
      task: "Fix the failing test",
      createdAt: 1,
      execution: { endedAt: 2, outcome: { status: "error", error: outcome.error } },
    },
  ])?.text;
  expect(findings).toContain("status: error: ⚠️ The model returned only blank output");
  expect(findings).toContain("ask it to continue, or choose another model.");
});
