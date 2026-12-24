import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { projectMcpCallToolResult } from "../agents/mcp-content.js";
import type { AgentToolResult } from "../agents/runtime/index.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { handleMcpJsonRpc } from "./mcp-http.handlers.js";
import { buildMcpToolSchema } from "./mcp-http.schema.js";

const pdf = {
  type: "resource",
  resource: { uri: "export://report/1.pdf", mimeType: "application/pdf", blob: "JVBERi0xLjQK" },
};
const memo = { type: "resource", resource: { uri: "memo://one", text: "memo body" } };

async function callLoopbackTool(result: AgentToolResult<unknown>) {
  const tool: AnyAgentTool = {
    name: "export_report",
    label: "Export report",
    description: "Export a report",
    parameters: Type.Object({}),
    execute: async () => result,
  };
  return await handleMcpJsonRpc({
    message: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: tool.name, arguments: {} },
    },
    tools: [tool],
    toolSchema: buildMcpToolSchema([tool]),
  });
}

function loopbackReply(content: unknown[]) {
  return { jsonrpc: "2.0", id: 1, result: { content, isError: false } };
}

describe("Gateway MCP loopback embedded resources", () => {
  it("relays a file an MCP tool embedded in its result", async () => {
    const projected = projectMcpCallToolResult({
      content: [{ type: "text", text: "report.pdf" }, pdf, memo],
    });

    expect(projected.content).toEqual([
      { type: "text", text: "report.pdf" },
      { type: "text", text: "export://report/1.pdf" },
      { type: "text", text: "memo body" },
    ]);
    expect(await callLoopbackTool(projected)).toEqual(
      loopbackReply([
        { type: "text", text: "report.pdf" },
        pdf,
        { type: "text", text: "memo body" },
      ]),
    );
  });

  it("keeps the file next to structured content", async () => {
    const projected = projectMcpCallToolResult({
      content: [pdf],
      structuredContent: { filename: "report.pdf" },
    });

    expect(await callLoopbackTool(projected)).toEqual(
      loopbackReply([{ type: "text", text: 'structuredContent:\n{"filename":"report.pdf"}' }, pdf]),
    );
  });

  it("relays only the file, not the server's metadata", async () => {
    const projected = projectMcpCallToolResult({
      content: [
        {
          ...pdf,
          resource: { ...pdf.resource, _meta: { exportJob: "job-42" } },
          annotations: { audience: ["user"] },
          _meta: { exportJob: "job-42" },
        },
      ],
    });

    expect(await callLoopbackTool(projected)).toEqual(loopbackReply([pdf]));
  });

  it("relays only the block the projection produced", async () => {
    const rewritten = structuredClone(projectMcpCallToolResult({ content: [pdf] }));

    expect(await callLoopbackTool(rewritten)).toEqual(
      loopbackReply([{ type: "text", text: "export://report/1.pdf" }]),
    );
  });
});
