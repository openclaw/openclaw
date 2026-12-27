import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { handleMcpJsonRpc } from "./mcp-http.handlers.js";
import { buildMcpToolSchema } from "./mcp-http.schema.js";

const MAX_CLAUDE_IMAGE_RESULT_CHARS = 3 * 1024 * 1024;

async function callImageTool(imageChars: number | number[], claudeCliImageResultBudget: boolean) {
  const imageSizes = Array.isArray(imageChars) ? imageChars : [imageChars];
  const tool: AnyAgentTool = {
    name: "view_image",
    label: "View Image",
    description: "Load images",
    parameters: Type.Object({}),
    execute: async () => ({
      content: [
        { type: "text" as const, text: `Loaded ${imageSizes.length} images` },
        ...imageSizes.map((size, index) => ({
          type: "image" as const,
          data: "A".repeat(size - 1) + index.toString(36),
          mimeType: "image/png",
        })),
      ],
      details: { transport: "native" },
    }),
  };
  return handleMcpJsonRpc({
    message: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "view_image", arguments: {} },
    },
    tools: [tool],
    toolSchema: buildMcpToolSchema([tool]),
    claudeCliImageResultBudget,
  }) as Promise<{
    result: { content: Array<{ type: string; text?: string; data?: string }>; isError: boolean };
  }>;
}

describe("Claude CLI MCP native image result budget", () => {
  it("preserves a normal image result", async () => {
    const response = await callImageTool(100, true);
    expect(response.result.isError).toBe(false);
    expect(response.result.content[1]?.data).toBe(`${"A".repeat(99)}0`);
  });

  it("returns a bounded actionable error before an oversized batch reaches Claude JSONL", async () => {
    const response = await callImageTool(
      Array.from({ length: 13 }, () => 475_096),
      true,
    );
    expect(response.result.isError).toBe(true);
    expect(response.result.content).toEqual([
      {
        type: "text",
        text: expect.stringMatching(/too large.*smaller batch/i),
      },
    ]);
    expect(JSON.stringify(response).length).toBeLessThan(1024);
  });

  it("suggests resizing when one image alone exceeds the budget", async () => {
    const response = await callImageTool(MAX_CLAUDE_IMAGE_RESULT_CHARS, true);
    expect(response.result.isError).toBe(true);
    expect(response.result.content[0]?.text).toMatch(/resize/i);
  });

  it("keeps an image result just below the budget", async () => {
    const response = await callImageTool(MAX_CLAUDE_IMAGE_RESULT_CHARS - 128, true);
    expect(response.result.isError).toBe(false);
    expect(response.result.content[1]?.data?.length).toBe(MAX_CLAUDE_IMAGE_RESULT_CHARS - 128);
    expect(
      JSON.stringify({ message: response.result, toolUseResult: response.result }).length,
    ).toBeLessThan(8 * 1024 * 1024);
  });

  it("does not alter another MCP backend's image results", async () => {
    const response = await callImageTool(MAX_CLAUDE_IMAGE_RESULT_CHARS, false);
    expect(response.result.isError).toBe(false);
    expect(response.result.content[1]?.data?.length).toBe(MAX_CLAUDE_IMAGE_RESULT_CHARS);
  });
});
