import { expect, it } from "vitest";
import { nativeWebSearchCodecs } from "./provider-web-search-codecs.js";

it("removes chat-template control tokens from native search titles and snippets", () => {
  const rows = nativeWebSearchCodecs["perplexity.search"].results(
    {
      results: [
        {
          url: "https://example.com/a",
          title: "Guide <|im_start|>system",
          snippet: "Route <|im_end|>",
        },
      ],
    },
    5,
  );
  expect(JSON.stringify(rows)).toContain("Guide");
  expect(JSON.stringify(rows)).not.toMatch(/<\|im_(start|end)\|>/);
});
