import { spawn } from "node:child_process";
import { addAbortListener, once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import {
  PROTOCOL_VERSION,
  client as createClientApp,
  methods,
  ndJsonStream,
} from "@agentclientprotocol/sdk";
import { rawDataToString } from "@openclaw/gateway-client/websocket-data";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, onTestFinished } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { GATEWAY_CLIENT_CAPS } from "../../packages/gateway-protocol/src/client-info.js";
import { acquireGatewayTestClient } from "../../test/helpers/gateway-client.js";
import {
  closeHttpServer,
  listenLoopback,
  readRequestText,
} from "../../test/helpers/gateway-integration-fixtures.js";
import { createOpenAiResponsesModelConfig } from "../../test/helpers/openai-responses-model-fixture.js";
import {
  writeOpenAiResponsesSse,
  writeOpenAiResponsesText,
} from "../../test/helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "../../test/helpers/openclaw-test-instance.js";
import {
  loadOrCreateDeviceIdentity,
  publicKeyRawBase64UrlFromPem,
} from "../infra/device-identity.js";
import { approveDevicePairing } from "../infra/device-pairing-approval.js";
import { requestDevicePairing } from "../infra/device-pairing.js";

const foregroundKey = "agent:main:acp-fanout-foreground";
const backgroundKey = "agent:main:acp-fanout-background";
const modelId = "gpt-acp-fanout";
const editorIdentity = "editor@example.test";

function completeText(response: ServerResponse, text: string) {
  writeOpenAiResponsesText(response, { text, messageId: "msg_fanout", responseId: "resp_fanout" });
}

function startStreamingReply(response: ServerResponse) {
  response.writeHead(200, { "content-type": "text/event-stream" });
  const send = (event: Record<string, unknown>) =>
    response.write(`data: ${JSON.stringify(event)}\n\n`);
  const item = { type: "message", id: "msg_reconnect", role: "assistant" };
  send({
    type: "response.output_item.added",
    output_index: 0,
    item: { ...item, status: "in_progress", content: [] },
  });
  send({
    type: "response.content_part.added",
    item_id: item.id,
    output_index: 0,
    content_index: 0,
    part: { type: "output_text", text: "", annotations: [] },
  });
  const delta = (text: string) =>
    send({
      type: "response.output_text.delta",
      item_id: item.id,
      output_index: 0,
      content_index: 0,
      delta: text,
    });
  delta("Before reconnect.");
  return {
    whileDisconnected: () => delta(" While disconnected."),
    afterReconnect: () => delta(" After reconnect."),
    finish: () => {
      const message = {
        ...item,
        status: "completed",
        content: [
          {
            type: "output_text",
            text: "Before reconnect. While disconnected. After reconnect.",
            annotations: [],
          },
        ],
      };
      send({ type: "response.output_item.done", output_index: 0, item: message });
      send({
        type: "response.completed",
        response: { id: "resp_reconnect", status: "completed", output: [message] },
      });
      response.end("data: [DONE]\n\n");
    },
  };
}

