import { expect, it, vi } from "vitest";
import { MarkdownDomReconciler } from "../lib/markdown-dom-reconciler.ts";
import { toStreamingMarkdownDomParts } from "./markdown-live.ts";
import { toStreamingMarkdownParts } from "./markdown.test-support.ts";
import * as renderer from "./markdown.ts";

it.each([
  ["list", "", "- A **short** item with a [link](https://example.org)\n", "- next **item**"],
  [
    "table",
    "| Name | Value |\n|---|---|\n",
    "| **Test** | [item](https://example.org) |\n",
    "| next | **item** |",
  ],
])("does not reformat the entire growing %s", (key, header, row, addition) => {
  const initial = header + row.repeat(100);
  const expected = toStreamingMarkdownParts(initial + addition);
  toStreamingMarkdownParts(initial.trimEnd(), {}, key);
  const format = vi.spyOn(renderer, "renderSanitizedMarkdown");
  try {
    expect(toStreamingMarkdownParts(initial + addition, {}, key)).toEqual(expected);
    const work = format.mock.calls.reduce((sum, [source]) => sum + source.length, 0);
    expect(work).toBeGreaterThan(0);
    expect(work).toBeLessThan(initial.length / 4);
    format.mockClear();
    expect(toStreamingMarkdownParts(initial + addition, {}, key)).toEqual(expected);
    expect(format).not.toHaveBeenCalled();
  } finally {
    format.mockRestore();
  }
});

it.each([
  [
    "li",
    "- A **long** list item with [link](https://example.org)\n".repeat(30),
    ["- last", " **bold", "**", "\n- more", "\n  - nested"],
  ],
  [
    "tr",
    "| Name | Value |\n|:---|---:|\n" +
      "| **long** value | [link](https://example.org) |\n".repeat(30),
    ["| last", " | **bold", "** |", "\n| more | 1 |", "\n\nAfter"],
  ],
])(
  "keeps earlier %s nodes while split rows and a new block match full renders",
  (tag, seed, parts) => {
    const host = document.createElement("div");
    const live = new MarkdownDomReconciler(host);
    const expected = document.createElement("div");
    const full = new MarkdownDomReconciler(expected);
    const options = { tableInteractions: "enabled" } as const;
    let source = seed.trimEnd();
    const update = () => {
      live.update(tag, source, toStreamingMarkdownDomParts(source, options, tag));
      full.update(tag, source, toStreamingMarkdownDomParts(source, options));
      expect(host.innerHTML).toBe(expected.innerHTML);
    };
    update();
    const first = host.querySelector(tag);
    expect(first).not.toBeNull();
    source += "\n";
    for (const piece of parts) {
      source += piece;
      update();
      expect(host.querySelector(tag)).toBe(first);
    }
    live.dispose();
    full.dispose();
  },
);

it("recovers when a formatted update never reached the DOM", () => {
  const host = document.createElement("div");
  const live = new MarkdownDomReconciler(host);
  const seed = "- Ordinary **item** with text\n".repeat(60);
  const key = "skipped";
  live.update(key, seed.trimEnd(), toStreamingMarkdownDomParts(seed.trimEnd(), {}, key));
  toStreamingMarkdownDomParts(seed + "- missing", {}, key);
  const source = seed + "- missing\n- visible";
  live.update(key, source, toStreamingMarkdownDomParts(source, {}, key));
  expect(host.querySelectorAll("li")).toHaveLength(62);
  expect(host.textContent).toContain("missing");
  live.dispose();
});

it("recomputes earlier labels, edits and link options", () => {
  const seed = "- /tmp/x/index.ts\n" + "- A [link](https://example.org)\n".repeat(50);
  const key = "labels";
  for (const [input, options] of [
    [seed.trimEnd(), { fileLinks: true }],
    [seed + "- /tmp/y/index.ts", { fileLinks: true }],
    [seed.replace("A ", "Edited ") + "- final", { linkFavicons: true }],
  ] as const) {
    expect(toStreamingMarkdownParts(input, options, key)).toEqual(
      toStreamingMarkdownParts(input, options),
    );
  }
});
