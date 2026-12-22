import { createServer } from "node:http";
import { text as consumeText } from "node:stream/consumers";
import type { RealtimeVoiceTool } from "openclaw/plugin-sdk/realtime-voice";
import { WebSocketServer } from "openclaw/plugin-sdk/websocket-runtime";
import { afterEach, assert, describe, expect, it, onTestFinished, vi } from "vitest";
import { listenOnLoopback } from "../test-support/hanging-loopback-server.js";
import { buildGoogleRealtimeVoiceProvider } from "./realtime-voice-provider.js";

const LIVE = "gemini-4-live";
const TRANSLATE = "gemini-4-live-translate";
const BIDI = "ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const PERSONA = "You are a friendly assistant.";
const TOOLS: RealtimeVoiceTool[] = [
  {
    type: "function",
    name: "lookup",
    description: "Look up an item",
    parameters: { type: "object", properties: {} },
  },
];

// Only the remote peer is replaced. The plugin and the pinned SDK build both requests.
async function listenForGoogle() {
  const posts: { method?: string; url?: string; body: string }[] = [];
  const upgrades: string[] = [];
  const frames: unknown[] = [];
  const server = createServer((req, res) => {
    void consumeText(req).then((body) => {
      posts.push({ method: req.method, url: req.url, body });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ name: "auth_tokens/local-session" }));
    });
  });
  const sockets = new WebSocketServer({ server, maxPayload: 64 * 1024 });
  sockets.on("connection", (ws, req) => {
    // The SDK may include a doubled leading slash before the service path.
    upgrades.push((req.url ?? "").replace(/\?.*$/, "").replace(/^\/+/, ""));
    ws.addEventListener(
      "message",
      ({ data }) => {
        frames.push(data);
        ws.send('{"setupComplete":{}}');
      },
      { once: true },
    );
  });
  const port = await listenOnLoopback(server);
  vi.stubEnv("GOOGLE_GEMINI_BASE_URL", `http://127.0.0.1:${port}`);
  vi.stubEnv("GOOGLE_GENAI_USE_ENTERPRISE", "false");
  vi.stubEnv("GOOGLE_GENAI_USE_VERTEXAI", "false");
  onTestFinished(async () => {
    for (const ws of sockets.clients) {
      ws.terminate();
    }
    sockets.close();
    await server[Symbol.asyncDispose]();
  });
  return { posts, upgrades, frames };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe.each(["relay", "browser token"] as const)("Google Live %s wire setup", (transport) => {
  async function capture(
    model: string,
    config: Record<string, unknown>,
    wire: Awaited<ReturnType<typeof listenForGoogle>>,
  ) {
    const provider = buildGoogleRealtimeVoiceProvider();
    const req = {
      providerConfig: { apiKey: "local-wire-fixture", model, ...config },
      instructions: PERSONA,
      tools: TOOLS,
    };
    if (transport === "relay") {
      const bridge = provider.createBridge({ ...req, onAudio: vi.fn(), onClearAudio: vi.fn() });
      try {
        await bridge.connect();
      } finally {
        await bridge.close();
      }
      expect(wire.upgrades).toEqual([BIDI]);
      expect(wire.frames).toHaveLength(1);
      const [raw] = wire.frames;
      assert(typeof raw === "string", "expected a Live setup text frame");
      const frame: { setup: unknown } = JSON.parse(raw);
      return frame.setup;
    }
    const result = await provider.createBrowserSession?.(req);
    expect(wire.posts).toMatchObject([{ method: "POST", url: "/v1beta/auth_tokens" }]);
    const [post] = wire.posts;
    assert(post, "missing token request");
    const token: { uses: number; bidiGenerateContentSetup: unknown; fieldMask?: string } =
      JSON.parse(post.body);
    expect(token.uses).toBe(1);
    assert(result?.transport === "provider-websocket");
    expect(result).toMatchObject({
      clientSecret: "auth_tokens/local-session",
      websocketUrl: `wss://generativelanguage.googleapis.com/${BIDI}Constrained`,
    });
    if (model === TRANSLATE) {
      // Constraints with no fieldMask lock the entire setup; [] would lock only populated fields.
      expect(token).not.toHaveProperty("fieldMask");
      const setup = { model: `models/${model}` };
      expect([
        { setup },
        {
          setup: {
            ...setup,
            generationConfig: { responseModalities: ["AUDIO"] },
            inputAudioTranscription: {},
            outputAudioTranscription: {},
          },
        },
      ]).toContainEqual(result.initialMessage);
    }
    return token.bidiGenerateContentSetup;
  }

  it.each([LIVE, "gemini-live-1"])(
    "serializes proactive video and level-only thinking for %s",
    async (model) => {
      const setup = await capture(
        model,
        { proactiveVideo: true, thinkingLevel: "high", thinkingBudget: 1024 },
        await listenForGoogle(),
      );
      expect(setup).toMatchObject({
        model: `models/${model}`,
        proactivity: { proactiveAudio: true, proactiveVideo: true },
        realtimeInputConfig: { turnCoverage: "TURN_INCLUDES_AUDIO_ACTIVITY_AND_ALL_VIDEO" },
        generationConfig: {
          responseModalities: ["AUDIO"],
          thinkingConfig: { thinkingLevel: "HIGH" },
        },
      });
      expect(setup).not.toHaveProperty("generationConfig.thinkingConfig.thinkingBudget");
    },
  );

  it("rejects proactive video with only-activity coverage before sending any request", async () => {
    const wire = await listenForGoogle();
    await expect(
      capture(LIVE, { proactiveVideo: true, turnCoverage: "only-activity" }, wire),
    ).rejects.toThrow(/coverage|activity/i);
    expect(wire.upgrades).toEqual([]);
    expect(wire.posts).toEqual([]);
  });

  it("defaults to English without echo, preset voice, assistant persona, or tools", async () => {
    const setup = await capture(TRANSLATE, {}, await listenForGoogle());
    expect(setup).toMatchObject({
      model: "models/gemini-4-live-translate",
      generationConfig: {
        responseModalities: ["AUDIO"],
        translationConfig: { targetLanguageCode: "en", echoTargetLanguage: false },
      },
    });
    expect(setup).not.toHaveProperty("generationConfig.speechConfig");
    expect(setup).not.toHaveProperty("systemInstruction");
    expect(setup).not.toHaveProperty("tools");
  });

  it("sends only the chosen translation instruction and honors explicit voice and echo", async () => {
    const instruction = "Preserve proper nouns.";
    const setup = await capture(
      TRANSLATE,
      {
        targetLanguageCode: "fr",
        echoTargetLanguage: true,
        voice: "Puck",
        translationInstruction: instruction,
      },
      await listenForGoogle(),
    );
    expect(setup).toMatchObject({
      model: "models/gemini-4-live-translate",
      systemInstruction: { parts: [{ text: instruction }] },
      generationConfig: {
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Puck" } } },
        translationConfig: { targetLanguageCode: "fr", echoTargetLanguage: true },
      },
    });
    expect(setup).not.toHaveProperty("tools");
  });
});
