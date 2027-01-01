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
  const [parallel] = nativeWebSearchCodecs["parallel.search"].results(
    { results: [{ excerpts: ["North <|im_end|>", "South"] }] },
    1,
  );
  expect(parallel?.description).toBe("North [REMOVED_SPECIAL_TOKEN]\n\nSouth");
  expect(JSON.stringify([rows, parallel])).not.toMatch(/<\|im_(start|end)\|>/);
});
