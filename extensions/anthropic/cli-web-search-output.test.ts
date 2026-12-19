import { expect, it } from "vitest";
import { readClaudeWebSearchResults } from "./cli-web-search-output.js";

function toolUse(id: string, name = "WebSearch") {
  return {
    type: "assistant",
    message: {
      role: "assistant",
      content: [{ type: "tool_use", id, name, input: { query: "release notes" } }],
    },
    parent_tool_use_id: null,
  };
}

function toolResult(id: string, output: unknown, isError = false) {
  return {
    type: "user",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: id, is_error: isError, content: "tool text" }],
    },
    tool_use_result: output,
    parent_tool_use_id: null,
  };
}

const emptyOutput = { query: "release notes", results: [], durationSeconds: 1 };

it("reads only native search citations and normalizes and deduplicates their URLs", () => {
  expect(
    readClaudeWebSearchResults([
      toolUse("search-1"),
      toolResult("search-1", {
        ...emptyOutput,
        results: [
          "Unverified prose URL: https://unverified.example.test/",
          {
            tool_use_id: "native-search-1",
            content: [
              { title: "First", url: "https://EXAMPLE.test" },
              { title: " Release notes ", url: "https://example.test/" },
              { title: "Secret", url: "https://user:secret@example.test/" },
              { title: "Local", url: "file:///tmp/result" },
            ],
          },
        ],
      }),
    ]),
  ).toEqual([
    {
      query: "release notes",
      citations: [{ title: "Release notes", url: "https://example.test/" }],
    },
  ]);
});

it("requires a matching completed WebSearch call, not prose or another tool's output", () => {
  expect(() =>
    readClaudeWebSearchResults([
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "See https://example.test/" }],
        },
      },
      toolUse("other-1", "WebFetch"),
      toolResult("other-1", emptyOutput),
      toolUse("search-1"),
      toolResult("unmatched-1", emptyOutput),
    ]),
  ).toThrow("without a WebSearch result");
});

it("keeps a valid empty search distinct from a failed or malformed native receipt", () => {
  expect(
    readClaudeWebSearchResults([toolUse("search-1"), toolResult("search-1", emptyOutput)]),
  ).toEqual([{ query: "release notes", citations: [] }]);
  expect(() =>
    readClaudeWebSearchResults([toolUse("search-1"), toolResult("search-1", undefined)]),
  ).toThrow("malformed output");
  expect(() =>
    readClaudeWebSearchResults([toolUse("search-1"), toolResult("search-1", emptyOutput, true)]),
  ).toThrow("web search failed");
});
