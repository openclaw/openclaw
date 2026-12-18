import fs from "node:fs/promises";
import path from "node:path";
import { type OpenClawConfig, upsertAuthProfileAsync } from "openclaw/plugin-sdk/provider-auth";
import { withStateDirEnv } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import { buildXaiRealtimeVoiceProvider } from "./realtime-voice-provider.js";
import { buildXaiSpeechProvider } from "./speech-provider.js";

const { FakeWebSocket } = await vi.hoisted(() => import("./realtime-voice-socket.test-support.js"));

// mock-isolation: Intercept the final transport; credential selection uses the real auth store.
vi.mock("./ws-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ws-runtime.js")>()),
  WebSocket: FakeWebSocket,
}));

const selectedProfile = "xai:voice";
const missingProfile = "xai:missing";
const incompatibleProfile = "openai:other";
const baseUrl = "http://xai-voice.invalid/v1";
const cfgKey = "fixture-direct";
const selectedBearer = "fixture-selected";

afterEach(() => {
  FakeWebSocket.instances = [];
  FakeWebSocket.onCreate = undefined;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function withVoiceCredentials(
  run: (fixture: { cfg: OpenClawConfig; http: string[] }) => Promise<void>,
) {
  await withStateDirEnv("xai-voice-pin-", async ({ tempRoot, stateDir }) => {
    const agentDir = path.join(stateDir, "agents", "main", "agent");
    await fs.mkdir(agentDir, { recursive: true });
    vi.stubEnv("HOME", tempRoot);
    vi.stubEnv("OPENCLAW_HOME", tempRoot);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(stateDir, "openclaw.json"));
    vi.stubEnv("OPENCLAW_AGENT_DIR", agentDir);
    vi.stubEnv("XAI_API_KEY", "fixture-ambient");
    vi.stubEnv("XAI_BASE_URL", undefined);
    const cfg = { agents: { defaults: { workspace: tempRoot }, entries: { main: { agentDir } } } };
    await upsertAuthProfileAsync({
      agentDir,
      profileId: selectedProfile,
      credential: {
        provider: "xai",
        type: "oauth",
        access: selectedBearer,
        refresh: "fixture-refresh",
        expires: Date.now() + 60 * 60 * 1000,
      },
    });
    await upsertAuthProfileAsync({
      agentDir,
      profileId: "xai:alternate",
      credential: { provider: "xai", type: "api_key", key: "fixture-other-xai" },
    });
    await upsertAuthProfileAsync({
      agentDir,
      profileId: incompatibleProfile,
      credential: { provider: "openai", type: "api_key", key: "fixture-wrong-provider" },
    });

    const http: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const request = new Request(input, init);
        expect(request.url).toBe(`${baseUrl}/tts`);
        http.push(request.headers.get("authorization") ?? "");
        return new Response("fixture-audio", { headers: { "content-type": "audio/mpeg" } });
      }),
    );
    FakeWebSocket.onCreate = (socket) => {
      setImmediate(() => {
        socket.open();
        socket.emitServer({ type: "session.updated" });
      });
    };
    await run({ cfg, http });
  });
}

const cases = [
  [selectedProfile, selectedBearer],
  [undefined, cfgKey],
  [missingProfile, undefined],
  [incompatibleProfile, undefined],
] as const;

it.each(cases)(
  "xAI TTS uses only the selected credential (profile %s)",
  async (profileId, bearer) => {
    await withVoiceCredentials(async ({ cfg, http }) => {
      const speech = buildXaiSpeechProvider();
      const timeoutMs = 5_000;
      if (!speech.resolveConfig || !speech.isConfiguredAsync) {
        throw new Error("xAI speech is missing config or readiness");
      }
      const providerConfig = speech.resolveConfig({
        cfg,
        timeoutMs,
        rawConfig: { providers: { xai: { apiKey: cfgKey, baseUrl, profileId } } },
      });
      const synthesis = speech.synthesize({
        cfg,
        timeoutMs,
        text: "fixture",
        target: "audio-file",
        providerConfig,
      });
      if (bearer) {
        await synthesis;
      } else {
        await expect(synthesis).rejects.toThrow(/profile/i);
      }
      expect(http).toEqual(bearer ? [`Bearer ${bearer}`] : []);
      expect(await speech.isConfiguredAsync({ cfg, timeoutMs, providerConfig })).toBe(
        Boolean(bearer),
      );
    });
  },
);

it.each(cases)(
  "xAI realtime Talk uses only the selected credential (profile %s)",
  async (profileId, bearer) => {
    await withVoiceCredentials(async ({ cfg }) => {
      const provider = buildXaiRealtimeVoiceProvider();
      const agentId = "main";
      if (!provider.resolveConfigAsync || !provider.isConfiguredAsync) {
        throw new Error("xAI realtime Talk is missing config or readiness");
      }
      const providerConfig = await provider.resolveConfigAsync({
        cfg,
        rawConfig: { apiKey: cfgKey, baseUrl, profileId },
      });
      const bridge = provider.createBridge({
        cfg,
        agentId,
        providerConfig,
        onAudio: vi.fn(),
        onClearAudio: vi.fn(),
      });
      try {
        const connection = bridge.connect();
        if (bearer) {
          await connection;
        } else {
          await expect(connection).rejects.toThrow(/profile/i);
        }
        expect(
          FakeWebSocket.instances.map((socket) => socket.options?.headers?.Authorization),
        ).toEqual(bearer ? [`Bearer ${bearer}`] : []);
        expect(await provider.isConfiguredAsync({ cfg, agentId, providerConfig })).toBe(
          Boolean(bearer),
        );
      } finally {
        await bridge.close();
      }
    });
  },
);
