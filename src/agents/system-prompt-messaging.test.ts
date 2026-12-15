import { describe, expect, it } from "vitest";
import { buildAgentSystemPrompt } from "./system-prompt.js";

describe("system prompt messaging routing", () => {
  it.each(["full", "minimal"] as const)(
    "explains group handoff only with both tools in %s mode",
    (promptMode) => {
      const render = (toolNames: string[]) =>
        buildAgentSystemPrompt({
          workspaceDir: "/tmp/openclaw",
          promptMode,
          toolNames,
          sourceReplyDeliveryMode: "message_tool_only",
        });
      const prompt = render(["message", "sessions_send"]);
      expect(prompt).toContain('message(action="send", channel, target, message, run=true)');
      expect(prompt).toContain("answer there");
      expect(prompt).toContain("delivered or uncertain");
      expect(render(["message"])).not.toContain("run=true");
      expect(render(["sessions_send"])).not.toContain("run=true");
    },
  );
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
});
