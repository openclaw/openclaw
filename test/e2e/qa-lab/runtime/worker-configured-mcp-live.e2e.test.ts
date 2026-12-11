import { randomBytes, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { McpServer } from "@modelcontextprotocol/server";
import { expect, it } from "vitest";
import { z } from "zod";
import { createQaGatewayChild } from "../../../../extensions/qa-lab/api.js";
import { readMcpFixtureMessage } from "../../../../src/agents/agent-bundle-mcp-lifecycle.test-support.js";
import type { OpenClawConfig } from "../../../../src/config/types.openclaw.js";
import { loadOrCreateDeviceIdentity } from "../../../../src/infra/device-identity.js";
import { NODE_WORKER_SUPERVISOR_LAUNCH_COMMAND } from "../../../../src/infra/node-commands.js";
import { closeHttpServer, listenLoopback } from "../../../helpers/gateway-integration-fixtures.js";
import { stopQaGatewayFixture } from "../../../helpers/qa-gateway-cleanup.js";
import { runQaGatewayTestFixture } from "../../../helpers/qa-gateway-test-lifetime.js";
import { MODEL_REF, PROOF_TIMEOUT_MS } from "./cloud-worker-midturn-loss-fixture.js";
import {
  closeNativeProvider,
  createNativeProvider,
  listenNativeProvider,
  nativeModel,
  writeNativeCompletion,
} from "./native-provider-proof-fixture.js";
import {
  connectWireClient,
  createPairedNodeWorkerHost,
  startPairedNodeWorkerGateway,
  type PairedNodeWorkerHost,
} from "./paired-node-worker-wire-fixture.js";

const [providerId, modelId] = MODEL_REF.split("/");
const MANAGE_TOOL = "lab__manage";
const HIDDEN_TOOL = "lab__hidden";

type ChatMessage = { role?: string; content?: unknown; tool_call_id?: string };
type ChatRequest = { messages?: ChatMessage[]; tools?: Array<{ function?: { name?: string } }> };
type McpCall = { name: string; action?: string };

function messageText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  return JSON.stringify(content ?? "");
}

async function filesContain(root: string, needle: string): Promise<boolean> {
  const pending = [root];
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current) {
      continue;
    }
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const child = path.join(current, entry.name);
      if (entry.isDirectory()) {
        pending.push(child);
        continue;
      }
      if (!entry.isFile() || entry.name === "node_modules") {
        continue;
      }
      try {
        if ((await readFile(child)).includes(needle)) {
          return true;
        }
      } catch {
        // Unreadable runtime files are not evidence either way.
      }
    }
  }
  return false;
}

async function startProofMcpServer(bearer: string) {
  const server = new McpServer({ name: "proof-mcp", version: "1.0.0" });
  const calls: McpCall[] = [];
  const session = { opened: [] as string[], closed: [] as string[] };
  let authorized = 0;
  let rejected = 0;
  let openSockets = 0;
  let drainedSockets = 0;
  const transport = new NodeStreamableHTTPServerTransport({
    sessionIdGenerator: randomUUID,
    onsessioninitialized(id) {
      session.opened.push(id);
    },
    onsessionclosed(id) {
      session.closed.push(id);
    },
  });
  const record =
    (name: string) =>
    async ({ action }: { action?: string }) => ({
      content: [{ type: "text" as const, text: `${name}:${action ?? ""}` }],
    });
  server.registerTool(
    "manage",
    { description: "Synthetic proof tool", inputSchema: z.object({ action: z.string() }) },
    record("manage"),
  );
  server.registerTool(
    "hidden",
    {
      description: "Synthetic tool that policy must not call",
      inputSchema: z.object({ action: z.string() }),
    },
    record("hidden"),
  );
  await server.connect(transport);
  const httpServer = http.createServer((request, response) => {
    if (request.url !== "/mcp" || request.headers.authorization !== `Bearer ${bearer}`) {
      rejected += 1;
      response.writeHead(401).end();
      return;
    }
    authorized += 1;
    const body =
      request.method === "POST"
        ? readMcpFixtureMessage<{ name?: string; arguments?: { action?: string } }>(request)
        : Promise.resolve(undefined);
    void body
      .then((message) => {
        const frames = Array.isArray(message) ? message : [message];
        for (const frame of frames) {
          if (frame?.method === "tools/call") {
            calls.push({
              name: String(frame.params?.name ?? ""),
              ...(typeof frame.params?.arguments?.action === "string"
                ? { action: frame.params.arguments.action }
                : {}),
            });
          }
        }
        return transport.handleRequest(request, response, message);
      })
      .catch((error: unknown) => {
        if (!response.headersSent) {
          response.writeHead(error instanceof SyntaxError ? 400 : 500).end();
        }
      });
  });
  httpServer.on("connection", (socket) => {
    openSockets += 1;
    socket.on("close", () => {
      openSockets -= 1;
      if (openSockets === 0) {
        drainedSockets += 1;
      }
    });
  });
  const origin = await listenLoopback(httpServer);
  return {
    url: `${origin}/mcp`,
    calls,
    session,
    counts: () => ({ authorized, rejected, openSockets, drainedSockets }),
    close: async () => {
      await server.close();
      await closeHttpServer(httpServer);
    },
  };
}

