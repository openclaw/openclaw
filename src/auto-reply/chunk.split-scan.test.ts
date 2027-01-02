import { expect, it, vi } from "vitest";
import * as splitSpans from "../../packages/markdown-core/src/split-spans.js";
import * as codeRegions from "../shared/text/code-regions.js";
import { chunkMarkdownText, chunkMarkdownTextWithMode } from "./chunk.js";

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

it("checks a run of fence markers in a cut line a fixed number of times", () => {
  const countChecks = (limit: number): number => {
    using checks = vi.spyOn(splitSpans, "closesMarkdownFence");
    chunkMarkdownText(`\`\`\`md\n${"`".repeat(2 * limit)} end\n\`\`\``, limit);
    return checks.mock.calls.length;
  };

  const checks = countChecks(1_000);
  expect(checks).toBeGreaterThan(0);
  expect(countChecks(4_000)).toBe(checks);
});

it("checks repeated blockquote prefixes without exponential backtracking", () => {
  const quotes = "> ".repeat(40);
  const line = "x".repeat(80);
  const text = `- Run:\n\n  \`\`\`md\n  ${line}${quotes}go\n  \`\`\`\n${quotes}Done`;

  expect(chunkMarkdownText(text, 90)).toEqual([
    "- Run:\n",
    `\`\`\`md\n${line}\n\`\`\``,
    `\`\`\`md\n${quotes}\n\`\`\``,
    "```md\ngo\n```",
    `${quotes}Done`,
  ]);
});
