import { describe, expect, it } from "vitest";
import { readBedrockRejectedEarlierItem } from "./bedrock-error.js";

describe("Bedrock rejection of an earlier history item", () => {
  // A request of three messages: the newest one is this request's own input.
  it.each([
    [
      "an earlier thinking block",
      "Validation error: The model returned the following errors: messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation.",
      "messages.1",
    ],
    ["this request's newest input", "Validation error: messages.2.content.0: bad image", undefined],
    [
      "a configuration rejection",
      "Validation error: The provided model identifier is invalid.",
      undefined,
    ],
  ])("reports %s", (_label, errorMessage, expected) => {
    expect(readBedrockRejectedEarlierItem(errorMessage, 3)).toBe(expected);
  });
});