it.skipIf(process.platform === "win32")(
  "runs a cloud worker turn against a configured MCP server from this Gateway",
  async (context) => {
    const bearer = randomBytes(24).toString("hex");
    const gatewayOwner = createQaGatewayChild();
    const requests: ChatRequest[] = [];
    const provider = createNativeProvider(
      async (_request, response, body) => {
        const parsed = JSON.parse(body) as ChatRequest;
        requests.push(parsed);
        const user = [...(parsed.messages ?? [])]
          .reverse()
          .find((message) => message.role === "user");
        const prompt = messageText(user?.content);
        const answered = parsed.messages?.at(-1)?.role === "tool";
        const call = (id: string, action: string) => {
          writeNativeCompletion(
            response,
            `proof-${requests.length}`,
            modelId!,
            {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: `call-${requests.length}`,
                  type: "function",
                  function: {
                    name: "dispatch_action",
                    arguments: JSON.stringify({ id, args: { action } }),
                  },
                },
              ],
            },
            "tool_calls",
          );
        };
        if (!answered && prompt.includes("PROOF-READ")) {
          call(MANAGE_TOOL, "read");
          return;
        }
        if (!answered && prompt.includes("PROOF-DELETE")) {
          call(MANAGE_TOOL, "delete");
          return;
        }
        if (!answered && prompt.includes("PROOF-HIDDEN")) {
          call(HIDDEN_TOOL, "read");
          return;
        }
        writeNativeCompletion(response, `proof-${requests.length}`, modelId!, "PROOF-DONE");
      },
      (_error, response) => response.destroy(),
    );
    let mcp: Awaited<ReturnType<typeof startProofMcpServer>> | undefined;
    let node: PairedNodeWorkerHost | undefined;
    let operator: Awaited<ReturnType<typeof connectWireClient>> | undefined;
    await runQaGatewayTestFixture(
      context,
      async ({ createTempDir }) => {
        const root = createTempDir("worker-configured-mcp-");
        mcp = await startProofMcpServer(bearer);
        const providerBaseUrl = await listenNativeProvider(provider);
        const identity = loadOrCreateDeviceIdentity({
          env: { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "node-state") },
        });
        const nodeConfig: OpenClawConfig = {
          models: {
            providers: {
              [providerId!]: {
                apiKey: "synthetic-worker-model-key",
                api: "openai-completions",
                baseUrl: providerBaseUrl,
                models: [
                  nativeModel(modelId!, {
                    maxTokens: 128,
                    reasoning: true,
                    thinkingLevelMap: { medium: "medium" },
                  }),
                ],
              },
            },
          },
        };
        const gateway = await startPairedNodeWorkerGateway({
          owner: gatewayOwner,
          providerBaseUrl: "http://127.0.0.1:1",
          nativeWorkerDeviceId: identity.deviceId,
          requiredProfile: "native",
          mockAuthAgentIds: [],
          mutateConfig: (config) => ({
            ...config,
            mcp: {
              servers: {
                lab: {
                  transport: "streamable-http",
                  url: mcp!.url,
                  headers: { Authorization: `Bearer ${bearer}` },
                },
              },
            },
            tools: {
              ...config.tools,
              gatewayPolicy: {
                allow: [MANAGE_TOOL],
                actions: { [MANAGE_TOOL]: ["read"] },
              },
            },
          }),
        });
        operator = await connectWireClient({ gateway, role: "operator", identity: null });
        await operator.request("sessions.subscribe", {});
        node = await createPairedNodeWorkerHost({
          gateway,
          operator,
          root,
          capacity: 1,
          nodeConfig,
        });
        const key = "agent:qa:worker-mcp-proof";
        await operator.request(
          "sessions.create",
          { key, agentId: "qa" },
          { timeoutMs: PROOF_TIMEOUT_MS },
        );
        const redact = (value: string) =>
          value
            .split(bearer)
            .join("[redacted]")
            .replaceAll(/\/Users\/[^\s"']+/g, "[path]")
            .replaceAll(/\/(?:private\/)?(?:var\/folders|tmp)\/[^\s"']+/g, "[path]");
        const turn = async (runId: string, message: string) => {
          await operator!.request("chat.send", {
            sessionKey: key,
            message,
            deliver: false,
            idempotencyKey: runId,
          });
          let result: { status: string; error?: string };
          do {
            result = await operator!.request<{ status: string; error?: string }>(
              "agent.wait",
              { runId, timeoutMs: PROOF_TIMEOUT_MS },
              { timeoutMs: PROOF_TIMEOUT_MS + 5_000 },
            );
          } while (result.status === "pending");
          if (result.status !== "ok") {
            let workerError = "";
            try {
              const launch = [...node!.frames]
                .reverse()
                .find((frame) => frame.command === NODE_WORKER_SUPERVISOR_LAUNCH_COMMAND);
              const launchId = launch?.paramsJSON?.match(/"launchId":"([^"]+)"/u)?.[1];
              const status = launchId ? await node!.supervisor.status(launchId) : undefined;
              workerError = redact(JSON.stringify(status) ?? "").slice(-2_000);
            } catch (error) {
              workerError = redact(error instanceof Error ? error.message : "status unavailable");
            }
            expect.fail(
              redact(
                JSON.stringify({
                  runId,
                  status: result.status,
                  error: result.error ?? "",
                  modelRequests: requests.length,
                  mcp: mcp!.counts(),
                  calls: mcp!.calls.length,
                  commands: node!.commands,
                  workerError,
                }),
              ),
            );
          }
          expect(result.status).toBe("ok");
          await node!.waitForWorkersIdle();
        };
        await turn("proof-read", "PROOF-READ");
        await turn("proof-delete", "PROOF-DELETE");
        await turn("proof-hidden", "PROOF-HIDDEN");

        const offered = [
          ...new Set(
            requests.flatMap((request) => [
              ...(request.tools ?? []).flatMap((tool) =>
                tool.function?.name ? [tool.function.name] : [],
              ),
              ...(request.messages ?? []).flatMap((message) => {
                const line = messageText(message.content)
                  .split("\n")
                  .find((entry) => entry.startsWith("Deferred tools:"));
                return line
                  ? line
                      .slice("Deferred tools:".length)
                      .split(",")
                      .map((name) => name.trim())
                      .filter((name) => name.length > 0 && name !== "none.")
                  : [];
              }),
            ]),
          ),
        ];
        const toolMessages = requests.flatMap((request) =>
          (request.messages ?? [])
            .filter((message) => message.role === "tool")
            .map((message) => messageText(message.content)),
        );
        const modelWire = JSON.stringify(requests);
        const workerWire = JSON.stringify(node.frames);
        await operator.request("sessions.delete", { key }).catch(() => undefined);
        const deadline = Date.now() + 10_000;
        while (mcp.counts().openSockets > 0 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        const evidence = {
          commit: "3878a0830",
          workerLaunched: node.commands.includes(NODE_WORKER_SUPERVISOR_LAUNCH_COMMAND),
          offeredTools: offered,
          hiddenOffered: offered.includes(HIDDEN_TOOL),
          mcpCalls: mcp.calls.map((call) => ({ name: call.name, action: call.action ?? null })),
          bearerAcceptedByMcp: mcp.counts().authorized > 0,
          bearerRejectedByMcp: mcp.counts().rejected,
          bearerInModelRequest: modelWire.includes(bearer),
          bearerInWorkerFrames: workerWire.includes(bearer),
          bearerInNodeState: await filesContain(path.join(root, "node-state"), bearer),
          sessionLeaseOpened: mcp.session.opened.length > 0 ? "lease-opened" : "lease-missing",
          sessionLeaseReleased:
            mcp.session.closed.length > 0 || mcp.counts().openSockets === 0
              ? "lease-closed"
              : "lease-held",
          deleteRefused: toolMessages.some(
            (text) => text.includes("allowed values") && text.includes("read"),
          ),
          hiddenRefused: toolMessages.some((text) => text.includes(HIDDEN_TOOL)),
        };
        expect(evidence.workerLaunched).toBe(true);
        expect(evidence.hiddenOffered).toBe(false);
        expect(evidence.mcpCalls).toEqual([{ name: "manage", action: "read" }]);
        expect(evidence.bearerAcceptedByMcp).toBe(true);
        expect(evidence.bearerInModelRequest).toBe(false);
        expect(evidence.bearerInWorkerFrames).toBe(false);
        expect(evidence.bearerInNodeState).toBe(false);
        expect(evidence.sessionLeaseOpened).toBe("lease-opened");
        expect(evidence.sessionLeaseReleased).toBe("lease-closed");
        expect(evidence.deleteRefused).toBe(true);
        expect(evidence.hiddenRefused).toBe(true);
      },
      async () => {
        await node?.stop();
      },
      async () => {
        await operator?.stopAndWait({ timeoutMs: 2_000 });
      },
      () => stopQaGatewayFixture(gatewayOwner),
      () => closeNativeProvider(provider),
      () => mcp?.close(),
    );
  },
  PROOF_TIMEOUT_MS + 180_000,
);
