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
    "- Run:\n",
    `\`\`\`sh\n${"x".repeat(3_990)}\n\`\`\``,
    `\`\`\`sh\n${"x".repeat(110)}\n\`\`\``,
  ]);
  expect(nestedScans).toHaveBeenCalledTimes(1);
  expect(splitScans).not.toHaveBeenCalled();
  expect(codeScans).not.toHaveBeenCalled();
});
