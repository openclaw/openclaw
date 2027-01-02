import { describe, expect, it } from "vitest";
import {
  consumeMcpCodeModeGuestResult,
  projectMcpCallToolResult,
  setMcpCodeModeGuestResultFromAgentResult,
} from "./mcp-content.js";
import { markToolExecutionRefused } from "./tool-effect-receipt.js";

function nestedStructuredContent(depth: number): Record<string, unknown> {
  let value: Record<string, unknown> = { leaf: true };
  for (let index = 0; index < depth; index += 1) {
    value = { child: value };
  }
  return value;
}

it.each([
  { label: "gated host refusal", kind: "gated", isError: true },
  { label: "blocked host refusal", kind: "blocked", isError: true },
  { label: "untrusted gated detail", kind: undefined, isError: false },
] as const)("projects a $label into the MCP guest error contract", ({ kind, isError }) => {
  const reason = "This tool is unavailable for this turn.";
  const result = {
    content: [{ type: "text" as const, text: reason }],
    details: { gated: true },
  };
  if (kind) {
    markToolExecutionRefused(result, { kind, reason });
  }
  setMcpCodeModeGuestResultFromAgentResult(result);
  expect(consumeMcpCodeModeGuestResult(result)).toEqual({
    content: [{ type: "text", text: reason }],
    isError,
  });
});

describe("projectMcpCallToolResult", () => {
  it.each([
    { label: "ordinary", deep: false, isError: undefined },
    { label: "server error", deep: false, isError: true },
    { label: "unprojectable", deep: true, isError: false },
  ])("projects $label structured content for model and guest callers", ({ deep, isError }) => {
    const result = projectMcpCallToolResult({
      content: deep ? [{ type: "text", text: "recovery guidance" }] : [],
      structuredContent: deep ? nestedStructuredContent(100_000) : { answer: 42 },
      isError,
    });
    if (deep) {
      const content = [
        {
          type: "text",
          text: "structuredContent was too deeply nested to project. Ask the MCP server for a flatter result or query a specific field.",
        },
        { type: "text", text: "recovery guidance" },
      ];
      expect(result.content).toEqual(content);
      expect(result.details).toEqual({ status: "error" });
      expect(result.details).not.toHaveProperty("structuredContent");
      expect(consumeMcpCodeModeGuestResult(result)).toEqual({ content, isError: true });
    } else {
      expect(result.content).toEqual([{ type: "text", text: 'structuredContent:\n{"answer":42}' }]);
      expect(result.details).toEqual({
        structuredContent: { answer: 42 },
        ...(isError ? { status: "error" } : {}),
      });
    }
  });

  it.each([
    [{ answer: 42, items: [1, 2] }, JSON.stringify({ answer: 42, items: [1, 2] }, null, 2)],
    [{ answer: 42, items: [1, 2] }, JSON.stringify({ answer: 42, items: [1, 2] })],
    [{ answer: 42, items: [1, 2] }, '{"items":[1,2],"answer":42}'],
    [{ items: [{ id: "C1", name: "a" }] }, '[\n {\n  "name": "a",\n  "id": "C1"\n }\n]'],
    [{ result: [1, 2] }, "[1,2]"],
    [{ result: 42 }, "42"],
    [{ result: "ok" }, '"ok"'],
    [{ result: "ok" }, "ok"],
    [{ total: "Infinity" }, '{"total":1e400}'],
  ])("drops a mirror of %j: %s", (structuredContent, text) => {
    const result = projectMcpCallToolResult({
      content: [{ type: "text", text }],
      structuredContent,
    });
    expect(result.content).toEqual([
      { type: "text", text: `structuredContent:\n${JSON.stringify(structuredContent)}` },
    ]);
  });

  it("canonicalizes nested unsorted keys and drops compact mirrors", () => {
    const result = projectMcpCallToolResult({
      content: [{ type: "text", text: '{"z":1,"a":[{"b":2,"a":1}]}' }],
      structuredContent: { z: 1, a: [{ b: 2, a: 1 }] },
    });
    expect(result.content).toEqual([
      { type: "text", text: 'structuredContent:\n{"a":[{"a":1,"b":2}],"z":1}' },
    ]);
  });

  it("keeps text that is not a JSON mirror of structured content", () => {
    const result = projectMcpCallToolResult({
      content: [
        { type: "text", text: '{"answer":41}' },
        { type: "text", text: '{"answer":42' },
        { type: "text", text: "answer: 42; retry with a narrower query" },
      ],
      structuredContent: { answer: 42 },
    });
    expect(result.content).toEqual([
      { type: "text", text: 'structuredContent:\n{"answer":42}' },
      { type: "text", text: '{"answer":41}' },
      { type: "text", text: '{"answer":42' },
      { type: "text", text: "answer: 42; retry with a narrower query" },
    ]);
  });

  it.each([
    ["the value of a multi-key result", { items: [1, 2], next: null }, "[1,2]"],
    ["text too deeply nested to compare", { items: [] }, `${"[".repeat(1e5)}${"]".repeat(1e5)}`],
  ])("keeps %s", (_label, structuredContent, text) => {
    const result = projectMcpCallToolResult({
      content: [{ type: "text", text }],
      structuredContent,
    });
    expect(result.content).toEqual([
      { type: "text", text: `structuredContent:\n${JSON.stringify(structuredContent)}` },
      { type: "text", text },
    ]);
  });
});
