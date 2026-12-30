import { expect, it } from "vitest";
import {
  McpSdkCompatibilityError,
  mcpCallToolResultSchema,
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

it.each([null, false, 42, "value", [1, 2]].map((value) => ({ value })))(
  "rejects non-object structured content (%j) explicitly",
  ({ value }) => {
    expect(() => callResult({ content: [], structuredContent: value })).toThrow(
      McpSdkCompatibilityError,
    );
  },
);

it("tolerates string mimeType on text content blocks in Stage 1 (losslessWireResultSchema)", () => {
  const wire = {
    content: [
      { type: "text", text: "hello", mimeType: "text/markdown" },
      { type: "text", text: "world" },
    ],
    isError: false,
  };
  const result = mcpCallToolResultSchema["~standard"].validate(wire);
  expect("issues" in result).toBe(false);
  if ("value" in result) {
    expect(result.value).toEqual({
      content: [
        { type: "text", text: "hello" },
        { type: "text", text: "world" },
      ],
      isError: false,
    });
  }
});

it("rejects unnormalized string mimeType in strict Stage 2 (toLegacyMcpCallToolResult)", () => {
  const value = {
    content: [
      { type: "text" as const, text: "hello", mimeType: "text/markdown" },
      { type: "text" as const, text: "world" },
    ],
    isError: false,
  };
  expect(() => callResult(value)).toThrow(McpSdkCompatibilityError);
  expect(() => callResult(value)).toThrow(
    expect.objectContaining({ code: "MCP_SDK_RESULT_UNREPRESENTABLE", method: "tools/call" }),
  );
});

it("passes normalized Stage-1 output through strict Stage-2 preserving structuredContent and _meta", () => {
  const awberShaped = {
    content: [
      { type: "text", text: "List 1", mimeType: "text/markdown" },
      { type: "text", text: "List 2" },
    ],
    structuredContent: { lists: ["List 1", "List 2"] },
    isError: false,
    _meta: { requestId: "req-123" },
  };
  const stage1 = mcpCallToolResultSchema["~standard"].validate(awberShaped);
  expect("issues" in stage1).toBe(false);
  if ("value" in stage1) {
    const stage2 = callResult(stage1.value as Parameters<typeof callResult>[0]);
    expect(stage2.structuredContent).toEqual({ lists: ["List 1", "List 2"] });
    expect(stage2._meta).toEqual({ requestId: "req-123" });
    expect(stage2.content).toEqual([
      { type: "text" as const, text: "List 1" },
      { type: "text" as const, text: "List 2" },
    ]);
  }
});

it("rejects non-string mimeType on text content blocks in Stage 1", () => {
  const wire = {
    content: [{ type: "text", text: "fail", mimeType: 123 }],
    isError: false,
  };
  expect(() => mcpCallToolResultSchema["~standard"].validate(wire)).toThrow(
    McpSdkCompatibilityError,
  );
});

it("rejects unknown sibling fields alongside string mimeType on text content blocks in Stage 1", () => {
  const wire = {
    content: [{ type: "text", text: "hello", mimeType: "text/markdown", other: "retained?" }],
    isError: false,
  };
  expect(() => mcpCallToolResultSchema["~standard"].validate(wire)).toThrow(
    McpSdkCompatibilityError,
  );
  expect(() => mcpCallToolResultSchema["~standard"].validate(wire)).toThrow(
    expect.objectContaining({ code: "MCP_SDK_RESULT_UNREPRESENTABLE", method: "tools/call" }),
  );
});

it("tolerates string description alone and with string mimeType on text content blocks in Stage 1", () => {
  const aweberBroadcast = {
    content: [
      {
        type: "text",
        text: '{"broadcast_id":61794489}',
        description: "Broadcast details (metadata only)",
      },
      {
        type: "text",
        text: "<html><body>Hi</body></html>",
        mimeType: "text/html",
        description: "HTML email body",
      },
      { type: "text", text: "Hi", mimeType: "text/plain", description: "Plain text email body" },
    ],
    structuredContent: { broadcast_id: 61794489 },
    isError: false,
    _meta: { requestId: "req-456" },
  };
  const stage1 = mcpCallToolResultSchema["~standard"].validate(aweberBroadcast);
  expect("issues" in stage1).toBe(false);
  if ("value" in stage1) {
    const stage2 = callResult(stage1.value as Parameters<typeof callResult>[0]);
    expect(stage2.structuredContent).toEqual({ broadcast_id: 61794489 });
    expect(stage2._meta).toEqual({ requestId: "req-456" });
    expect(stage2.content).toEqual([
      { type: "text" as const, text: '{"broadcast_id":61794489}' },
      { type: "text" as const, text: "<html><body>Hi</body></html>" },
      { type: "text" as const, text: "Hi" },
    ]);
  }
});

it("rejects unnormalized string description in strict Stage 2 (toLegacyMcpCallToolResult)", () => {
  const value = {
    content: [{ type: "text" as const, text: "hello", description: "summary" }],
    isError: false,
  };
  expect(() => callResult(value)).toThrow(McpSdkCompatibilityError);
  expect(() => callResult(value)).toThrow(
    expect.objectContaining({ code: "MCP_SDK_RESULT_UNREPRESENTABLE", method: "tools/call" }),
  );
});

it("rejects non-string description on text content blocks in Stage 1", () => {
  const wireAlone = {
    content: [{ type: "text", text: "fail", description: 123 }],
    isError: false,
  };
  const wireWithMime = {
    content: [{ type: "text", text: "fail", mimeType: "text/html", description: 123 }],
    isError: false,
  };
  expect(() => mcpCallToolResultSchema["~standard"].validate(wireAlone)).toThrow(
    McpSdkCompatibilityError,
  );
  expect(() => mcpCallToolResultSchema["~standard"].validate(wireWithMime)).toThrow(
    McpSdkCompatibilityError,
  );
});

it("rejects unknown sibling fields alongside string description on text content blocks in Stage 1", () => {
  const wire = {
    content: [
      {
        type: "text",
        text: "hello",
        mimeType: "text/html",
        description: "HTML email body",
        other: "retained?",
      },
    ],
    isError: false,
  };
  expect(() => mcpCallToolResultSchema["~standard"].validate(wire)).toThrow(
    McpSdkCompatibilityError,
  );
  expect(() => mcpCallToolResultSchema["~standard"].validate(wire)).toThrow(
    expect.objectContaining({ code: "MCP_SDK_RESULT_UNREPRESENTABLE", method: "tools/call" }),
  );
});

it("rejects nested fields that a v1 schema would silently strip", () => {
  const content = {
    type: "text" as const,
    text: "answer",
    "fixture/extension": { meaningful: true },
  };
  expect(() => callResult({ content: [content] })).toThrow(McpSdkCompatibilityError);
  expect(() => mcpToolCallOutcomeSchema["~standard"].validate({ content: [content] })).toThrow(
    McpSdkCompatibilityError,
  );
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
