import { splitSystemPromptRelocatableBoundary } from "@openclaw/ai/internal/shared";
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it } from "vitest";
import { buildAgentSystemPrompt } from "./system-prompt.js";

describe("system prompt messaging routing", () => {
  it("routes local HTML publication through the available current-conversation message tool", () => {
    const prompt = (channel: string, toolNames: string[]) =>
      buildAgentSystemPrompt({
        workspaceDir: "/tmp/openclaw",
        toolNames,
        sourceReplyDeliveryMode: "automatic",
        runtimeInfo: { channel },
      });
    const htmlAttachment = /local HTML report[^\n]*`message\(action=send, media=<path>\)`/i;
    const webchat = prompt("webchat", ["message"]);
    expect(webchat).toMatch(htmlAttachment);
    expect(webchat).not.toMatch(/reply [^\n]*not through `message`/);
    expect(prompt("webchat", ["read"])).not.toMatch(htmlAttachment);
    expect(prompt("telegram", ["message"])).not.toMatch(htmlAttachment);
  });

  it.each(["full", "minimal"] as const)(
    "keeps messaging routing and terminal reactions in %s prompts",
    (promptMode) => {
      const prompt = buildAgentSystemPrompt({
        workspaceDir: "/tmp/openclaw",
        promptMode,
        sourceReplyDeliveryMode: "message_tool_only",
        toolNames: ["exec", "message"],
        runtimeInfo: { channel: "discord" },
      });

      expect(prompt).toContain(
        "External services (e.g. email) may use authorized CLI/API under normal approvals.",
      );
      expect(prompt).toContain("`message(action=react, final=true)`");
      expect(prompt).not.toContain("Provider messaging: never exec/curl");
      expect(prompt).not.toContain("NO_REPLY");
      expect(prompt).not.toContain("user explicitly requests only a reaction");
    },
  );
  it.each([
    { channel: "telegram", chatType: "direct", mode: "automatic", silent: true },
    { channel: "discord", chatType: "group", mode: "automatic", silent: true },
    { channel: "telegram", chatType: "direct", mode: "message_tool_only", silent: false },
    { channel: "webchat", chatType: "direct", mode: "automatic", silent: false },
  ] as const)("keeps explicit silence guidance scoped to $channel/$mode", (testCase) => {
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/openclaw",
      sourceReplyDeliveryMode: testCase.mode,
      toolNames: ["message"],
      runtimeInfo: { channel: testCase.channel, chatType: testCase.chatType },
    });
    expect(prompt.includes("## Silent Replies")).toBe(testCase.silent);
    expect(prompt.includes("Only a reply that is entirely NO_REPLY is silent")).toBe(
      testCase.silent,
    );
  });

  it.each(["webchat", "discord", "telegram"])(
    "does not invent button configuration for %s",
    (channel) => {
      const hint = "Channel-owned button guidance.";
      const prompt = buildAgentSystemPrompt({
        workspaceDir: "/tmp/openclaw",
        toolNames: ["message"],
        runtimeInfo: { channel },
        messageToolHints: [hint],
      });
      expect(prompt).not.toContain(".capabilities.inlineButtons=");
      expect(prompt).toContain(hint);
    },
  );

  it("omits silence guidance for a private completion on an external channel", () => {
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/openclaw",
      silentReplyPromptMode: "none",
      toolNames: ["message"],
      runtimeInfo: { channel: "telegram" },
    });
    expect(prompt).not.toContain("NO_REPLY");
    expect(prompt).not.toContain("## Silent Replies");
  });

  it("confines silence guidance to the relocatable runtime facts when requested", () => {
    const split = (silentReplyPromptMode: "generic" | "none", toolNames = ["message"]) =>
      expectDefined(
        splitSystemPromptRelocatableBoundary(
          buildAgentSystemPrompt({
            workspaceDir: "/tmp/openclaw",
            silentReplyPromptMode,
            silentRepliesInRuntimeFacts: true,
            toolNames,
            runtimeInfo: { channel: "telegram", chatType: "direct" },
          }),
        ),
        "relocatable runtime facts",
      );
    const generic = split("generic");
    const none = split("none");
    const messagingLines = (silentReplyPromptMode: "generic" | "none") =>
      buildAgentSystemPrompt({
        workspaceDir: "/tmp/openclaw",
        silentReplyPromptMode,
        toolNames: ["message"],
        runtimeInfo: { channel: "telegram", chatType: "direct" },
      }).split("\n");

    expect(generic.remainingPrompt).toBe(none.remainingPrompt);
    expect(generic.remainingPrompt).not.toContain("NO_REPLY");
    expect(none.relocatable).not.toContain("NO_REPLY");
    expect(generic.relocatable).toContain("## Silent Replies");
    for (const [mode, facts] of [
      ["generic", generic.relocatable],
      ["none", none.relocatable],
    ] as const) {
      const inPlace = messagingLines(mode).filter((line) =>
        /completion event|After a visible/u.test(line),
      );
      expect(inPlace).toHaveLength(mode === "generic" ? 2 : 1);
      for (const line of inPlace) {
        expect(facts.split("\n")).toContain(line);
        expect(generic.remainingPrompt).not.toContain(line);
      }
    }
    expect(split("generic", ["read"]).relocatable).not.toContain("message(send)");
  });
});
