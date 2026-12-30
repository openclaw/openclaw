import { fileURLToPath } from "node:url";
import type { JSONRPCMessage } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { OpenClawStdioClientTransport } from "../agents/mcp-stdio-transport.js";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const bridge = fileURLToPath(new URL("./loopback-stdio-bridge.ts", import.meta.url));

it("answers a request the Gateway cannot receive", { timeout: 20_000 }, async ({ signal }) => {
  const transport = new OpenClawStdioClientTransport({
    command: process.execPath,
    args: ["--import", "./scripts/tsx.mjs", bridge, "http://127.0.0.1:9/mcp"],
    cwd: repository,
    env: { ...process.env, OPENCLAW_MCP_TOKEN: "turn-grant" },
  });
  transport.stderr.resume();
  const reply = createDeferred<JSONRPCMessage>();
  // MCP transports expose callback properties rather than EventTarget listeners.
  // oxlint-disable-next-line unicorn/prefer-add-event-listener
  transport.onmessage = (message) => reply.resolve(message);
  try {
    await transport.start();
    await transport.send({ jsonrpc: "2.0", id: 7, method: "tools/list", params: {} });
    expect(await withinTest(reply.promise, signal)).toMatchObject({
      jsonrpc: "2.0",
      id: 7,
      error: { code: -32603, message: expect.stringContaining("OpenClaw tool request failed") },
    });
  } finally {
    await transport.close();
  }
});
