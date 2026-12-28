import { describe, expect, it } from "vitest";
import { findMarkdownLinkSourceSpans } from "./link-spans.js";
import { findMarkdownSplitSpans } from "./split-spans.js";

describe("findMarkdownSplitSpans", () => {
  it("finds the same links as findMarkdownLinkSourceSpans", () => {
    const text =
      "\uFEFF[a](https://a.test) and ![b](https://b.test)\n\n- <https://c.test>\n  > [d][e]\n\n[e]: https://e.test";
    const { links } = findMarkdownSplitSpans(text);

    expect(links).toHaveLength(5);
    expect(links).toEqual(findMarkdownLinkSourceSpans(text));
  });

  it("does not close a list fence at backticks followed by a nonbreaking space", () => {
    const text = "10. Run:\n    ```sh\n    echo go\n    ```\u00a0\n11. Done";

    expect(findMarkdownSplitSpans(text).fences[0]?.endsWithContainer).toBe(true);
  });
});
