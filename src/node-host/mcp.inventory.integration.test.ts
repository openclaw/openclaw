import { expect, it } from "vitest";
import { resolveTestNodeExecPath } from "../test-utils/node-process.js";
import { createTempHomeEnv } from "../test-utils/temp-home.js";
import { startNodeHostMcpManager } from "./mcp.js";

const server = String.raw`
const mode = process.argv[1];
const readline = require("node:readline");
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const tool = (name, size = 0) => ({ name, inputSchema: { type: "object", description: "x".repeat(size) } });
let expanded = false;
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  const reply = (result) => send({ id, result });
  if (method === "initialize") {
    reply({ protocolVersion: "2025-11-25", capabilities: { tools: { listChanged: true } }, serverInfo: { name: mode, version: "1" } });
  } else if (method === "tools/list") {
    if (mode === "paged") {
      if (!expanded) reply({ tools: [tool("expand")] });
      else if (params?.cursor === "next") reply({ tools: [tool("a-later-page"), tool("oversized", 1024 * 1024)] });
      else reply({ tools: Array.from({ length: 128 }, (_, i) => tool("z-" + String(i).padStart(3, "0"))).reverse(), nextCursor: "next" });
    } else if (mode === "sibling") {
      reply({ tools: [tool("sibling")] });
    } else {
      const tools = Array.from({ length: 8 }, (_, i) => tool("large-" + i, 700_000));
      reply({ tools: mode === "second" ? [...tools, tool("z-small")] : tools });
    }
  } else if (method === "tools/call") {
    reply({ content: [{ type: "text", text: params.name }] });
    if (params.name === "expand") {
      expanded = true;
      send({ method: "notifications/tools/list_changed" });
    }
  }
});
`;

function fixture(mode: string) {
  return { command: resolveTestNodeExecPath(), args: ["-e", server, mode] };
}

it("refreshes the complete globally ordered paged inventory without starving a sibling", async () => {
  const home = await createTempHomeEnv("openclaw-node-mcp-inventory-");
  const manager = await startNodeHostMcpManager({
    paged: fixture("paged"),
    sibling: fixture("sibling"),
  });
  try {
    await manager.callMcpTool({ server: "paged", tool: "expand" });
    await expect.poll(() => manager.descriptors.length).toBe(130);
    expect(manager.descriptors[0]?.mcp).toEqual({ server: "paged", tool: "a-later-page" });
    expect(manager.descriptors[128]?.mcp).toEqual({ server: "paged", tool: "z-127" });
    expect(manager.descriptors.at(-1)?.mcp).toEqual({ server: "sibling", tool: "sibling" });
    await expect(manager.callMcpTool({ server: "paged", tool: "z-127" })).resolves.toMatchObject({
      content: [{ type: "text", text: "z-127" }],
    });
    await expect(manager.callMcpTool({ server: "paged", tool: "oversized" })).rejects.toMatchObject(
      {
        code: "MCP_TOOL_UNAVAILABLE",
      },
    );
  } finally {
    await manager.close();
    await home.restore();
  }
});

it("retains the aggregate MCP descriptor byte budget across servers", async () => {
  const home = await createTempHomeEnv("openclaw-node-mcp-budget-");
  const manager = await startNodeHostMcpManager({
    first: fixture("first"),
    second: fixture("second"),
  });
  try {
    expect(manager.descriptors).toHaveLength(15);
    expect(manager.descriptors.at(-1)?.mcp).toEqual({ server: "second", tool: "z-small" });
    const bytes = manager.descriptors.reduce(
      (sum, descriptor) => sum + Buffer.byteLength(JSON.stringify(descriptor)),
      0,
    );
    expect(bytes).toBeLessThanOrEqual(10 * 1024 * 1024);
    await expect(manager.callMcpTool({ server: "second", tool: "large-7" })).rejects.toMatchObject({
      code: "MCP_TOOL_UNAVAILABLE",
    });
  } finally {
    await manager.close();
    await home.restore();
  }
});
