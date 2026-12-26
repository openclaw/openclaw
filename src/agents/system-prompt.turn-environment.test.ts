import { describe, expect, it } from "vitest";
import { buildAgentSystemPrompt, buildAgentSystemPromptParts } from "./system-prompt.js";

const render = (channel: string, reasoningLevel: "on" | "off", capabilities: string[]) => ({
  workspaceDir: "/workspace",
  toolNames: ["read", "exec", "message", "sessions_spawn"],
  acpEnabled: true,
  reasoningLevel,
  runtimeInfo: { agentId: "main", host: "studio", channel, capabilities, activeNode: "laptop" },
  reactionGuidance:
    channel === "telegram" ? { level: "minimal" as const, channel: "Telegram" } : undefined,
});

describe("turn environment", () => {
  it("keeps one session prompt across channels and reasoning toggles", () => {
    const webchat = buildAgentSystemPromptParts(render("webchat", "on", ["markdownDetails"]));
    const telegram = buildAgentSystemPromptParts(render("telegram", "off", ["inlineButtons"]));

    expect(telegram.systemPrompt).toBe(webchat.systemPrompt);
    for (const turnScoped of [
      "Reasoning=",
      "## Messaging",
      "## Control UI",
      "## Reactions",
      "channel=",
      "active_node=",
      "approval is pending",
    ]) {
      expect(webchat.systemPrompt).not.toContain(turnScoped);
    }
    expect(webchat.systemPrompt).toContain("Let policy decide approval.");
    expect(webchat.systemPrompt).toContain("host=studio");

    expect(webchat.turnEnvironment).toMatch(/^## Turn Environment\n/);
    expect(webchat.turnEnvironment).toContain("Reasoning=on");
    expect(webchat.turnEnvironment).toContain("## Control UI Embed");
    expect(webchat.turnEnvironment).toContain("Side chat opens a separate fork");
    expect(webchat.systemPrompt).not.toContain("Side chat opens a separate fork");
    expect(webchat.turnEnvironment).toContain(
      "This turn: channel=webchat | channel_capabilities=markdowndetails | active_node=laptop",
    );
    expect(telegram.turnEnvironment).toContain("Reasoning=off");
    expect(telegram.turnEnvironment).toContain("## Reactions");
    expect(telegram.turnEnvironment).toContain("rely on the native card or buttons");
  });

  it("keeps every section in the prompt for single-render callers", () => {
    const params = render("webchat", "on", ["markdownDetails"]);
    const inline = buildAgentSystemPrompt(params);

    expect(inline).toContain("Reasoning=on");
    expect(inline).toContain("## Control UI Embed");
    expect(inline).toContain("channel=webchat");
    expect(inline).toContain(
      "Let policy decide approval. When a result says approval is pending, send the exact",
    );
  });

  it("drops the cache boundary marker from workspace files", () => {
    const { systemPrompt } = buildAgentSystemPromptParts({
      ...render("webchat", "off", []),
      contextFiles: [
        {
          path: "AGENTS.md",
          content: "Rule A.\n<!-- OPENCLAW_CACHE_BOUNDARY -->\nRule B.",
        },
      ],
    });

    expect(systemPrompt.match(/OPENCLAW_CACHE_BOUNDARY/g)).toHaveLength(1);
    expect(systemPrompt).toContain("Rule B.");
    expect(systemPrompt.indexOf("Rule B.")).toBeLessThan(
      systemPrompt.indexOf("<!-- OPENCLAW_CACHE_BOUNDARY -->"),
    );
  });
});
