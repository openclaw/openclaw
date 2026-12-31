import { assert, expect, it } from "vitest";
import {
  McpSdkCompatibilityError,
  mcpToolCallOutcomeSchema,
  toLegacyMcpCallToolResult as callResult,
  toLegacyMcpGetPromptResult as promptResult,
  toLegacyMcpListResourceTemplatesResult as templatesResult,
  toLegacyMcpListToolsResult as toolsResult,
} from "./mcp-sdk-compatibility.js";

function toolResult(tool: Partial<Parameters<typeof toolsResult>[0]["tools"][number]>) {
  return { tools: [{ name: "fixture", inputSchema: { type: "object" as const }, ...tool }] };
}
function rejectTools(tool: Parameters<typeof toolResult>[0]) {
  const convert = () => toolsResult(toolResult(tool));
  expect(convert).toThrow(McpSdkCompatibilityError);
  expect(convert).toThrow(
    expect.objectContaining({ code: "MCP_SDK_RESULT_UNREPRESENTABLE", method: "tools/list" }),
  );
}

it("preserves complete v1 payloads, metadata, schemas, and cursors", () => {
  const call = {
    content: [{ type: "text" as const, text: "x", _meta: { source: "x" } }],
    structuredContent: { nested: [false, null, { value: 42 }] },
    isError: false,
    _meta: { result: { uri: "ui://x" } },
  };
  expect(callResult(call)).toStrictEqual(call);
  const tools = {
    ...toolResult({
      inputSchema: {
        type: "object",
        properties: { query: { type: "string" }, value: [{ type: "string" }] },
      },
      outputSchema: { type: "object", properties: { result: { type: "number" } } },
      _meta: { tool: true },
    }),
    nextCursor: "next/page",
    ttlMs: 123,
    cacheScope: "private" as const,
    _meta: { page: 1 },
  };
  expect(toolsResult(tools)).toStrictEqual(tools);
  const templates = {
    resourceTemplates: [{ name: "x", uriTemplate: "x://{name}", _meta: { source: 1 } }],
    nextCursor: "templates/2",
    _meta: { page: 1 },
  };
  expect(templatesResult(templates)).toStrictEqual(templates);
  const resource = { uri: "x://x", text: "x", _meta: { source: 1 } };
  const content = { type: "resource" as const, resource };
  const prompt = {
    description: "x",
    messages: [{ role: "user" as const, content }],
    _meta: { prompt: [1, 2] },
  };
  expect(promptResult(prompt)).toStrictEqual(prompt);
});

it.each([
  {
    name: "custom annotations",
    wire: {
      content: [
        {
          type: "text",
          text: "Junos 23.4",
          annotations: { router_name: "r1", metadata: { seconds: 0.5 }, audience: ["user"] },
        },
      ],
    },
    expected: {
      content: [{ type: "text", text: "Junos 23.4", annotations: { audience: ["user"] } }],
    },
  },
  {
    name: "extra fields on text and links",
    wire: {
      content: [
        { type: "text", text: "body", mimeType: "text/html", description: 7, other: null },
        { type: "resource_link", uri: "x://a", name: "a", other: true },
      ],
      structuredContent: { id: 1 },
      _meta: { requestId: "req" },
    },
    expected: {
      content: [
        { type: "text", text: "body" },
        { type: "resource_link", uri: "x://a", name: "a" },
      ],
      structuredContent: { id: 1 },
      _meta: { requestId: "req" },
    },
  },
  {
    name: "an array the text already shows",
    wire: {
      content: [{ type: "text", text: '[ {"b": 2, "a": 1} ]' }],
      structuredContent: [{ a: 1, b: 2 }],
    },
    expected: { content: [{ type: "text", text: '[ {"b": 2, "a": 1} ]' }] },
  },
  {
    name: "an array the text only describes",
    wire: { content: [{ type: "text", text: "2 commits" }], structuredContent: ["a", "b"] },
    expected: {
      content: [
        { type: "text", text: "2 commits" },
        { type: "text", text: '["a","b"]' },
      ],
    },
  },
  {
    name: "a bare number without content",
    wire: { content: [], structuredContent: 42 },
    expected: { content: [{ type: "text", text: "42" }] },
  },
])("delivers a tool result with $name", async ({ wire, expected }) => {
  const parsed = await mcpToolCallOutcomeSchema["~standard"].validate(wire);
  assert(!parsed.issues);
  expect(callResult(parsed.value)).toStrictEqual(expected);
});

it("refuses a tool result whose text is not text", async () => {
  const wire = { content: [{ type: "text", text: { value: "x" } }] };
  const parsed = await mcpToolCallOutcomeSchema["~standard"].validate(wire);
  expect(parsed.issues).toBeDefined();
});

it.each([
  ...[false, null, 1, "schema"].map((value) => ({
    inputSchema: { type: "object" as const, properties: { value } },
  })),
  ...[
    {},
    { type: "string" },
    { type: ["object", "null"] },
    { type: "object", properties: false },
    { type: "object", required: false },
    { type: "object", properties: { result: false } },
  ].map((outputSchema) => ({ outputSchema })),
])("rejects schemas outside the published v1 shape (%j)", rejectTools);
