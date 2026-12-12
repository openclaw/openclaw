import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createServer } from "node:http";
import { Readable, Writable } from "node:stream";
import {
  PROTOCOL_VERSION,
  client as createClientApp,
  methods,
  ndJsonStream,
  type Client,
} from "@agentclientprotocol/sdk";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import { closeHttpServer, listenLoopback } from "../../test/helpers/gateway-integration-fixtures.js";
import { createOpenAiResponsesModelConfig } from "../../test/helpers/openai-responses-model-fixture.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../test/helpers/openclaw-test-instance.js";

const modelId = "gpt-acp-retention-proof";
const modelRef = `mock-openai/${modelId}`;
const REPLY = "retention proof reply";

type AcpConnection = {
  agent: Client;
  child: ChildProcessWithoutNullStreams;
  chunks: string[];
};

async function connectAcp(instance: OpenClawTestInstance): Promise<AcpConnection> {
  const child = spawn(process.execPath, [...(await instance.entrypoint()), "acp"], {
    cwd: process.cwd(),
    env: instance.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const chunks: string[] = [];
  const output = Readable.toWeb(child.stdout) as Parameters<typeof ndJsonStream>[1];
  const { agent } = createClientApp()
    .onNotification(methods.client.session.update, ({ params: { update } }) => {
      if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
        chunks.push(update.content.text);
      }
    })
    .onRequest(methods.client.session.requestPermission, () => ({
      outcome: { outcome: "cancelled" },
    }))
    .connect(ndJsonStream(Writable.toWeb(child.stdin), output));
  await agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION });
  return { agent, child, chunks };
}

async function closeAcp(connection: AcpConnection | undefined): Promise<void> {
  if (!connection || connection.child.exitCode !== null || connection.child.signalCode !== null) {
    return;
  }
  connection.child.stdin.end();
  await new Promise<void>((resolve) => connection.child.once("close", () => resolve()));
}

async function gatewayRows(instance: OpenClawTestInstance, search: string) {
  const result = await instance.cli([
    "gateway",
    "call",
    "sessions.list",
    "--json",
    "--params",
    JSON.stringify({ search, limit: 20 }),
  ]);
  expect(result.code, result.stderr).toBe(0);
  const parsed = JSON.parse(result.stdout) as {
    sessions?: Array<Record<string, unknown>>;
    data?: { sessions?: Array<Record<string, unknown>> };
  };
  return parsed.sessions ?? parsed.data?.sessions ?? [];
}

