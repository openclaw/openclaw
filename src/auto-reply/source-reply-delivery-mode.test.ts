import { describe, expect, it } from "vitest";
import { buildHarnessVisibleReplyGuidance } from "./source-reply-delivery-mode.js";

describe("buildHarnessVisibleReplyGuidance", () => {
  it.each([
    ["automatic", true],
    ["message_tool_only", true],
    ["message_tool_only", false],
  ] as const)(
    "puts the result in the final response without an implicit destination (%s, tool=%s)",
    (sourceReplyDeliveryMode, messageToolAvailable) => {
      const guidance = buildHarnessVisibleReplyGuidance({
        sourceReplyDeliveryMode,
        messageToolAvailable,
        currentConversation: { agentSessionKey: "agent:main:operator" },
        requireExplicitMessageTarget: false,
        messageToolFinalByDefault: false,
      });

      expect(
        guidance.startsWith("Put the result and all pending answers in your final response."),
      ).toBe(true);
      expect(guidance).not.toMatch(/conversation|workflow|automatic|commentary|progress_card/i);
      if (messageToolAvailable) {
        expect(guidance).toContain("If you need to send a separate message, specify its `target`.");
        expect(guidance).toContain("omitting `final` means `final=false`");
      } else {
        expect(guidance).toBe("Put the result and all pending answers in your final response.");
      }
    },
  );

  const channel = { currentChannelProvider: "telegram", currentMessagingTarget: "123" };

  it.each([
    ["automatic", false, undefined],
    ["message_tool_only", true, false],
    ["message_tool_only", undefined, true],
  ] as const)(
    "uses the resolved chat delivery and target policy (%s, explicit=%s)",
    (mode, required, final) => {
      const guidance = buildHarnessVisibleReplyGuidance({
        sourceReplyDeliveryMode: mode,
        messageToolAvailable: true,
        currentConversation: channel,
        requireExplicitMessageTarget: required,
        messageToolFinalByDefault: final,
      });

      expect(guidance).toContain(
        mode === "automatic"
          ? "OpenClaw delivers your final response automatically unless you have already completed the reply"
          : "You MUST use `message(action=send)` for visible text replies here.",
      );
      expect(guidance).toContain(
        "`message(action=send, final=false)` for chat updates and mid-task answers, then continue working.",
      );
      expect(guidance).toContain("Do not rely on intermediate narration being delivered.");
      expect(guidance).toContain(
        "Finish work and include all pending answers in the completed reply.",
      );
      expect(guidance).toContain(
        "Do not expect another model step after confirmed final delivery.",
      );
      expect(guidance).toContain("You MUST NOT repeat a reply already delivered here.");
      expect(guidance).toContain(
        "If reactions are permitted, adding a reaction to the current message with `final=true`",
      );
      expect(guidance.includes("Omit `target` to send here")).toBe(required === false);
      expect(guidance.includes("Specify `target` on every send this turn")).toBe(required === true);
      expect(guidance.includes("or omit it")).toBe(final !== false);
      expect(guidance.includes("omitting `final` means `final=false`")).toBe(final === false);
      expect(guidance).not.toMatch(/commentary|progress_card|for progress/i);
    },
  );

  it.each(["automatic", "message_tool_only"])(
    "omits unavailable tool instructions in %s mode",
    (mode) => {
      const guidance = buildHarnessVisibleReplyGuidance({
        sourceReplyDeliveryMode: mode,
        messageToolAvailable: false,
        currentConversation: channel,
        requireExplicitMessageTarget: true,
        messageToolFinalByDefault: false,
      });
      expect(guidance).toContain("Put the result and all pending answers in your final response.");
      expect(guidance).toContain(
        mode === "automatic"
          ? "OpenClaw sends your final response here automatically."
          : "no reply can be sent here on this turn.",
      );
      expect(guidance).not.toMatch(/message\(action=send|target|final=false|reaction|narration/i);
    },
  );
});
