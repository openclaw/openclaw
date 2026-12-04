import { describe, expect, it } from "vitest";
import { buildEmbeddedRunBlockedResult } from "./blocked-run-result.js";
import type { EmbeddedRunAttemptResult } from "./types.js";

const sentTarget = { tool: "message", provider: "discord", to: "channel:1" };

function blockedAttempt(overrides: Partial<EmbeddedRunAttemptResult>) {
  return {
    systemPromptReport: undefined,
    agentTerminal: undefined,
    terminal: { kind: "ok" },
    didSendViaMessagingTool: false,
    messagingToolSentTargets: [],
    messagingToolSentTexts: [],
    messagingToolSentMediaUrls: [],
    ...overrides,
  } as unknown as Parameters<typeof buildEmbeddedRunBlockedResult>[0]["attempt"];
}

function buildBlocked(attempt: ReturnType<typeof blockedAttempt>) {
  return buildEmbeddedRunBlockedResult({
    text: "Context overflow",
    errorKind: "context_overflow",
    errorMessage: "prompt too large",
    durationMs: 1,
    agentMeta: {} as never,
    attempt,
    replayInvalid: false,
  });
}

describe("buildEmbeddedRunBlockedResult", () => {
  it("keeps the message-tool send evidence of the attempt that was blocked", () => {
    const result = buildBlocked(
      blockedAttempt({
        didSendViaMessagingTool: true,
        messagingToolSentTargets: [sentTarget],
        messagingToolSentTexts: ["report"],
      }),
    );

    expect(result.didSendViaMessagingTool).toBe(true);
    expect(result.messagingToolSentTargets).toEqual([sentTarget]);
    expect(result.messagingToolSentTexts).toEqual(["report"]);
  });

  it("reports no send when the blocked attempt sent nothing", () => {
    const result = buildBlocked(blockedAttempt({}));

    expect(result.didSendViaMessagingTool).toBeFalsy();
    expect(result.messagingToolSentTargets ?? []).toEqual([]);
  });
});