it(
  "explicit bridge session survives retention pressure and reopens",
  { timeout: 180_000 },
  async ({ signal }) => {
    let instance: OpenClawTestInstance | undefined;
    let first: AcpConnection | undefined;
    let second: AcpConnection | undefined;
    const provider = createServer((request, response) => {
      request.resume();
      if (request.method !== "POST" || request.url !== "/v1/responses") {
        response.writeHead(404).end();
        return;
      }
      writeOpenAiResponsesText(response, {
        text: REPLY,
        messageId: "msg_retention_proof",
        responseId: "resp_retention_proof",
      });
    });

    try {
      const providerUrl = await listenLoopback(provider);
      const config = createOpenAiResponsesModelConfig({
        baseUrl: providerUrl,
        providerId: "mock-openai",
        modelId,
        reasoning: false,
        toolProfile: "full",
      });
      const defaults = expectDefined(config.agents?.defaults, "provider fixture agent defaults");
      defaults.workspace = process.cwd();
      defaults.models = { [modelRef]: { params: { transport: "sse", openaiWsWarmup: false } } };
      config.tools = { codeMode: { enabled: false }, toolSearch: false };
      config.session = {
        maintenance: { mode: "enforce", pruneAfter: "1s", maxEntries: 2 },
      };
      instance = await createOpenClawTestInstance({
        name: "acp-retention-proof",
        config,
        env: {
          OPENCLAW_TEST_MINIMAL_GATEWAY: "0",
          OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
        },
      });
      await instance.startGateway();

      const explicitKey = "agent:main:acp-bridge:proof:root";
      first = await connectAcp(instance);

      const adoptKey = "agent:main:acp-bridge:proof:adopt";
      const adoptCwd = instance.stateDir;
      const adoptCreate = await instance.cli([
        "gateway",
        "call",
        "sessions.create",
        "--json",
        "--params",
        JSON.stringify({ key: adoptKey, cwd: adoptCwd }),
      ]);
      expect(adoptCreate.code, adoptCreate.stderr).toBe(0);
      const adoptSession = await first.agent.request(methods.agent.session.new, {
        cwd: process.cwd(),
        mcpServers: [],
        _meta: { sessionKey: adoptKey },
      });
      await first.agent.request(methods.agent.session.prompt, {
        sessionId: adoptSession.sessionId,
        prompt: [{ type: "text", text: "Reply on the adopted conversation." }],
      });
      const adoptedRows = await gatewayRows(instance, adoptKey);
      expect(adoptedRows).toHaveLength(1);
      expect(adoptedRows[0]?.pinnedAt ?? null).toBeNull();
      expect(adoptedRows[0]?.spawnedCwd ?? adoptedRows[0]?.spawnedWorkspaceDir).toBe(adoptCwd);
      console.log(
        `adopted key=${adoptKey} pinned=${adoptedRows[0]?.pinnedAt ?? null} cwd_preserved=${(adoptedRows[0]?.spawnedCwd ?? adoptedRows[0]?.spawnedWorkspaceDir) === adoptCwd}`,
      );

      const created = await first.agent.request(methods.agent.session.new, {
        cwd: process.cwd(),
        mcpServers: [],
        _meta: { sessionKey: explicitKey },
      });
      await first.agent.request(methods.agent.session.prompt, {
        sessionId: created.sessionId,
        prompt: [{ type: "text", text: "Reply for the retention proof." }],
      });

      const pinnedRows = await gatewayRows(instance, explicitKey);
      expect(pinnedRows).toHaveLength(1);
      expect(pinnedRows[0]?.pinnedAt).toBeTruthy();
      expect(
        pinnedRows[0]?.spawnedCwd ?? pinnedRows[0]?.spawnedWorkspaceDir,
      ).toBe(process.cwd());
      console.log(
        `explicit key=${explicitKey} pinnedAt=${pinnedRows[0]?.pinnedAt} cwd_set=${Boolean(pinnedRows[0]?.spawnedCwd ?? pinnedRows[0]?.spawnedWorkspaceDir)}`,
      );

      const fallback = await first.agent.request(methods.agent.session.new, {
        cwd: process.cwd(),
        mcpServers: [],
      });
      const fallbackKey = `acp-bridge:${fallback.sessionId}`;
      const fallbackRows = await gatewayRows(instance, fallbackKey);
      expect(fallbackRows).toHaveLength(1);
      expect(fallbackRows[0]?.pinnedAt ?? null).toBeNull();
      console.log(`fallback key=${fallbackKey} pinned=${fallbackRows[0]?.pinnedAt ?? null}`);

      await first.agent.request(methods.agent.session.new, {
        cwd: process.cwd(),
        mcpServers: [],
      });
      const cleanup = await instance.cli(["sessions", "cleanup", "--enforce", "--json"]);
      expect(cleanup.code, cleanup.stderr).toBe(0);

      const surviving = await gatewayRows(instance, explicitKey);
      expect(surviving).toHaveLength(1);
      expect(surviving[0]?.pinnedAt).toBeTruthy();
      const fallbackAfter = await gatewayRows(instance, fallbackKey);
      expect(fallbackAfter).toHaveLength(0);
      console.log(
        `cleanup explicit_rows=${surviving.length} explicit_pinned=${Boolean(surviving[0]?.pinnedAt)} fallback_rows=${fallbackAfter.length}`,
      );

      await closeAcp(first);
      first = undefined;
      second = await connectAcp(instance);
      await second.agent.request(methods.agent.session.load, {
        sessionId: created.sessionId,
        cwd: process.cwd(),
        mcpServers: [],
        _meta: { sessionKey: explicitKey },
      });
      expect(second.chunks.join("")).toContain(REPLY);
      console.log(`reopen reply_replayed=${second.chunks.join("").includes(REPLY)}`);
    } finally {
      await closeAcp(second);
      await closeAcp(first);
      provider.closeAllConnections();
      await instance?.cleanup();
      await closeHttpServer(provider);
      void signal;
    }
  },
);
