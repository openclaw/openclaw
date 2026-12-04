import { describe, expect, it } from "vitest";
import type { SourceReplyDeliveryMode } from "../../../auto-reply/get-reply-options.types.js";
import {
  buildTurnDeliveryContextFragments,
  type TurnDeliveryFacts,
} from "./turn-delivery-context.js";

const sessionFacts: TurnDeliveryFacts = {
  // An automatic-delivery session prompt baseline (e.g. an internal webchat session).
  sessionKey: "agent:assistant:dashboard:dashboard-target",
};

function fragments(overrides: Partial<TurnDeliveryFacts>): string[] {
  return buildTurnDeliveryContextFragments({ ...sessionFacts, ...overrides }).map(
    (fragment) => fragment.text,
  );
}

function joined(overrides: Partial<TurnDeliveryFacts>): string {
  return fragments(overrides).join("\n");
}

describe("buildTurnDeliveryContextFragments message-tool capability", () => {
  it("keeps requiring message(action=send) for a message_tool_only turn when the tool is available", () => {
    const text = joined({
      sourceReplyDeliveryMode: "message_tool_only" as SourceReplyDeliveryMode,
      messageToolAvailable: true,
    });
    expect(text).toContain("final text is private");
    expect(text).toContain("MUST use `message(action=send)`");
  });

  it("does not instruct an unavailable message tool on a message_tool_only peer turn", () => {
    const text = joined({
      sourceReplyDeliveryMode: "message_tool_only" as SourceReplyDeliveryMode,
      messageToolAvailable: false,
    });
    expect(text).not.toContain("final text is private");
    expect(text).not.toContain("message(action=send)");
    expect(text).not.toContain("message tool:");
    expect(text).toContain("message tool is not available in this turn");
    expect(text).toContain("Reply normally in your final text");
    // The corrected turn must not claim automatic delivery either.
    expect(text).toContain("not delivered to the current source conversation automatically");
  });

  it("omits message-tool target and finality guidance when the tool is unavailable", () => {
    const text = joined({
      sourceReplyDeliveryMode: "message_tool_only" as SourceReplyDeliveryMode,
      requireExplicitMessageTarget: true,
      messageToolFinalByDefault: false,
      messageToolAvailable: false,
    });
    expect(text).not.toContain("target required this turn");
    expect(text).not.toContain("final=true");
  });

  it("keeps tool guidance for callers that do not report availability", () => {
    const text = joined({
      sourceReplyDeliveryMode: "message_tool_only" as SourceReplyDeliveryMode,
      requireExplicitMessageTarget: true,
      messageToolFinalByDefault: false,
    });
    expect(text).toContain("MUST use `message(action=send)`");
    expect(text).toContain("target required this turn");
    expect(text).toContain("final=true");
  });
});
