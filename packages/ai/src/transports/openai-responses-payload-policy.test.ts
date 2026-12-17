import { describe, expect, it } from "vitest";
import { resolveOpenAIResponsesRequestContextTokens } from "./openai-responses-payload-policy.js";

describe("OpenAI Responses request context", () => {
  it.each([
    { fastMode: undefined, expected: 260_000 },
    { fastMode: () => undefined, expected: 260_000 },
    { fastMode: "auto", expected: 260_000 },
    { fastMode: false, expected: undefined },
    { fastMode: true, expected: undefined },
    { fastMode: "ultrafast", expected: undefined },
  ])(
    "preserves authored tiers but restricts explicit speed: $fastMode",
    ({ fastMode, expected }) => {
      expect(
        resolveOpenAIResponsesRequestContextTokens(
          { provider: "openai", api: "openai-responses" },
          { serviceTier: "ultrafast", fastMode },
          ["default", "priority"],
        ),
      ).toBe(expected);
    },
  );
});
