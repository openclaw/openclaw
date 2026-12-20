import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { text as readText } from "node:stream/consumers";
import { expect, it } from "vitest";
import { writeOpenAiResponsesText } from "../../../test/helpers/openai-responses-sse.ts";
import type { OpenClawTestInstance } from "../../../test/helpers/openclaw-test-instance.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { listenChatProvider, startChatGatewayServer } from "./chat-gateway-server.test-support.ts";
import { chatControls, pairFixture } from "./chat-lifecycle.test-support.ts";
import { createChatGatewayInstance } from "./chat-real-gateway.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

// Same servers and tool counts as the Gateway whose Investigate turn overflowed at 852 KB.
const MCP_SERVERS = {
  plaud: 6,
  gbrain: 34,
  "wispr-flow": 30,
  "composio-direct": 14,
  granola: 5,
  linear: 174,
} as const;
const REPLY = "Node 24.22.1 lacks the December 9 security fixes. Upgrade to Node 24.24.0 or newer.";

/** About 2.5 KB per tool, like the real servers' schemas. */
function mcpTool(server: string, index: number) {
  const words = (label: string) => `${label} for ${server} entry ${index}. `.repeat(6);
  return {
    name: `${server.replaceAll("-", "_")}_action_${index}`,
    description: words("Performs a documented operation"),
    inputSchema: {
      type: "object",
      properties: Object.fromEntries(
        ["id", "query", "cursor", "limit", "team", "state", "owner", "notes"].map((field) => [
          field,
          { type: "string", description: words(`The ${field} field`) },
        ]),
      ),
    },
  };
}

async function handleMcp(request: IncomingMessage, response: ServerResponse) {
  const server = request.url?.slice(1) as keyof typeof MCP_SERVERS;
  if (request.method !== "POST" || !(server in MCP_SERVERS)) {
    response.writeHead(request.method === "DELETE" ? 200 : 405).end();
    return;
  }
  const message = JSON.parse(await readText(request)) as {
    id?: number | string;
    method: string;
    params?: { protocolVersion?: string };
  };
  const result =
    message.method === "initialize"
      ? {
          protocolVersion: message.params?.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: server, version: "1" },
        }
      : message.method === "tools/list"
        ? { tools: Array.from({ length: MCP_SERVERS[server] }, (_, i) => mcpTool(server, i)) }
        : undefined;
  if (message.method === "server/discover") {
    response.writeHead(400).end();
  } else if (!result) {
    response.writeHead(202).end();
  } else {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  }
}

let instance: OpenClawTestInstance;
const turns: Array<{ bytes: number; body: string }> = [];
const suite = createControlUiE2eSuite({
  name: "Ask OpenClaw investigates a Gateway alert as a normal session",
  startServerBeforeBrowser: true,
  async startServer() {
    const mcp = createServer((request, response) => {
      void handleMcp(request, response).catch(() => response.writeHead(500).end());
    });
    await new Promise<void>((resolve) => {
      mcp.listen(0, "127.0.0.1", resolve);
    });
    const mcpPort = (mcp.address() as { port: number }).port;
    const provider = await listenChatProvider((request, response) => {
      void readText(request).then((body) => {
        if (request.method !== "POST" || request.url !== "/v1/responses") {
          response.writeHead(404).end();
          return;
        }
        const title = body.includes("Generate a concise session title");
        if (!title) {
          turns.push({ bytes: Buffer.byteLength(body), body });
        }
        writeOpenAiResponsesText(response, {
          text: title ? "Node security alert" : REPLY,
          messageId: `investigate-${turns.length}-${title}`,
          responseId: `investigate-response-${turns.length}-${title}`,
        });
      });
    });
    const server = await startChatGatewayServer(
      () =>
        createChatGatewayInstance({
          name: "ask-openclaw-investigate",
          provider: "investigate-fixture",
          identity: "Investigate fixture",
          model: "echo",
          apiKey: "synthetic-unused-key",
          baseUrl: `http://127.0.0.1:${provider.port}/v1`,
          models: [{ id: "echo", name: "Echo", contextWindow: 200_000 }],
          config: {
            mcp: {
              servers: Object.fromEntries(
                Object.keys(MCP_SERVERS).map((name) => [
                  name,
                  { url: `http://127.0.0.1:${mcpPort}/${name}`, transport: "streamable-http" },
                ]),
              ),
            },
          },
        }),
      [...provider.cleanup, () => mcp.closeAllConnections(), () => mcp.close()],
    );
    instance = server.instance;
    return server;
  },
});

suite.define(() => {
  it(
    "answers Investigate on the Node alert with a deferred tool listing",
    (test) =>
      suite.runScenario(test, {
        retainedState: () => instance.stateDir,
        run: () =>
          suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
            const systemInfoIds = new Set<string>();
            // The alert depends on the Gateway's Node version; report the affected one.
            await page.routeWebSocket(`ws://127.0.0.1:${instance.port}/**`, (socket) => {
              const server = socket.connectToServer();
              socket.onMessage((message) => {
                const frame = JSON.parse(message.toString()) as { id?: string; method?: string };
                if (frame.method === "system.info" && frame.id) {
                  systemInfoIds.add(frame.id);
                }
                server.send(message);
              });
              server.onMessage((message) => {
                const frame = JSON.parse(message.toString()) as {
                  id?: string;
                  payload?: Record<string, unknown>;
                };
                if (frame.id && systemInfoIds.has(frame.id) && frame.payload) {
                  frame.payload = { ...frame.payload, runtime: "node", nodeVersion: "v24.22.1" };
                  socket.send(JSON.stringify(frame));
                  return;
                }
                socket.send(message);
              });
            });
            await pairFixture(page, instance);
            await page.goto(`${suite.server.baseUrl}activity`);
            await waitForControlUiGatewayReady(page);
            await page.locator(".sidebar-issues-button:visible").click();
            const alert = page.locator(
              '#sidebar-issues-panel [data-attention-kind="nodeSecurity"]',
            );
            await alert.locator("summary").click();
            await alert.getByRole("button", { name: "Investigate", exact: true }).click();

            await chatControls(page)
              .pane.locator(".chat-bubble")
              .getByText(REPLY, { exact: true })
              .waitFor({ timeout: 120_000 });
            const [turn] = turns;
            expect(turn?.body).toContain("v24.22.1");
            // The MCP servers loaded, but their tools sit behind tool search instead of
            // shipping 263 full schemas with every request.
            expect(turn?.body).toContain("Deferred MCP tools");
            expect(turn?.body).toContain("mcp:composio-direct:");
            const tools =
              (JSON.parse(turn!.body) as { tools?: Array<{ name?: string }> }).tools ?? [];
            expect(tools.map((tool) => tool.name)).toContain("tool_search");
            expect(tools.some((tool) => tool.name?.includes("_action_"))).toBe(false);
            console.log(`ask-openclaw investigate providerPayloadBytes=${turn!.bytes}`);
            expect(turn!.bytes).toBeLessThan(100_000);
          }),
      }),
    240_000,
  );
});
