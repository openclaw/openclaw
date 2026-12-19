import { expect, it } from "vitest";
import { resolveAttemptReplyCustody } from "./attempt-terminal-evidence.js";

type Attempt = Parameters<typeof resolveAttemptReplyCustody>[0];

const none: Attempt = {
  clientToolCalls: undefined,
  yieldDetected: undefined,
  didSendDeterministicApprovalPrompt: undefined,
  toolMediaUrls: undefined,
  toolAudioAsVoice: undefined,
  toolTrustedLocalMedia: undefined,
  hasToolMediaBlockReply: undefined,
  didDeliverSourceReplyViaMessageTool: undefined,
  messagingToolSourceReplyPayloads: undefined,
  successfulCronAdds: undefined,
};
const child = { runId: "run", childSessionKey: "agent:main:subagent:child" };
const announcing = { ...child, expectsCompletionMessage: true };
const progress = { tool: "message", provider: "telegram", to: "source", sourceReplyFinal: false };

it.each<[string, Partial<Attempt>]>([
  ["nothing but settled tools", {}],
  ["a collector still running", { acceptedSessionSpawns: [{ ...child, collector: true }] }],
  ["a helper that owes nothing further", { acceptedSessionSpawns: [child] }],
  ["a scheduled job", { successfulCronAdds: 2 }],
  ["a settled synchronous tool", { toolMetas: [{ asyncStarted: false }] }],
  [
    "a progress message to the source",
    {
      didSendViaMessagingTool: true,
      didDeliverSourceReplyViaMessageTool: true,
      messagingToolSentTexts: ["Working on it."],
      messagingToolSentTargets: [progress],
      messagingToolSourceReplyPayloads: [{ text: "Working on it.", sourceReplyFinal: false }],
    },
  ],
  [
    "a message to another conversation",
    {
      didSendViaMessagingTool: true,
      messagingToolSentTargets: [{ tool: "message", provider: "telegram", to: "other" }],
    },
  ],
  ["blank tool media", { toolMediaUrls: [" "] }],
])("leaves the reply owed after %s", (_name, evidence) => {
  expect(resolveAttemptReplyCustody({ ...none, ...evidence })).toBe("owed");
});

it.each<[string, Partial<Attempt>]>([
  ["a pending client tool call", { clientToolCalls: [{ name: "pick", params: {} }] }],
  ["a yielded turn", { yieldDetected: true }],
  ["a pending approval prompt", { didSendDeterministicApprovalPrompt: true }],
  ["a helper that will announce its result", { acceptedSessionSpawns: [child, announcing] }],
  ["background work still running", { toolMetas: [{}, { asyncStarted: true }] }],
])("hands the reply off to %s", (_name, evidence) => {
  expect(resolveAttemptReplyCustody({ ...none, ...evidence })).toBe("handed_off");
});

it.each<[string, Partial<Attempt>]>([
  ["tool media", { toolMediaUrls: ["/tmp/chart.png"] }],
  ["a voice reply", { toolAudioAsVoice: true }],
  ["trusted local media", { toolTrustedLocalMedia: true }],
  ["a media block reply", { hasToolMediaBlockReply: true }],
  ["a delivered source reply", { sourceReplyDelivered: true }],
  ["a recorded delivery state", { sourceReplyDeliveryState: "delivered" }],
  ["a delivery still in flight", { sourceReplyDeliveryState: "pending" }],
  [
    "a final message-tool reply",
    {
      didDeliverSourceReplyViaMessageTool: true,
      messagingToolSentTargets: [{ ...progress, sourceReplyFinal: true }],
    },
  ],
  [
    "a tool-authored reply awaiting delivery",
    {
      sourceReplyDeliveryState: "missing",
      messagingToolSourceReplyPayloads: [
        { text: "Done.", sourceReplyFinal: true, toolAuthored: true },
      ],
    },
  ],
  [
    "a source reply payload not marked as progress",
    { sourceReplyDeliveryState: "missing", messagingToolSourceReplyPayloads: [{ text: "Done." }] },
  ],
  [
    "a delivered reply alongside a helper that will announce its result",
    { sourceReplyDelivered: true, acceptedSessionSpawns: [announcing] },
  ],
])("treats the reply as delivered by %s", (_name, evidence) => {
  expect(resolveAttemptReplyCustody({ ...none, ...evidence })).toBe("delivered");
});

it.each(["delivered", "pending"] as const)(
  "treats the reply as delivered when the channel reports it %s",
  (observed) => {
    const collected = { ...none, acceptedSessionSpawns: [child] };
    expect(resolveAttemptReplyCustody(collected, observed)).toBe("delivered");
    expect(resolveAttemptReplyCustody(collected, "missing")).toBe("owed");
    expect(
      resolveAttemptReplyCustody({ ...collected, sourceReplyDeliveryState: "missing" }, observed),
    ).toBe("delivered");
  },
);
