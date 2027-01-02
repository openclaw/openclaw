import { describe, expect, it } from "vitest";
import { FailoverError } from "../../failover-error.js";
import {
  planAnnounceCleanup,
  resolveFailedAnnounceResponse,
} from "./subagent-announce-obligation.js";

const owedFinal = {
  params: {
    expectsCompletionMessage: true,
    requesterIsSubagent: false,
  },
  shouldDeliverAgentFinal: true,
  subagentDirectMessageCompletionRequiresMessageTool: false,
  isSubagentCompletion: true,
};

const turnFailure = (cause: Error) => new Error("agent turn failed", { cause });

describe("resolveFailedAnnounceResponse", () => {
  it.each([
    {
      name: "sends the child result when the parent turn failed before it started",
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

describe("planAnnounceCleanup", () => {
  it.each([
    { expired: false, requesterHandedOff: false, action: "wait_for_descendants" },
    { expired: false, requesterHandedOff: true, action: "wait_for_descendants" },
    { expired: true, requesterHandedOff: false, action: "history" },
    { expired: true, requesterHandedOff: true, action: "requester_waiting" },
  ] as const)(
    "plans $action for a completion held for descendants (expired=$expired, handed off=$requesterHandedOff)",
    ({ expired, requesterHandedOff, action }) => {
      expect(
        planAnnounceCleanup({
          expectsCompletionMessage: true,
          skipRequesterDelivery: false,
          outcome: "awaiting_descendants",
          delivered: false,
          requesterHandedOff,
          expired,
          activeDescendants: 0,
        }),
      ).toBe(action);
    },
  );
});
