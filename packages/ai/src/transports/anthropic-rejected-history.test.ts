import { describe, expect, it } from "vitest";
import { readRejectedEarlierMessage } from "./anthropic-stream-lifecycle.js";

describe("Anthropic rejection of an earlier history item", () => {
  // A request of three messages: the newest one is this request's own input.
  it.each([
    [
      "an earlier tool result",
      '400: {"type":"error","error":{"type":"invalid_request_error","message":"messages.0.content.0.tool_result: all content must be type `text` if `is_error` is true"}}',
      "messages.0",
    ],
    [
      "this request's newest input",
      "400: messages.2.content.0: image exceeds 5 MB maximum",
      undefined,
    ],
    ["a configuration rejection", "400: model: claude-unknown-9 is not a valid model", undefined],
  ])("reports %s", (_label, errorMessage, expected) => {
    expect(readRejectedEarlierMessage(errorMessage, 3)).toBe(expected);
  });
});
