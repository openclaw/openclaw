import { describe, expect, it } from "vitest";
import { normalizeMarkdownRenderOptions } from "./markdown-render-options.ts";
import type { MarkdownRenderOptions } from "./markdown-render-options.ts";
import { htmlFragment } from "./markdown.test-support.ts";
import { markdownRenderKey, toSanitizedMarkdownHtml } from "./markdown.ts";

const pluginReferences = [
  { id: "canvas", name: "Canvas", hasIcon: true },
  { id: "calendar-plus", name: "Calendar Plus", hasIcon: false },
];
const render = (input: string, options: MarkdownRenderOptions = { pluginReferences }) =>
  htmlFragment(toSanitizedMarkdownHtml(input, options));
const pills = (fragment: HTMLElement) => [
  ...fragment.querySelectorAll("openclaw-plugin-reference"),
];

describe("leading plugin references", () => {
  it("renders a pill for a known leading @id and keeps the rest as text", () => {
    const fragment = render("@canvas sketch a logo");
    const [pill] = pills(fragment);
    expect(pills(fragment)).toHaveLength(1);
    expect(pill?.getAttribute("data-plugin-id")).toBe("canvas");
    expect(pill?.getAttribute("data-plugin-name")).toBe("Canvas");
    expect(pill?.getAttribute("data-plugin-has-icon")).toBe("true");
    expect(pill?.textContent).toBe("@canvas");
    expect(fragment.textContent?.trim()).toBe("@canvas sketch a logo");
  });

  it("renders a pill when the id is the whole message and carries hasIcon=false", () => {
    const fragment = render("@calendar-plus");
    expect(pills(fragment)[0]?.getAttribute("data-plugin-has-icon")).toBe("false");
    expect(fragment.textContent?.trim()).toBe("@calendar-plus");
  });

  it("accepts plain string references", () => {
    const fragment = render("@canvas hi", { pluginReferences: ["canvas"] });
    expect(pills(fragment)[0]?.getAttribute("data-plugin-name")).toBe("canvas");
    expect(pills(fragment)[0]?.hasAttribute("data-plugin-has-icon")).toBe(false);
  });

  it.each([
    ["mid-sentence", "please ask @canvas to draw"],
    ["an unknown id", "@unknown draw"],
    ["a longer id sharing the prefix", "@canvas-pro draw"],
    ["a trailing punctuation id", "@canvas, draw"],
    ["the second paragraph", "hello\n\n@canvas draw"],
    ["the second line", "hello\n@canvas draw"],
    ["inline code", "`@canvas` draw"],
    ["a fenced block", "```\n@canvas draw\n```"],
    ["an indented code block", "    @canvas draw"],
    ["a quote", "> @canvas draw"],
    ["a list item", "- @canvas draw"],
    ["an escaped mention", "\\@canvas draw"],
    ["an email", "me@canvas.test"],
    ["emphasis around it", "**@canvas** draw"],
  ])("does not render a pill for %s", (_label, input) => {
    expect(pills(render(input))).toHaveLength(0);
  });

  it("renders no pill without references or for an empty list", () => {
    expect(pills(render("@canvas hi", {}))).toHaveLength(0);
    expect(pills(render("@canvas hi", { pluginReferences: [] }))).toHaveLength(0);
  });

  it("leaves a leading human mention to the person pill", () => {
    const source = "@canvas hi";
    const fragment = render(source, {
      pluginReferences,
      humanMentions: [{ profileId: "profile-canvas", start: 0, end: 7 }],
    });
    expect(pills(fragment)).toHaveLength(0);
    expect(fragment.querySelectorAll("openclaw-person-reference")).toHaveLength(1);
  });

  it("escapes a hostile id and name instead of injecting markup", () => {
    const hostile = { id: "evil", name: '"><img src=x onerror=alert(1)>' };
    const fragment = render("@evil go", { pluginReferences: [hostile] });
    expect(fragment.querySelector("img")).toBeNull();
    expect(pills(fragment)[0]?.getAttribute("data-plugin-name")).toBe(hostile.name);
  });

  it("changes the render key when the references change", () => {
    const key = (options: MarkdownRenderOptions) =>
      markdownRenderKey(normalizeMarkdownRenderOptions(options));
    expect(key({ pluginReferences })).not.toBe(key({}));
    expect(key({ pluginReferences })).not.toBe(key({ pluginReferences: [pluginReferences[0]!] }));
    expect(key({ pluginReferences })).toBe(key({ pluginReferences: [...pluginReferences] }));
  });
});

describe("sanitizer", () => {
  it("keeps only the plugin reference tag and its allowed attributes", () => {
    const html = toSanitizedMarkdownHtml(
      '<openclaw-plugin-reference data-plugin-id="canvas" data-plugin-name="Canvas" onclick="alert(1)" style="color:red">@canvas</openclaw-plugin-reference><openclaw-other>x</openclaw-other>',
    );
    // Raw HTML in Markdown renders escaped, so no injected element survives.
    expect(htmlFragment(html).querySelector("openclaw-plugin-reference")).toBeNull();
    expect(htmlFragment(html).querySelector("openclaw-other")).toBeNull();
  });

  it("allows generated plugin references through with their attributes and drops others", () => {
    const fragment = render("@canvas hi");
    const [pill] = pills(fragment);
    expect(pill?.getAttributeNames().toSorted()).toEqual([
      "data-plugin-has-icon",
      "data-plugin-id",
      "data-plugin-name",
    ]);
  });
});