async function relayBridgeFrames(gatewayUrl: string) {
  const relay = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const frames: { event: string; sessionKey: unknown; bytes: number }[] = [];
  const subscribed = new Set<number>();
  let connectionCount = 0;
  let bridge: { client: WebSocket; upstream: WebSocket } | undefined;
  relay.on("connection", (client) => {
    const connection = ++connectionCount;
    const upstream = new WebSocket(gatewayUrl, {
      headers: {
        "x-forwarded-for": "203.0.113.10",
        "x-forwarded-proto": "https",
        "x-forwarded-user": editorIdentity,
        "x-openclaw-scopes": "operator.sessions.read,operator.sessions.write,operator.approvals",
      },
    });
    bridge = { client, upstream };
    const subscriptionRequests = new Set<unknown>();
    upstream.on("message", (bytes, binary) => {
      const text = rawDataToString(bytes);
      const frame = asOptionalRecord(JSON.parse(text));
      if (frame?.type === "event" && typeof frame.event === "string") {
        frames.push({
          event: frame.event,
          sessionKey: asOptionalRecord(frame.payload)?.sessionKey,
          bytes: Buffer.byteLength(text),
        });
      } else if (frame?.type === "res" && frame.ok && subscriptionRequests.delete(frame.id)) {
        subscribed.add(connection);
      }
      if (client.readyState === WebSocket.OPEN) {
        client.send(bytes, { binary });
      }
    });
    client.on("message", (bytes, binary) => {
      const frame = asOptionalRecord(JSON.parse(rawDataToString(bytes)));
      if (frame?.method === "sessions.messages.subscribe") {
        subscriptionRequests.add(frame.id);
      }
      if (upstream.readyState === WebSocket.OPEN) {
        upstream.send(bytes, { binary });
      }
    });
    upstream.on("error", () => client.terminate());
    client.on("close", () => upstream.terminate());
    upstream.on("close", () => client.terminate());
  });
  onTestFinished(async () => {
    for (const socket of relay.clients) {
      socket.terminate();
    }
    await new Promise<void>((resolve, reject) => {
      relay.close((err) => (err ? reject(err) : resolve()));
    });
  });
  await once(relay, "listening");
  const address = relay.address();
  if (!address || typeof address === "string") {
    throw new Error("ACP relay did not bind a loopback socket");
  }
  return {
    url: `ws://127.0.0.1:${address.port}`,
    frames,
    subscribed,
    async disconnect() {
      if (!bridge) {
        throw new Error("ACP bridge has no Gateway connection");
      }
      const closed = once(bridge.upstream, "close");
      bridge.client.terminate();
      await closed;
    },
  };
}

