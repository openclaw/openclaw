import { describe, expect, it } from "vitest";
import { buildEmbeddedRunBlockedResult } from "./blocked-run-result.js";

const sentTarget = { tool: "message", provider: "discord", to: "channel:1" };

type BlockedAttempt = NonNullable<Parameters<typeof buildEmbeddedRunBlockedResult>[0]["attempt"]>;

function buildBlocked(delivery: Partial<BlockedAttempt> = {}) {
  return buildEmbeddedRunBlockedResult({
    text: "Context overflow",
    errorKind: "context_overflow",
    errorMessage: "prompt too large",
    durationMs: 1,
    agentMeta: { sessionId: "s", provider: "p", model: "m" },
    attempt: { terminal: { kind: "ok" }, ...delivery },
    replayInvalid: false,
  });
}

describe("buildEmbeddedRunBlockedResult", () => {
  it("keeps the message-tool send evidence of the attempt that was blocked", () => {
    const result = buildBlocked({
      messagingToolSentTargets: [sentTarget],
      messagingToolSentTexts: ["report"],
    });

    expect(result.didSendViaMessagingTool).toBe(true);
    expect(result.messagingToolSentTargets).toEqual([sentTarget]);
    expect(result.messagingToolSentTexts).toEqual(["report"]);
  });

  it("reports no send when the blocked attempt sent nothing", () => {
    const result = buildBlocked();

    expect(result.didSendViaMessagingTool).toBeFalsy();
    expect(result.messagingToolSentTargets ?? []).toEqual([]);
  });
});
