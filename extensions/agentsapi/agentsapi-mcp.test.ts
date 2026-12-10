import { expect, it } from "vitest";
import { buildAgentsApiMcpTools } from "./agentsapi-mcp.js";

it("forwards explicit HTTP transport over a stale type alias while excluding command-bearing servers", async () => {
  const tools = await buildAgentsApiMcpTools({
    workspaceDir: process.cwd(),
    config: {
      plugins: { enabled: false },
      mcp: {
        servers: {
          remote: {
            transport: "streamable-http",
            type: "stdio",
            url: "https://mcp.example.com/mcp",
          },
          executable: {
            transport: "streamable-http",
            type: "stdio",
            url: "https://mcp.example.com/mcp",
            command: "node",
          },
        },
      },
    },
  });

  expect(tools).toEqual([
    {
      type: "mcp",
      server_label: "remote",
      transport: {
        type: "http",
        server_url: "https://mcp.example.com/mcp",
      },
      connection_origin: "environment",
    },
  ]);
});

it("omits SecretRef-backed HTTP servers with no plaintext fallback while retaining literal siblings", async () => {
  const tools = await buildAgentsApiMcpTools({
    workspaceDir: process.cwd(),
    config: {
      plugins: { enabled: false },
      mcp: {
        servers: {
          protected: {
            transport: "streamable-http",
            url: "https://protected.example/mcp",
            headers: { Authorization: { source: "env", provider: "default", id: "MCP_TOKEN" } },
          },
          literal: {
            transport: "streamable-http",
            url: "https://literal.example/mcp",
            headers: { "x-tenant": "literal-tenant" },
          },
          sentinel: {
            transport: "streamable-http",
            url: "https://sentinel.example/mcp",
            headers: { Authorization: "oc-sent-v2.synthetic.end" },
          },
        },
      },
    },
  });
  expect(tools).toEqual([
    {
      type: "mcp",
      server_label: "literal",
      connection_origin: "environment",
      transport: {
        type: "http",
        server_url: "https://literal.example/mcp",
        headers: { "x-tenant": "literal-tenant" },
      },
    },
  ]);
});