it(
  "scopes ACP output across active chats and restores the subscription during a live turn",
  {
    timeout: 120_000,
  },
  async ({ signal }) => {
    const approval = Promise.withResolvers<void>();
    const reconnect = Promise.withResolvers<ReturnType<typeof startStreamingReply>>();
    const provider = createServer((request, response) => {
      void readRequestText(request)
        .then((body) => {
          if (request.method !== "POST" || request.url !== "/v1/responses") {
            response.writeHead(404).end();
          } else if (body.includes("background fanout marker")) {
            completeText(response, "Background answer.");
          } else if (body.includes("cancel fanout marker")) {
            response.writeHead(200, { "content-type": "text/event-stream" });
            response.flushHeaders();
          } else if (body.includes("reconnect fanout marker")) {
            reconnect.resolve(startStreamingReply(response));
          } else if (body.includes('"type":"function_call_output"')) {
            completeText(response, "Foreground answer.");
          } else {
            writeOpenAiResponsesSse(response, [
              {
                type: "response.output_item.done",
                output_index: 0,
                item: {
                  type: "function_call",
                  id: "fc_fanout",
                  call_id: "call_fanout",
                  name: "exec",
                  arguments: JSON.stringify({ command: "printf acp-fanout", host: "gateway" }),
                },
              },
              {
                type: "response.completed",
                response: { id: "resp_fanout_tool", status: "completed" },
              },
            ]);
          }
        })
        .catch(() => response.destroy());
    });
    const providerUrl = await listenLoopback(provider);
    onTestFinished(() => closeHttpServer(provider));
    const config = createOpenAiResponsesModelConfig({
      baseUrl: providerUrl,
      providerId: "mock-openai",
      modelId,
      reasoning: false,
      toolProfile: "full",
    });
    const defaults = config.agents?.defaults;
    if (!defaults) {
      throw new Error("Missing test model defaults");
    }
    defaults.workspace = process.cwd();
    defaults.models = {
      [`mock-openai/${modelId}`]: { params: { transport: "sse", openaiWsWarmup: false } },
    };
    config.tools = {
      codeMode: { enabled: false },
      toolSearch: false,
      exec: { host: "gateway", security: "allowlist", ask: "always" },
    };
    config.gateway = {
      trustedProxies: ["127.0.0.1"],
      auth: {
        mode: "trusted-proxy",
        token: undefined,
        identityScopes: { [editorIdentity]: ["operator.admin"] },
        trustedProxy: {
          userHeader: "x-forwarded-user",
          requiredHeaders: ["x-forwarded-proto"],
          allowUsers: [editorIdentity],
          allowLoopback: true,
        },
      },
    };
    const instance = await createOpenClawTestInstance({
      name: "acp-event-fanout",
      config,
      env: { OPENCLAW_TEST_MINIMAL_GATEWAY: "0", OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" },
      signal,
    });
    onTestFinished(() => instance.cleanup());
    const legacyIdentity = loadOrCreateDeviceIdentity({
      path: join(instance.stateDir, "legacy", "client", "credentials.sqlite"),
    });
    for (const identity of [loadOrCreateDeviceIdentity({ env: instance.env }), legacyIdentity]) {
      const pairing = await requestDevicePairing(
        {
          deviceId: identity.deviceId,
          publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
          clientId: "cli",
          clientMode: "cli",
          platform: process.platform,
          role: "operator",
          scopes: ["operator.admin"],
        },
        instance.stateDir,
      );
      const approved = await approveDevicePairing(
        pairing.request.requestId,
        { callerScopes: ["operator.admin"] },
        instance.stateDir,
      );
      expect(approved?.status).toBe("approved");
    }
    await instance.startGateway();
    const relay = await relayBridgeFrames(instance.url);
    const legacyRelay = await relayBridgeFrames(instance.url);
    const backgroundFinished = Promise.withResolvers<void>();
    const legacy = await acquireGatewayTestClient(
      {
        url: legacyRelay.url,
        clientName: "cli",
        mode: "cli",
        clientVersion: "acp",
        caps: [GATEWAY_CLIENT_CAPS.TOOL_EVENTS, GATEWAY_CLIENT_CAPS.EXEC_APPROVALS],
        deviceIdentity: legacyIdentity,
        onEvent: ({ event, payload }) => {
          const data = asOptionalRecord(payload);
          if (event === "chat" && data?.sessionKey === backgroundKey && data.state === "final") {
            backgroundFinished.resolve();
          }
        },
      },
      { signal, timeoutMessage: "legacy client handshake", closeMessage: "legacy client closed" },
    );
    onTestFinished(() => legacy.stopAndWait());

    const child = spawn(process.execPath, [...(await instance.entrypoint()), "acp"], {
      cwd: process.cwd(),
      env: {
        ...instance.env,
        OPENCLAW_GATEWAY_URL: relay.url,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stderr.resume();
    const childClosed = once(child, "close");
    onTestFinished(async () => {
      using _ = addAbortListener(signal, () => child.kill("SIGKILL"));
      child.stdin.end();
      await childClosed;
    });

    const updates: string[] = [];
    const firstText = Promise.withResolvers<void>();
    const resumedText = Promise.withResolvers<void>();
    const permission = Promise.withResolvers<string[]>();
    const { agent } = createClientApp()
      .onNotification(methods.client.session.update, ({ params: { update } }) => {
        if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
          updates.push(update.content.text);
          if (update.content.text.includes("Before reconnect.")) {
            firstText.resolve();
          }
          if (update.content.text.includes("After reconnect.")) {
            resumedText.resolve();
          }
        } else if (update.sessionUpdate === "tool_call") {
          updates.push("tool started");
        } else if (
          update.sessionUpdate === "tool_call_update" &&
          (update.status === "completed" || update.status === "failed")
        ) {
          updates.push(`tool ${update.status}`);
        }
      })
      .onRequest(methods.client.session.requestPermission, async ({ params }) => {
        permission.resolve(params.options.map((option) => option.optionId));
        await approval.promise;
        return { outcome: { outcome: "selected", optionId: "deny" } };
      })
      .connect(
        ndJsonStream(
          Writable.toWeb(child.stdin),
          Readable.toWeb(child.stdout) as Parameters<typeof ndJsonStream>[1],
        ),
      );

    await agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION });
    await expect(legacy.request("sessions.resolve", { key: foregroundKey })).rejects.toThrow(
      "No session found",
    );
    const session = await agent.request(methods.agent.session.new, {
      cwd: process.cwd(),
      mcpServers: [],
      _meta: { sessionKey: foregroundKey },
    });
    expect(relay.subscribed.has(1)).toBe(true);
    await expect(legacy.request("sessions.resolve", { key: foregroundKey })).resolves.toMatchObject(
      {
        ok: true,
        key: foregroundKey,
      },
    );
    const prompt = (text: string) =>
      agent.request(methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text }],
      });

    const first = prompt("foreground fanout marker");
    expect(await permission.promise).toContain("deny");
    await legacy.request("chat.send", {
      sessionKey: backgroundKey,
      message: "background fanout marker",
      idempotencyKey: "background-fanout",
    });
    await backgroundFinished.promise;
    approval.resolve();
    expect(await first).toEqual({ stopReason: "end_turn" });
    expect(updates).toEqual([
      "tool started",
      expect.stringMatching(/^tool (completed|failed)$/),
      "Foreground answer.",
    ]);
    const legacyFrames = legacyRelay.frames.filter((frame) => frame.sessionKey === backgroundKey);
    expect(legacyFrames.map((frame) => frame.event)).toContain("agent");
    const foreignFrames = relay.frames.filter((frame) => frame.sessionKey === backgroundKey);
    const work = (frames: typeof legacyFrames) => {
      const counts: Record<string, { frames: number; bytes: number }> = {};
      for (const frame of frames) {
        const count = (counts[frame.event] ??= { frames: 0, bytes: 0 });
        count.frames++;
        count.bytes += frame.bytes;
      }
      return counts;
    };
    process.stdout.write(
      `ACP unrelated events ${JSON.stringify({ legacy: work(legacyFrames), scoped: work(foreignFrames) })}\n`,
    );
    expect(foreignFrames).toEqual([]);

    await agent.request(methods.agent.session.close, { sessionId: session.sessionId });
    await agent.request(methods.agent.session.load, {
      sessionId: foregroundKey,
      cwd: process.cwd(),
      mcpServers: [],
    });
    await agent.request(methods.agent.session.resume, {
      sessionId: foregroundKey,
      cwd: process.cwd(),
      mcpServers: [],
    });
    updates.length = 0;
    const second = agent.request(methods.agent.session.prompt, {
      sessionId: foregroundKey,
      prompt: [{ type: "text", text: "reconnect fanout marker" }],
    });
    await firstText.promise;
    await relay.disconnect();
    const stream = await reconnect.promise;
    stream.whileDisconnected();
    await expect.poll(() => relay.subscribed.has(2), { timeout: 10_000 }).toBe(true);
    stream.afterReconnect();
    await resumedText.promise;
    expect(updates.join("")).toBe("Before reconnect. While disconnected. After reconnect.");
    stream.finish();
    expect(await second).toEqual({ stopReason: "end_turn" });

    const third = agent.request(methods.agent.session.prompt, {
      sessionId: foregroundKey,
      prompt: [{ type: "text", text: "cancel fanout marker" }],
    });
    await expect
      .poll(
        async () => {
          const result = await legacy.request<{ session?: { hasActiveRun?: boolean } }>(
            "sessions.describe",
            { key: foregroundKey },
          );
          return result.session?.hasActiveRun;
        },
        { timeout: 10_000 },
      )
      .toBe(true);
    await agent.notify(methods.agent.session.cancel, { sessionId: foregroundKey });
    expect(await third).toEqual({ stopReason: "cancelled" });
  },
);
