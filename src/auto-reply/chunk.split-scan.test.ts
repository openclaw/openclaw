import { expect, it, vi } from "vitest";
import * as splitSpans from "../../packages/markdown-core/src/split-spans.js";
import * as codeRegions from "../shared/text/code-regions.js";
import { chunkMarkdownTextWithMode } from "./chunk.js";

it("scans an oversized list item with a nested fence once in newline mode", () => {
  using nestedScans = vi.spyOn(splitSpans, "findNestedMarkdownSplitSpans");
  using splitScans = vi.spyOn(splitSpans, "findMarkdownSplitSpans");
  using codeScans = vi.spyOn(codeRegions, "findCodeRegions");
  const text = `- Run:\n\n  \`\`\`sh\n  ${"x".repeat(4_100)}\n  \`\`\``;

  expect(chunkMarkdownTextWithMode(text, 4_000, "newline")).toEqual([
    "- Run:",
    `\`\`\`sh\n${"x".repeat(3_990)}\n\`\`\``,
    `\`\`\`sh\n${"x".repeat(110)}\n\`\`\``,
  ]);
  expect(nestedScans).toHaveBeenCalledTimes(1);
  expect(splitScans).not.toHaveBeenCalled();
  expect(codeScans).not.toHaveBeenCalled();
});

it("reads each link and list item a fixed number of times in newline mode", () => {
  const { findNestedMarkdownSplitSpans } = splitSpans;
  using nestedScans = vi.spyOn(splitSpans, "findNestedMarkdownSplitSpans");
  const countReads = (count: number): number => {
    let reads = 0;
    const track = <T extends object>(spans: T[]): T[] =>
      spans.map(
        (span) =>
          new Proxy(span, {
            get(target, key) {
              reads += 1;
              return Reflect.get(target, key);
            },
          }),
      );
    nestedScans.mockImplementationOnce((source) => {
      const spans = findNestedMarkdownSplitSpans(source);
      return spans && { ...spans, links: track(spans.links), listItems: track(spans.listItems) };
    });
    const step = `- ${"x".repeat(60)} [docs](https://docs.test)`;
    const text = `${`${step}\n\n`.repeat(count)}- Run:\n\n  \`\`\`sh\n  go\n  \`\`\``;

    expect(chunkMarkdownTextWithMode(text, 80, "newline")).toEqual([
      ...Array.from({ length: count }, () => [
        `- ${"x".repeat(60)}`,
        "[docs](https://docs.test)",
      ]).flat(),
      "- Run:\n\n  ```sh\n  go\n  ```",
    ]);
    return reads;
  };

  expect(countReads(200)).toBeLessThan(2.1 * countReads(100));
});
