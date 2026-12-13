import { once } from "node:events";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import { REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME } from "../../../talk/agent-consult-tool.js";
import { loadBundledPluginFacade } from "../../../test-utils/bundled-plugin-public-surface.js";
import { acquireTestPortBlock } from "../../../test-utils/port-claims.js";
import { useRelayFixtures } from "./fixture.test-support.js";
import { sendTalkRealtimeRelayAudio, submitTalkRealtimeRelayToolResult } from "./operations.js";
import { relaySessions } from "./state.js";

type RelayPayload = Record<string, unknown> & { talkEvent?: { turnId?: string } };
type WireFrame = {
  toolResponse?: { functionResponses?: { id?: string; willContinue?: boolean }[] };
};

// Only the remote peer is replaced. The Google plugin, the pinned SDK and the relay run as shipped.
async function listenForGoogleLive() {
  const claim = await acquireTestPortBlock({ offsets: [0] });
  const server = new WebSocketServer({ host: "127.0.0.1", port: claim.port });
  const frames: WireFrame[] = [];
  const connected = new Promise<WebSocket>((resolve) => {
    server.once("connection", resolve);
  });
  server.on("connection", (socket) => {
    socket.once("message", () => socket.send('{"setupComplete":{}}'));
    socket.on("message", (data) =>
      frames.push(JSON.parse((data as Buffer).toString("utf8")) as WireFrame),
    );
  });
  await once(server, "listening");
  vi.stubEnv("GOOGLE_GEMINI_BASE_URL", `http://127.0.0.1:${claim.port}`);
  vi.stubEnv("GOOGLE_GENAI_USE_ENTERPRISE", "false");
  vi.stubEnv("GOOGLE_GENAI_USE_VERTEXAI", "false");
  onTestFinished(async () => {
    for (const socket of server.clients) {
      socket.terminate();
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    await claim.release();
  });
  return { connected, frames };
}

async function loadGoogleRealtimeVoiceProvider() {
  const { default: plugin } = await loadBundledPluginFacade<{
    default: { register: (api: OpenClawPluginApi) => void };
  }>({ pluginId: "google", artifactBasename: "index.js" });
  const registerRealtimeVoiceProvider = vi.fn<OpenClawPluginApi["registerRealtimeVoiceProvider"]>();
  plugin.register(createTestPluginApi({ registerRealtimeVoiceProvider }));
  const provider = registerRealtimeVoiceProvider.mock.calls[0]?.[0];
  if (!provider || typeof provider === "function") {
    throw new Error("Expected the Google realtime voice provider");
  }
  return provider;
}

describe("Google Live through the talk realtime relay", () => {
  const createRelay = useRelayFixtures();
  afterEach(() => vi.unstubAllEnvs());

  // Frame order as recorded from gemini-3.8-live on 2026-12-06: the consult tool call ends the
  // question's turn, then Live speaks a filler and later the answer as plain serverContent.
  it("keeps the session when Live speaks after turnComplete while a consult is pending", async () => {
    const wire = await listenForGoogleLive();
    const broadcastToConnIds = vi.fn<(event: string, payload: RelayPayload) => void>();
    const { relaySessionId } = await createRelay({
      context: { broadcastToConnIds, broadcast: vi.fn(), logGateway: { warn: vi.fn() } } as never,
      provider: await loadGoogleRealtimeVoiceProvider(),
      providerConfig: { apiKey: "local-wire-fixture", model: "gemini-3.8-live" },
    });
    const target = { relaySessionId, connId: "conn-1" };
    const payloads = (type: string) =>
      broadcastToConnIds.mock.calls
        .map(([, payload]) => payload)
        .filter((payload) => payload.type === type);
    const turn = () => relaySessions.get(relaySessionId)?.harness.talk.activeTurnId;
    const spoken = () =>
      payloads("transcript")
        .filter((payload) => payload.role === "assistant" && payload.final === true)
        .map((payload) => ({ text: payload.text, turnId: payload.talkEvent?.turnId }));
    // Every wait fails on a relay error first, so a closed session reports its cause.
    const settled = (assertion: () => void) =>
      vi.waitFor(() => {
        expect(payloads("error")).toEqual([]);
        assertion();
      });
    const google = await wire.connected;
    const send = (message: object) => google.send(JSON.stringify(message));
    const speak = (text: string) => {
      send({
        serverContent: {
          outputTranscription: { text },
          modelTurn: {
            parts: [
              {
                inlineData: {
                  data: Buffer.alloc(9600, 1).toString("base64"),
                  mimeType: "audio/pcm;rate=24000",
                },
              },
            ],
          },
        },
      });
      send({ serverContent: { generationComplete: true } });
      send({ serverContent: { turnComplete: true } });
    };
    const microphone = () =>
      sendTalkRealtimeRelayAudio({
        ...target,
        audioBase64: Buffer.alloc(8192, 1).toString("base64"),
      });
    const toolResponses = () =>
      wire.frames.flatMap((frame) => frame.toolResponse?.functionResponses ?? []);
    await settled(() => expect(payloads("ready")).toHaveLength(1));

    await microphone();
    const questionTurnId = turn();
    expect(questionTurnId).toEqual(expect.any(String));
    send({
      toolCall: {
        functionCalls: [
          {
            id: "call-1",
            name: REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
            args: { question: "What is the capital of Australia?" },
          },
        ],
      },
    });
    send({ serverContent: { generationComplete: true } });
    send({ serverContent: { turnComplete: true } });
    await settled(() => {
      expect(payloads("toolCall")).toHaveLength(1);
      expect(toolResponses()).toEqual([
        expect.objectContaining({ id: "call-1", willContinue: true }),
      ]);
      expect(turn()).toBeUndefined();
    });
    const callId = payloads("toolCall")[0]?.callId as string;

    // No microphone frame arrived since the turn ended; nothing on the wire announces this turn.
    speak("Let me check that for you.");
    await settled(() => {
      expect(spoken()).toHaveLength(1);
      expect(turn()).toBeUndefined();
    });
    const fillerTurnId = spoken()[0]?.turnId;
    expect(fillerTurnId).toEqual(expect.any(String));
    expect(fillerTurnId).not.toBe(questionTurnId);
    expect(payloads("audio").at(-1)).toMatchObject({ talkEvent: { turnId: fillerTurnId } });

    await submitTalkRealtimeRelayToolResult({
      ...target,
      callId,
      result: { result: "The capital of Australia is Canberra." },
    });
    await settled(() =>
      expect(toolResponses().at(-1)).toEqual(
        expect.objectContaining({ id: "call-1", response: { result: expect.any(String) } }),
      ),
    );
    expect(toolResponses().at(-1)).not.toHaveProperty("willContinue");
    speak("The capital of Australia is Canberra.");
    await settled(() => {
      expect(spoken()).toHaveLength(2);
      expect(turn()).toBeUndefined();
    });

    await microphone();
    const nextTurnId = turn();
    speak("A spider has eight legs.");
    await settled(() => {
      expect(spoken()).toHaveLength(3);
      expect(turn()).toBeUndefined();
    });

    expect(spoken().map(({ text }) => text)).toEqual([
      "Let me check that for you.",
      "The capital of Australia is Canberra.",
      "A spider has eight legs.",
    ]);
    expect(spoken()[2]?.turnId).toBe(nextTurnId);
    expect(new Set([questionTurnId, fillerTurnId, spoken()[1]?.turnId, nextTurnId]).size).toBe(4);
    expect(payloads("error")).toEqual([]);
    expect(relaySessions.has(relaySessionId)).toBe(true);
  });
});
