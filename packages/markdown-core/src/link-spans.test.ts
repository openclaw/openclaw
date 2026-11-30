import { expect, it } from "vitest";
import { findMarkdownLinkSourceSpans } from "./link-spans.js";

it("returns exact citation spans without claiming adjacent pasted text", () => {
  const seed = 0x81d00a3d;
  let state = seed;
  const citations = [
    ["[![Diagram](diagram.png)][guide]", "![Diagram][guide]"],
    ["[GUIDE][]", "![Guide][]"],
    ["[GUIDE]", "![Guide]"],
  ] as const;

  for (const [citation, image] of citations) {
    for (const newline of ["\n", "\r\n"]) {
      for (const definitionFirst of [true, false]) {
        state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
        const prefix = `${state >>> 31 ? "> " : ""}${(state >>> 30) % 2 ? "🔎 " : ""}See `;
        const body = [
          { text: prefix },
          { text: citation, ownsSpan: true },
          { text: " and " },
          { text: image, ownsSpan: true },
          { text: " near [unlisted]. Read https://example.test/pasted" },
        ];
        const definition = {
          text: '[guide]: https://example.test/source "Reading guide"',
          ownsSpan: true,
        };
        const gap = { text: newline.repeat(2) };
        const parts: Array<{ text: string; ownsSpan?: boolean }> = definitionFirst
          ? [definition, gap, ...body]
          : [...body, gap, definition];
        let markdown = "";
        const expected: Array<[number, number]> = [];
        for (const { text, ownsSpan } of parts) {
          const start = markdown.length;
          markdown += text;
          if (ownsSpan) {
            expected.push([start, markdown.length]);
          }
        }
        expect(
          findMarkdownLinkSourceSpans(markdown),
          `seed=${seed.toString(16)}: ${JSON.stringify(markdown)}`,
        ).toEqual(expected);
      }
    }
  }
});
