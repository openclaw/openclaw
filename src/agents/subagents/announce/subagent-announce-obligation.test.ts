import { describe, expect, it } from "vitest";
import { buildEmbeddedRunBlockedResult } from "../../embedded-agent-runner/run/blocked-run-result.js";
import { FailoverError } from "../../failover-error.js";
import {
  resolveDirectAnnounceResponse,
  resolveFailedAnnounceResponse,
  resolvePrivateCompletionDeliveryResult,
} from "./subagent-announce-obligation.js";

// A completion that owes the user a visible final from its parent turn.
const owedFinal = {
  params: {
    requesterSessionKey: "agent:main:discord:dm:U123",
    targetRequesterSessionKey: "agent:main:discord:dm:U123",
    triggerMessage: "A background task completed.",
    expectsCompletionMessage: true,
    directIdempotencyKey: "announce-failed-parent",
    requesterIsSubagent: false,
  },
  shouldDeliverAgentFinal: true,
  subagentDirectMessageCompletionRequiresMessageTool: false,
  isSubagentCompletion: true,
};

// In-process dispatch rejects with the command error as its cause.
const turnFailure = (cause: Error) => new Error("agent turn failed", { cause });

describe("resolveFailedAnnounceResponse", () => {
  it.each([
    {
      name: "sends the child result when the parent turn failed before it started",
      // The command owner marks a run that failed before execution started.
      error: turnFailure(
        Object.assign(
          new FailoverError("access program unavailable", {
            reason: "format",
            code: "OPENAI_ACCESS_PROGRAM_UNAVAILABLE",
          }),
          { providerStarted: false },
        ),
      ),
      sendsText: true,
    },
    {
      name: "sends the child result when the parent model ended without a terminal response",
      error: turnFailure(
        new FailoverError("openai/gpt-5.5 ended with an incomplete terminal response", {
          reason: "format",
          code: "incomplete_result",
        }),
      ),
      sendsText: true,
    },
    {
      // Its model may already have sent the result with a tool before the turn failed.
      name: "does not resend after the parent turn started and then failed",
      error: turnFailure(new FailoverError("upstream timed out", { reason: "timeout" })),
      sendsText: false,
    },
  ])("$name", ({ error, sendsText }) => {
    const failure = { delivered: false, path: "direct", error: "agent turn failed" };

    expect(resolveFailedAnnounceResponse(owedFinal, error)).toEqual(
      sendsText ? { action: "send-text", unavailable: failure } : failure,
    );
  });
});

describe("resolvePrivateCompletionDeliveryResult after a blocked run that already sent", () => {
  const origin = { channel: "discord", to: "channel:123" };
  const sentTarget = { tool: "message", provider: origin.channel, to: origin.to };
  const attempt = {
    systemPromptReport: undefined,
    agentTerminal: undefined,
    terminal: { kind: "ok" as const },
    didSendViaMessagingTool: true,
    messagingToolSentTargets: [sentTarget],
  };
  const progressAttempt = {
    ...attempt,
    messagingToolSentTargets: [{ ...sentTarget, sourceReplyFinal: false }],
  };
  const blockedResponse = (extra: Record<string, unknown> = {}, from = attempt) => ({
    status: "ok",
    inputProcessingCompleted: true,
    result: {
      ...buildEmbeddedRunBlockedResult({
        text: "context overflow",
        errorKind: "context_overflow",
        errorMessage: "context overflow",
        durationMs: 1,
        agentMeta: { sessionId: "s", provider: "p", model: "m" },
        attempt: from,
        replayInvalid: false,
      }),
      ...extra,
    },
  });

  it("keeps the final reply owed when the blocked run only sent progress to the source", () => {
    expect(
      resolvePrivateCompletionDeliveryResult(blockedResponse({}, progressAttempt), origin)
        .requesterVisibleFinalDelivered,
    ).toBeUndefined();
  });

  it("settles the final reply for an unmarked source send, as for a run that was not blocked", () => {
    expect(
      resolvePrivateCompletionDeliveryResult(blockedResponse(), origin)
        .requesterVisibleFinalDelivered,
    ).toBe(true);
  });

  it("settles the final reply when the blocked run committed an explicit source final", () => {
    expect(
      resolvePrivateCompletionDeliveryResult(
        blockedResponse({ didDeliverSourceReplyViaMessageTool: true }),
        origin,
      ).requesterVisibleFinalDelivered,
    ).toBe(true);
  });

  it("settles the announce when the blocked run sent to the source and no final receipt is required", () => {
    const context = {
      params: { expectsCompletionMessage: false, requesterIsSubagent: false },
      parentOnly: false,
      requesterSessionBound: true,
      replyExpectation: undefined,
      deliveryTarget: origin,
      shouldDeliverAgentFinal: false,
      requiresMessageToolDelivery: false,
      isSubagentCompletion: true,
      hasSuccessfulTrustedSubagentNoOutputCompletion: false,
      hasRequiredSubagentNoOutputCompletion: false,
      subagentDirectMessageCompletionRequiresMessageTool: false,
      effectiveDirectOrigin: origin,
      requesterSessionOrigin: origin,
    };

    expect(
      resolveDirectAnnounceResponse(context, blockedResponse({}, progressAttempt)),
    ).toMatchObject({
      delivered: true,
    });
  });
});
