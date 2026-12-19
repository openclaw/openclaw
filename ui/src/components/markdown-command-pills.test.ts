import { afterEach, describe, expect, it } from "vitest";
import type { AgentReference } from "../lib/chat/agent-references.ts";
import type { SlashCommandDef } from "../lib/chat/commands.ts";
import { transcriptSkillReferences } from "../lib/chat/skill-references.ts";
import { commandGlyphMask } from "./command-glyph.ts";
import { htmlFragment } from "./markdown.test-support.ts";
import { toSanitizedMarkdownHtml } from "./markdown.ts";

const commands: SlashCommandDef[] = [
  {
    key: "review-pr",
    name: "review-pr",
    description: "Review PR",
    source: "skill",
    skillReferenceable: true,
    skillDisplayName: "Review PR",
  },
  { key: "steer", name: "steer", description: "Steer", source: "native", icon: "send" },
  { key: "status", name: "status", description: "Status", source: "native" },
];

describe("sent command pills use the slash menu glyph", () => {
  afterEach(() => document.getElementById("openclaw-command-glyphs")?.remove());
  const pill = (input: string) =>
    htmlFragment(
      toSanitizedMarkdownHtml(input, {
        skillReferences: transcriptSkillReferences(input, commands),
      }),
    ).querySelector(".chat-skill-reference");

  it.each([
    ["/steer nudge it", "send"],
    ["/status", "terminal"],
    ["/review-pr now", "sparkles"],
    ["Use $review-pr", "sparkles"],
  ])("%j carries data-skill-icon=%s through the sanitizer", (input, icon) => {
    expect(pill(input)?.getAttribute("data-skill-icon")).toBe(icon);
  });

  it("installs one document rule per glyph with the menu row's mask", () => {
    pill("/steer rule one");
    pill("/steer rule two");
    const rules = document.getElementById("openclaw-command-glyphs")?.textContent ?? "";
    expect(rules.match(/data-skill-icon="send"/g)).toHaveLength(1);
    expect(rules).toContain(commandGlyphMask("send"));
  });
});

describe("leading @plugin pills in sent user messages", () => {
  const render = (input: string, agentMentions: readonly AgentReference[] = []) =>
    htmlFragment(toSanitizedMarkdownHtml(input, { pluginReferences: true, agentMentions }));

  it("renders the plugin prompt slot token as a plugin reference and keeps the rest", () => {
    const fragment = render("@workboard list my cards");
    const node = fragment.querySelector("openclaw-plugin-reference");
    expect(node?.getAttribute("plugin-id")).toBe("workboard");
    expect(node?.textContent).toBe("@workboard");
    expect(fragment.textContent?.trim()).toBe("@workboard list my cards");
  });

  it.each([
    ["mid-sentence", "ask @workboard later"],
    ["no trailing whitespace", "@workboard"],
    ["an email", "me@workboard.dev please"],
    ["inline code", "`@workboard list`"],
  ])("leaves %s plain", (_case, input) => {
    expect(render(input).querySelector("openclaw-plugin-reference")).toBeNull();
  });

  it("yields the start to a sent agent span (the wire's agent mention wins)", () => {
    const fragment = render("@codex fix it", [{ agentId: "codex", start: 0, end: 6 }]);
    expect(fragment.querySelector("openclaw-plugin-reference")).toBeNull();
    expect(fragment.querySelector("openclaw-agent-reference")?.getAttribute("agent-id")).toBe(
      "codex",
    );
  });

  it("is off unless the bubble opts in (assistant text never pills)", () => {
    expect(
      htmlFragment(toSanitizedMarkdownHtml("@workboard list")).querySelector(
        "openclaw-plugin-reference",
      ),
    ).toBeNull();
  });
});
