import { describe, expect, it } from "vitest";
import { findMarkdownLinkSourceSpans } from "./link-spans.js";
import { findMarkdownSplitSpans } from "./split-spans.js";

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

  it.each(["- [ ] Check release notes and test results.\n", "> Run:\n\n```sh\ngo\n```\n"])(
    "skips lists and quotes when no fence is indented or nested (%j)",
    (text) => {
      expect(findMarkdownSplitSpans(text)).toMatchObject({ listItems: [], containerLines: [] });
    },
  );
});
