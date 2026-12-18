import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { closeProvider, listenProvider } from "./gateway-provider-fixture.test-support.js";
import {
  createProductState,
  productModelConfig,
  productProvider,
} from "./server.chat-product.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

it(
  "confirms only the accepted audio turn and never replays its clip",
  { timeout: 120000 },
  async () => {
    const state = await createProductState("dictation-proof");
    vi.stubEnv("OPENCLAW_TEST_FAST", "0");
    const requests: string[] = [];
    const errors: unknown[] = [];
    const release = createDeferred();
    const interrupt = createDeferred();
    const server = productProvider(errors, async (body, res) => {
      requests.push(body);
      if (requests.length === 1) {
        await release.promise;
      }
      if (requests.length === 3) {
        res.writeHead(503).end("unavailable");
        return;
      }
      if (requests.length === 4) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.flushHeaders();
        await interrupt.promise;
        res.destroy();
        return;
      }
      writeOpenAiResponsesText(res, {
        text: "Acknowledged.",
        messageId: randomUUID(),
        responseId: randomUUID(),
      });
    });
    let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined;
    try {
      const provider = buildMockOpenAiResponsesProvider(
        await listenProvider(server),
        "dictation-proof",
      );
      provider.config.models[0].input = ["text", "audio"];
      provider.config.models.push({
        ...provider.config.models[0],
        id: "text-backup",
        name: "Text backup",
        input: ["text"],
      });
      const model = productModelConfig(state.workspaceDir, provider);
      const token = "synthetic-dictation";
      const origin = "http://localhost:43121";
      const cfg = {
        agents: {
          defaults: {
            ...model.defaults,
            model: { ...model.defaults.model, fallbacks: [`${provider.providerId}/text-backup`] },
            utilityModel: "",
          },
        },
        models: model.models,
        plugins: { enabled: false, slots: { memory: "none" } },
        tools: { profile: "minimal" },
        gateway: { auth: { mode: "token", token }, controlUi: { allowedOrigins: [origin] } },
      };
      const start = () =>
        startGatewayWithClient({
          cfg,
          configPath: state.configPath,
          token,
          origin,
          clientName: "openclaw-control-ui",
          mode: "webchat",
          scopes: ["operator.admin", "operator.read", "operator.write"],
        });
      gateway = await start();
      await gateway.server.startupSettled;
      let { client } = gateway;
      const sessionKey = "agent:main:dictation-proof";
      await client.request("sessions.create", { key: sessionKey, agentId: "main" });
      const history = async () =>
        JSON.stringify(await client.request("chat.history", { sessionKey }));
      const pcmBytes = 5 * 60 * 8000 * 2;
      const wav = Buffer.alloc(44 + pcmBytes);
      wav.write(
        "524946460000000057415645666d74201000000001000100401f0000803e0000020010006461746100000000",
        "hex",
      );
      wav.writeUInt32LE(wav.length - 8, 4);
      wav.writeUInt32LE(pcmBytes, 40);
      wav.writeInt16LE(32767, wav.length - 2);
      const wavBase64 = wav.toString("base64");
      const send = (audio: boolean) =>
        client.request<{ runId: string }>("chat.send", {
          sessionKey,
          message: "Exactly",
          deliver: false,
          idempotencyKey: randomUUID(),
          ...(audio ? { dictationAudio: { wavBase64 } } : {}),
        });
      const wait = (runId: string) =>
        client.request("agent.wait", { runId, timeoutMs: 30000 }, { timeoutMs: 35000 });
      expect(
        await client.request("chat.dictationSupport", { sessionKey }),
        `after ${requests.length} requests`,
      ).toEqual({
        supported: true,
      });
      const first = await send(true);
      await vi.waitFor(() => expect(requests.length).toBe(1), { timeout: 30000 });
      expect(requests[0]?.split(wavBase64)).toHaveLength(2);
      expect(await history()).not.toContain("dictationAudioSent");
      release.resolve();
      expect(await wait(first.runId)).toMatchObject({ status: "ok" });
      await vi.waitFor(
        async () => expect((await history()).includes("dictationAudioSent")).toBe(true),
        { timeout: 10000 },
      );
      const second = await send(false);
      expect(await wait(second.runId)).toMatchObject({ status: "ok" });
      expect(requests).toHaveLength(2);
      expect(requests[1]).not.toContain(wavBase64);
      const idle = () =>
        vi.waitFor(
          async () =>
            expect(
              await client.request("chat.dictationSupport", { sessionKey }),
              `after ${requests.length} requests`,
            ).toEqual({
              supported: true,
            }),
          { timeout: 15000 },
        );
      await idle();
      const rejected = await send(true);
      expect(await wait(rejected.runId)).toMatchObject({ status: "error" });
      expect(requests).toHaveLength(3);
      await idle();
      const cancelled = await send(true);
      await vi.waitFor(() => expect(requests.length).toBe(4), { timeout: 15000 });
      expect(
        await client.request("chat.abort", { sessionKey, runId: cancelled.runId }),
      ).toMatchObject({ aborted: true });
      interrupt.resolve();
      expect(await client.request("chat.dictationSupport", { sessionKey })).toEqual({
        supported: false,
      });
      const recovery = await send(false);
      expect(await wait(recovery.runId)).toMatchObject({ status: "ok" });
      expect(requests[4]).not.toContain(wavBase64);
      await idle();
      expect((await history()).split("dictationAudioSent")).toHaveLength(2);
      await disconnectGatewayClient(client);
      await gateway.server.close({ reason: "restart proof" });
      gateway = undefined;
      gateway = await start();
      await gateway.server.startupSettled;
      client = gateway.client;
      expect(requests).toHaveLength(5);
      const stored = await history();
      expect(stored).not.toContain(wavBase64);
      expect(stored.split("dictationAudioSent")).toHaveLength(2);
      expect(errors).toEqual([]);
    } finally {
      interrupt.resolve();
      release.resolve();
      if (gateway) {
        await disconnectGatewayClient(gateway.client);
        await gateway.server.close({ reason: "dictation proof" });
      }
      await closeProvider(server);
      await state.cleanup();
    }
  },
);
