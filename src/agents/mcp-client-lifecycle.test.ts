import { Client } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { listAllMcpTools, McpPaginationTimeoutError } from "./mcp-catalog-listing.js";
import {
  ensureMcpSessionConnected,
  listMcpToolsKeepingInvalidReply,
} from "./mcp-client-lifecycle.js";
import { OpenClawStreamableHTTPClientTransport } from "./mcp-http-transport.js";

it("tracks no request after discovery and accepts late replies to earlier requests", async () => {
  const late = createDeferred();
  let hold: Promise<void> | undefined;
  const transport = new OpenClawStreamableHTTPClientTransport(new URL("http://mcp.test/"), {
    fetch: async (_url, init) => {
      const message = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      if (message.id === undefined) {
        return new Response(null, { status: init?.method === "POST" ? 202 : 405 });
      }
      await hold;
      const serverInfo = { name: "fixture", version: "1.0.0" };
      const result = { ...message.params, serverInfo, tools: [], content: [] };
      return Response.json({ jsonrpc: "2.0", id: message.id, result });
    },
  });
  const client = new Client({ name: "test", version: "1.0.0" });
  const session = { client, transport, serverName: "fixture", retiring: false, connected: false };
  const signal = new AbortController().signal;
  const list = () =>
    listMcpToolsKeepingInvalidReply(transport, () => listAllMcpTools(client, 50, signal));
  const call = (options: { timeout?: number; signal?: AbortSignal }) =>
    client.request({ method: "tools/call", params: { name: "slow" } }, options);
  await ensureMcpSessionConnected(session, 1_000);
  await list();
  hold = late.promise;
  for (const options of [{ timeout: 5 }, { timeout: 5 }, { signal: AbortSignal.timeout(5) }]) {
    await expect(call(options)).rejects.toThrow();
  }
  expect(transport.discoveryRequests).toBeUndefined();
  hold = createDeferred().promise;
  const refresh = list();
  late.resolve();
  await expect(refresh).rejects.toBeInstanceOf(McpPaginationTimeoutError);
  hold = undefined;
  await expect(call({ timeout: 1_000 })).resolves.toMatchObject({ content: [] });
  await client.close();
});
