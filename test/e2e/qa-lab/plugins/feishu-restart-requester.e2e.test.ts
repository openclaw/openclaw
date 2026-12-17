import fs from "node:fs/promises";
import { createServer, request as requestHttp } from "node:http";
import { Agent, request } from "node:https";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startFeishuServer, type ServerRequestEvent } from "@openclaw/crabline";
import { expect, it } from "vitest";
import {
  createQaGatewayChild,
  startQaMockOpenAiServer,
} from "../../../../extensions/qa-lab/api.js";
import {
  PROXY_FIXTURE_CERTIFICATE,
  PROXY_FIXTURE_KEY,
} from "../../../../src/test-helpers/proxy-tls-fixture.js";
import { writeOpenAiResponsesItem } from "../../../helpers/openai-responses-item.test-support.js";
import { writeOpenAiResponsesText } from "../../../helpers/openai-responses-sse.js";
import { runQaGatewayFixture, stopQaGatewayFixture } from "../../../helpers/qa-gateway-cleanup.js";

const repoRoot = path.resolve(import.meta.dirname, "../../../..");

it("resumes an interrupted Feishu owner DM under its saved sender after a process restart", async ({
  signal,
  onTestFinished,
}) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "feishu-restart-requester-"));
  const owner = createQaGatewayChild();
  const cleanups: Array<() => void | Promise<void>> = [];
  onTestFinished(() =>
    runQaGatewayFixture(
      () => stopQaGatewayFixture(owner),
      ...cleanups,
      () => fs.rm(directory, { recursive: true, force: true }),
    ),
  );
  const caPath = path.join(directory, "ca.pem");
  await fs.writeFile(caPath, PROXY_FIXTURE_CERTIFICATE);
  const agent = new Agent({ ca: PROXY_FIXTURE_CERTIFICATE });
  cleanups.push(() => agent.destroy());
  const connected = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const completed = Promise.withResolvers<ServerRequestEvent>();
  const events: ServerRequestEvent[] = [];
  const marker = "FEISHU-RESTART-COMPLETED";
  const senderId = "ou_restart_peer";
  const stage = (event: ServerRequestEvent) =>
    (event.body as { stage?: string } | undefined)?.stage;
  const server = await startFeishuServer({
    appId: "cli_0123456789abcdef",
    appSecret: "synthetic-restart-secret",
    botOpenId: "ou_restart_bot",
    tls: { key: PROXY_FIXTURE_KEY, cert: PROXY_FIXTURE_CERTIFICATE },
    onEvent: (event) => {
      events.push(event);
      if (stage(event) === "websocket.connected") {
        connected.resolve();
      }
      if (stage(event) === "outbound.accepted" && JSON.stringify(event.body).includes(marker)) {
        completed.resolve(event);
      }
    },
  });
  cleanups.push(() => server.close());
  const mock = await startQaMockOpenAiServer();
  cleanups.push(() => mock.stop());
  let providerCalls = 0;
  let ownerToolOutput: unknown;
  let resumedInput: unknown;
  const bridge = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (req.method === "POST" && req.url === "/v1/responses") {
        providerCalls += 1;
        if (providerCalls === 1) {
          entered.resolve();
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          input: Array<{ type?: string; output?: unknown }>;
        };
        if (providerCalls === 2) {
          resumedInput = body.input;
          writeOpenAiResponsesItem(res, "resp_restart_tool", {
            type: "function_call",
            call_id: "call_restart_terminal",
            name: "exec",
            arguments: JSON.stringify({
              title: "List terminals after restart",
              code: 'const terminal = (await catalog.search("terminal")).find((tool) => tool.toolName === "terminal"); return await terminal({ action: "list" });',
            }),
          });
          return;
        }
        ownerToolOutput = body.input.findLast((item) =>
          ["function_call_output", "custom_tool_call_output"].includes(item.type ?? ""),
        )?.output;
        writeOpenAiResponsesText(res, {
          text: marker,
          messageId: "msg_restart_completed",
          responseId: "resp_restart_completed",
        });
        return;
      }
      const upstream = requestHttp(
        new URL(req.url ?? "/", mock.baseUrl),
        {
          method: req.method,
          headers: { ...req.headers, host: new URL(mock.baseUrl).host },
        },
        (reply) => {
          res.writeHead(reply.statusCode ?? 500, reply.headers);
          reply.pipe(res);
        },
      );
      upstream.on("error", () => {
        if (!res.headersSent) {
          res.writeHead(502);
        }
        res.end();
      });
      res.on("close", () => upstream.destroy());
      upstream.end(Buffer.concat(chunks));
    });
  });
  cleanups.unshift(async () => {
    bridge.closeAllConnections();
    await new Promise<void>((resolve) => {
      bridge.close(() => resolve());
    });
  });
  await new Promise<void>((resolve) => {
    bridge.listen(0, "127.0.0.1", resolve);
  });
  const address = bridge.address();
  if (!address || typeof address === "string") {
    throw new Error("Provider bridge did not bind");
  }
  const model = "mock-openai/gpt-5.6-luna";
  const gateway = await owner.start({
    repoRoot,
    providerBaseUrl: `http://127.0.0.1:${address.port}/v1`,
    transportBaseUrl: mock.baseUrl,
    providerMode: "mock-openai",
    primaryModel: model,
    alternateModel: model,
    forcedRuntime: "openclaw",
    controlUiEnabled: false,
    enabledPluginIds: ["feishu"],
    runtimeEnvPatch: { NODE_EXTRA_CA_CERTS: caPath },
    mutateConfig: (cfg) => ({
      ...cfg,
      models: { ...cfg.models, catalogRefresh: { enabled: false } },
      update: { ...cfg.update, checkOnStart: false },
      commands: { ...cfg.commands, ownerAllowFrom: [`account:feishu:default:${senderId}`] },
      channels: {
        feishu: {
          enabled: true,
          connectionMode: "websocket",
          renderMode: "raw",
          typingIndicator: false,
          resolveSenderNames: false,
          dmPolicy: "allowlist",
          allowFrom: [senderId],
          accounts: {
            default: {
              appId: server.manifest.appId,
              appSecret: server.manifest.appSecret,
              domain: server.manifest.baseUrl,
            },
          },
        },
      },
    }),
  });
  expect(gateway.cfg.gateway?.auth?.mode).toBe("token");
  await connected.promise;
  const status = await new Promise<number>((resolve, reject) => {
    const req = request(
      server.manifest.endpoints.adminInboundUrl,
      {
        agent,
        method: "POST",
        signal,
        headers: {
          "content-type": "application/json",
          "x-crabline-admin-token": server.manifest.adminToken,
        },
      },
      (response) => {
        response.resume();
        response.once("error", reject);
        response.once("end", () => resolve(response.statusCode ?? 0));
      },
    );
    req.once("error", reject);
    req.end(
      JSON.stringify({
        messageId: "om_restart",
        eventId: "restart-event",
        chatId: "oc_restart",
        senderId,
        text: `reply exactly \`${marker}\``,
      }),
    );
  });
  expect(status).toBe(200);
  await entered.promise;
  expect(events.filter((event) => stage(event) === "outbound.accepted")).toHaveLength(0);
  const sessionKey = "agent:qa:main";
  expect(await gateway.call("sessions.list", { agentId: "qa", activeOnly: true })).toMatchObject({
    sessions: expect.arrayContaining([
      expect.objectContaining({ key: sessionKey, hasActiveRun: true }),
    ]),
  });
  const oldPid = gateway.pid;
  let savedEntry: unknown;
  await gateway.restartAfterStateMutation(async ({ stateDir }) => {
    const db = new DatabaseSync(path.join(stateDir, "agents/qa/agent/openclaw-agent.sqlite"), {
      readOnly: true,
    });
    try {
      const row = db
        .prepare("SELECT entry_json FROM session_nodes WHERE session_key = ?")
        .get(sessionKey);
      if (typeof row?.entry_json !== "string") {
        throw new Error("Interrupted DM was not saved");
      }
      savedEntry = JSON.parse(row.entry_json);
    } finally {
      db.close();
    }
  });
  expect(gateway.pid).not.toBe(oldPid);
  expect(savedEntry).toMatchObject({
    resumeAfterRestart: {
      operatorSource: {
        kind: "channel-owner",
        sender: { channelId: "feishu", accountId: "default", senderId },
      },
    },
  });
  expect((await completed.promise).body).toMatchObject({
    message: { chat_id: "oc_restart", body: { content: expect.stringContaining(marker) } },
  });
  expect(await gateway.call("chat.history", { sessionKey })).toMatchObject({
    messages: expect.arrayContaining([
      expect.objectContaining({
        role: "assistant",
        content: expect.arrayContaining([
          expect.objectContaining({
            type: "text",
            text: expect.stringContaining(marker),
          }),
        ]),
      }),
    ]),
  });
  expect(JSON.stringify(resumedInput)).toContain(marker);
  expect(JSON.stringify(ownerToolOutput)?.replaceAll("\\", "")).toMatch(/"sessions"\s*:\s*\[\]/);
  expect(events.filter((event) => stage(event) === "inbound.admitted")).toHaveLength(1);
  expect(providerCalls).toBeGreaterThanOrEqual(2);
}, 180_000);
