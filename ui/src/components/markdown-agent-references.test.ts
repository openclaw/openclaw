import { describe, expect, it } from "vitest";
import type { AgentReference } from "../lib/chat/agent-references.ts";
import { prepareChatMessageRender } from "../lib/chat/message-display.ts";
import { normalizeMarkdownRenderOptions } from "./markdown-render-options.ts";
import { markdownVisibleTexts } from "./markdown-visible-text.ts";
import { htmlFragment } from "./markdown.test-support.ts";
import { markdownRenderKey, toSanitizedMarkdownHtml } from "./markdown.ts";

const span = (text: string, agentId: string, nth = 0): AgentReference => {
  const token = `@${agentId}`;
  let start = -1;
  for (let found = 0; found <= nth; found++) {
    start = text.indexOf(token, start + 1);
  }
  return { agentId, start, end: start + token.length };
};
const render = (text: string, agentMentions: readonly AgentReference[], humanMentions = []) =>
  htmlFragment(toSanitizedMarkdownHtml(text, { agentMentions, humanMentions }));
const pills = (text: string, agentMentions: readonly AgentReference[]) =>
  [...render(text, agentMentions).querySelectorAll("openclaw-agent-reference")].map((node) => [
    node.getAttribute("agent-id"),
    node.textContent,
  ]);

describe("agent references in the transcript", () => {
  it("renders structured spans at any position, including several in one message", () => {
    const text = "@designer more purple icon for @scyphazoan";
    expect(pills(text, [span(text, "designer"), span(text, "scyphazoan")])).toEqual([
      ["designer", "@designer"],
      ["scyphazoan", "@scyphazoan"],
    ]);
    const middle = "Ask @designer to redo it";
    expect(pills(middle, [span(middle, "designer")])).toEqual([["designer", "@designer"]]);
  });

  it("pills only the structured occurrence, never other text that looks the same", () => {
    const text = "@designer and again @designer, plus `@designer` and > @designer";
    expect(pills(text, [span(text, "designer", 1)])).toEqual([["designer", "@designer"]]);
    const html = render(text, [span(text, "designer", 1)]).innerHTML;
    expect(html.match(/openclaw-agent-reference/gu)).toHaveLength(2);
    // Quoted and code occurrences keep their literal text.
    expect(render(text, [span(text, "designer", 1)]).textContent?.trimEnd()).toBe(
      "@designer and again @designer, plus @designer and > @designer",
    );
  });

  it("keeps a span inside code, a fence or a link literal", () => {
    for (const text of [
      "run `@designer` now",
      "```\n@designer\n```",
      "[@designer](https://example.com/x) hi",
    ]) {
      expect(pills(text, [span(text, "designer")])).toEqual([]);
      expect(render(text, [span(text, "designer")]).textContent).toContain("@designer");
    }
  });

  it("ignores spans that no longer read as the submitted token", () => {
    const text = "@designer hello";
    expect(pills(text, [{ agentId: "designer", start: 1, end: 10 }])).toEqual([]);
    expect(pills(text, [{ agentId: "scyphazoan", start: 0, end: 9 }])).toEqual([]);
    expect(pills("no mention", [{ agentId: "designer", start: 0, end: 9 }])).toEqual([]);
    expect(pills(text, [])).toEqual([]);
  });

  it("lets a person selection keep its text when a span overlaps it", () => {
    const text = "@designer hi";
    const html = render(text, [span(text, "designer")], [
      { profileId: "profile-1", start: 0, end: 9 },
    ] as never);
    expect(html.querySelectorAll("openclaw-agent-reference")).toHaveLength(0);
    expect(html.querySelectorAll("openclaw-person-reference")).toHaveLength(1);
  });

  it("renders person and agent selections side by side", () => {
    const text = "@Ada ask @designer";
    const html = render(text, [span(text, "designer")], [
      { profileId: "profile-ada", start: 0, end: 4 },
    ] as never);
    expect(html.querySelectorAll("openclaw-person-reference")).toHaveLength(1);
    expect(html.querySelectorAll("openclaw-agent-reference")).toHaveLength(1);
    expect(html.textContent?.trimEnd()).toBe(text);
  });

  it("keeps only the allowlisted tag and attributes", () => {
    const html = htmlFragment(
      toSanitizedMarkdownHtml(
        '<openclaw-agent-reference agent-id="x" onclick="alert(1)" data-evil="1">@x</openclaw-agent-reference>',
      ),
    );
    // Raw HTML in a message never reaches the DOM; only a rule-rendered pill does.
    expect(html.querySelector("[onclick]")).toBeNull();
    expect(html.querySelector("[data-evil]")).toBeNull();
    const text = "@designer";
    const safe = render(text, [span(text, "designer")]).querySelector("openclaw-agent-reference")!;
    expect([...safe.attributes].map((attribute) => attribute.name).toSorted()).toEqual([
      "agent-id",
      "label",
    ]);
    expect(safe.getAttribute("label")).toBe("@designer");
  });

  it("re-renders when the agent spans change", () => {
    const text = "@designer hi";
    const keyOf = (agentMentions: readonly AgentReference[]) => {
      const options = normalizeMarkdownRenderOptions({ agentMentions });
      return markdownRenderKey(options);
    };
    // The cache key carries the masked token list, so identical text with and without a
    // span must never share cached HTML.
    const withSpan = toSanitizedMarkdownHtml(text, { agentMentions: [span(text, "designer")] });
    const without = toSanitizedMarkdownHtml(text, { agentMentions: [] });
    expect(withSpan).toContain("openclaw-agent-reference");
    expect(without).not.toContain("openclaw-agent-reference");
    expect(keyOf([span(text, "designer")])).toBeTypeOf("string");
  });

  it("reads an agent as its name text, like a person, in visible text for search", () => {
    const text = "ask @designer now";
    const prepared = { displayMarkdown: text, agentMentions: [span(text, "designer")] };
    const { texts } = markdownVisibleTexts({}, text, { prepared: prepared as never });
    // The pill shows the name beside an avatar; the leading @ is not displayed.
    expect(texts[0]?.trimEnd()).toBe("ask designer now");
  });
});

describe("prepareChatMessageRender agent mentions", () => {
  const message = (role: string, agentMentions: unknown, content = "ask @designer now") => ({
    role,
    content,
    __openclaw: { agentMentions },
  });
  const spans = [{ agentId: "designer", start: 4, end: 13 }];

  it("reads persisted spans of a user turn", () => {
    expect(prepareChatMessageRender(message("user", spans)).agentMentions).toEqual(spans);
  });

  it.each([
    ["an assistant turn", message("assistant", spans)],
    ["spans that no longer match the text", message("user", [{ ...spans[0], start: 5 }])],
    ["a message without metadata", { role: "user", content: "ask @designer now" }],
    ["malformed metadata", message("user", "designer")],
    [
      "too many spans",
      message(
        "user",
        Array.from({ length: 5 }, () => spans[0]),
      ),
    ],
  ])("ignores %s", (_name, value) => {
    expect(prepareChatMessageRender(value).agentMentions).toBeUndefined();
  });
});
