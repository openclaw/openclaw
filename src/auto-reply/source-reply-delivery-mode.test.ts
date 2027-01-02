import { describe, expect, it } from "vitest";
import { buildHarnessVisibleReplyGuidance } from "./source-reply-delivery-mode.js";

describe("buildHarnessVisibleReplyGuidance", () => {
  it.each(["automatic", "message_tool_only"])(
    "uses the caller's final response when no source conversation exists (%s)",
    (sourceReplyDeliveryMode) => {
      const guidance = buildHarnessVisibleReplyGuidance({
        sourceReplyDeliveryMode,
        messageToolAvailable: true,
        currentConversation: { agentSessionKey: "agent:main:operator" },
        requireExplicitMessageTarget: false,
        messageToolFinalByDefault: false,
      });

      expect(guidance).toContain("This turn has no current conversation.");
      expect(guidance).toContain("`target` + `message`; target required this turn");
      expect(guidance).toContain(
        "including questions received during ongoing work, in your final response",
      );
      for (const unavailable of ["current source", "final=false", "A send ends this turn"]) {
        expect(guidance).not.toContain(unavailable);
      }
    },
  );

  it.each(["agent:main:main", "agent:main:dashboard:operator"])(
    "names the targetless send for durable progress and HTML in a web chat turn (%s)",
    (agentSessionKey) => {
      const guidance = buildHarnessVisibleReplyGuidance({
        sourceReplyDeliveryMode: "automatic",
        messageToolAvailable: true,
        currentConversation: { agentSessionKey, currentChannelProvider: "webchat" },
        requireExplicitMessageTarget: false,
      });

      expect(guidance).toContain("OpenClaw delivers your final response automatically");
      expect(guidance).not.toContain("target required this turn");
      expect(guidance).toContain("`send` without `target` posts to this session's chat");
      expect(guidance).toContain("`message(action=send, final=false)` without a target");
      expect(guidance).toContain("stays in chat history");
      expect(guidance).toContain("`media=<path>`");
    },
  );

  it("keeps the target requirement in a web chat turn that enforces explicit targets", () => {
    const guidance = buildHarnessVisibleReplyGuidance({
      sourceReplyDeliveryMode: "automatic",
      messageToolAvailable: true,
      currentConversation: {
        agentSessionKey: "agent:main:dashboard:operator",
        currentChannelProvider: "webchat",
      },
      requireExplicitMessageTarget: true,
    });

    expect(guidance).toContain("target required this turn");
    expect(guidance).not.toContain("without `target`");
  });

  it("promises automatic delivery to the caller only for automatic routeless turns", () => {
    expect(
      buildHarnessVisibleReplyGuidance({
        sourceReplyDeliveryMode: "automatic",
        messageToolAvailable: true,
        currentConversation: { agentSessionKey: "agent:main:operator" },
      }),
    ).toContain("OpenClaw delivers your final response automatically to the caller");
  });

  it.each(["agent:main:main", "agent:main:dashboard:operator"])(
    "does not promise delivery for a private routeless sessions_send turn (%s)",
    (agentSessionKey) => {
      for (const messageToolAvailable of [true, false]) {
        const guidance = buildHarnessVisibleReplyGuidance({
          sourceReplyDeliveryMode: "message_tool_only",
          messageToolAvailable,
          currentConversation: { agentSessionKey, currentChannelProvider: "webchat" },
        });

        expect(guidance).toContain("This turn has no current conversation.");
        expect(guidance).not.toContain("delivers your final response automatically");
        expect(guidance).toContain("Your final response is private");
        expect(guidance).toContain(
          "the workflow that started this turn decides whether the sender receives it",
        );
        expect(guidance).not.toContain("still waiting");
      }
    },
  );

  it("preserves channel-sourced reply guidance", () => {
    expect(
      buildHarnessVisibleReplyGuidance({
        sourceReplyDeliveryMode: "automatic",
        messageToolAvailable: true,
        currentConversation: { currentChannelProvider: "telegram", currentChannelId: "123" },
        requireExplicitMessageTarget: false,
      }),
    ).toBe(
      "Use `message` with `final=false` for progress. A send to this conversation (`final=true`, or omitted on a solo send) or an added reaction with `final=true` is your complete reply. Do not repeat it. Otherwise OpenClaw delivers your final response automatically.\n\n" +
        "`send`: `message`; current source is default target. Set `target` only elsewhere.\n\n" +
        "Commentary is optional progress and may be hidden. Answer user questions or status requests received during ongoing work with `message(action=send, final=false)`, then continue the task. Before finishing, deliver every still-pending answer through this turn's visible-reply route. Do not repeat answers already delivered.",
    );
  });
});
