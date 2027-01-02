import { fromMarkdown } from "mdast-util-from-markdown";
import { describe, expect, it, vi } from "vitest";
import { findMarkdownLinkSourceSpans } from "./link-spans.js";
import { findMarkdownSplitSpans, findNestedMarkdownSplitSpans } from "./split-spans.js";

vi.mock("mdast-util-from-markdown", { spy: true });

describe("findMarkdownSplitSpans", () => {
  it("finds the same links as findMarkdownLinkSourceSpans", () => {
    const text =
      "[a](https://a.test) and ![b](https://b.test)\n\n- ```sh\n  go\n  ```\n\n  > [d][e] <https://c.test>\n\n[e]: https://e.test";
    const { links } = findMarkdownSplitSpans(text);

    expect(links).toHaveLength(5);
    expect(links).toEqual(findMarkdownLinkSourceSpans(text));
  });

  it("finds a list fence and a link after a leading BOM", () => {
    const text = "\uFEFF   10. Run:\n       ```sh\n       go\n       ```\n\n[a](https://a.test)";
    const { fences, links } = findMarkdownSplitSpans(text);

    expect(fences.map(({ start, end }) => text.slice(start, end))).toEqual([
      "       ```sh\n       go\n       ```",
    ]);
    expect(links.map((span) => text.slice(...span))).toEqual(["[a](https://a.test)"]);
  });

  it("does not close a list fence at backticks followed by a nonbreaking space", () => {
    const text = "10. Run:\n    ```sh\n    echo go\n    ```\u00a0\n11. Done";

    expect(findMarkdownSplitSpans(text).fences[0]?.endsWithContainer).toBe(true);
  });

  it("finds a list fence right after a literal HTML tag", () => {
    const text = "10. Run:\n    <div>\n    ```sh\n    go\n    ```\n11. Done";

    expect(
      findMarkdownSplitSpans(text).fences.map(({ start, end }) => text.slice(start, end)),
    ).toEqual(["    ```sh\n    go\n    ```"]);
  });

  it("keeps a link with a pipe in its label whole in a table-like row", () => {
    const link = "[install | guide](https://example.com)";
    const text = `| A | B |\n|---|---|\n| x ${link} | y |\n\n- Run:\n    \`\`\`sh\n    go\n    \`\`\``;

    expect(
      findMarkdownSplitSpans(text).links.map(([start, end]) => text.slice(start, end)),
    ).toEqual([link]);
  });

  it("reads indented code right after a table as one block", () => {
    const text = "| A | B |\n|---|---|\n    one\n\n    two\n\n- Run:\n    ```sh\n    go\n    ```";

    expect(
      findNestedMarkdownSplitSpans(text)?.codeBlocks.map(({ start, end }) =>
        text.slice(start, end),
      ),
    ).toContain("    one\n\n    two");
  });

  it.each([
    "- [ ] Check release notes and test results.\n",
    "- [ ] Run ```npm test``` first.\n- ```npm test``` takes a minute.\n",
    "> Run:\n\n```sh\ngo\n```\n",
  ])("does not parse %j, which has no nested fence", (text) => {
    vi.mocked(fromMarkdown).mockClear();

    expect(findNestedMarkdownSplitSpans(text)).toBeUndefined();
    expect(fromMarkdown).not.toHaveBeenCalled();
  });
});
