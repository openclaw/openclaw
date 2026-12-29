import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  isProviderAuthProfileConfiguredAsync,
  resolveProviderAuthProfileApiKey,
} from "openclaw/plugin-sdk/provider-auth";
import { createRealtimeTranscriptionWebSocketSession } from "openclaw/plugin-sdk/realtime-transcription-session";
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { rawDataToString } from "openclaw/plugin-sdk/webhook-ingress";
import { afterEach, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { buildDeepgramRealtimeTranscriptionProvider } from "./realtime-transcription-provider-factory.js";
import { createSocketServer } from "./websocket.test-support.js";

const savedKey = vi.fn<(lookup: object) => Promise<string | undefined>>();
const provider = buildDeepgramRealtimeTranscriptionProvider({
  createRealtimeTranscriptionWebSocketSession,
  isProviderAuthProfileConfiguredAsync: async (lookup) => (await savedKey(lookup)) !== undefined,
  resolveProviderAuthProfileApiKey: savedKey,
});
const savedKeyLookup = { provider: "deepgram", cfg: {}, profileTypes: ["api_key"] };

it("uses the current endpoint for each new stream without pinning an environment default", async () => {
  const first = await createSocketServer(() => {}, "/first");
  const second = await createSocketServer(() => {}, "/second");
  vi.stubEnv("DEEPGRAM_BASE_URL", first.baseUrl);
  const retained = provider.resolveConfig?.({ cfg: {}, rawConfig: { apiKey: "fixture" } }) ?? {};
  const explicit =
    provider.resolveConfig?.({
      cfg: {},
      rawConfig: { apiKey: "fixture", baseUrl: first.baseUrl },
    }) ?? {};
  expect(provider.local).toBeUndefined();
  const connect = async (providerConfig: typeof retained) => {
    const session = provider.createSession({ providerConfig });
    try {
      await session.connect();
    } finally {
      session.close();
    }
  };
  await connect(retained);
  vi.stubEnv("DEEPGRAM_BASE_URL", second.baseUrl);
  await connect(retained);
  await connect(explicit);
  expect(first.requests.map((row) => row.url.pathname)).toEqual(["/first/listen", "/first/listen"]);
  expect(second.requests.map((row) => row.url.pathname)).toEqual(["/second/listen"]);
  vi.stubEnv("DEEPGRAM_BASE_URL", undefined);
  expect(provider.local).toBe(false);
  expect(retained.baseUrl).toBeUndefined();
});

async function createScenario(onConnection: (ws: WebSocket) => void, endpointingMs?: number) {
  const { baseUrl, requests } = await createSocketServer(onConnection, "/deepgram/v1");
  const callbacks = {
    onPartial: vi.fn(),
    onTranscript: vi.fn(),
    onSpeechStart: vi.fn(),
    onClose: vi.fn(),
    onError: vi.fn<(error: Error) => void>(),
  };
  const session = provider.createSession({
    providerConfig: { apiKey: "dummy", baseUrl, endpointingMs },
    ...callbacks,
  });
  try {
    await session.connect();
  } catch (error) {
    session.close();
    throw error;
  }
  return {
    ...callbacks,
    session,
    requests,
    [Symbol.dispose]: () => session.close(),
    waitForDelivery: () =>
      vi.waitFor(() =>
        expect(callbacks.onError).toHaveBeenCalledExactlyOnceWith(new Error("frames delivered")),
      ),
  };
}

type Result = [text: string, final?: boolean, speechFinal?: boolean, fromFinalize?: boolean];
type Frame = Result | "SpeechStarted" | "UtteranceEnd" | "StaleUtteranceEnd";
function sendResult(ws: WebSocket, [text, final = false, end = false, flush = false]: Result) {
  ws.send(
    JSON.stringify({
      type: "Results",
      channel: { alternatives: [{ transcript: text }] },
      is_final: final,
      speech_final: end,
      from_finalize: flush,
    }),
  );
}

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  savedKey.mockReset();
});

it.each([undefined, "requested-model"])(
  "normalizes nested config and connects through an explicit HTTP base URL (request %j)",
  async (requestedModel) => {
    const { baseUrl, requests } = await createSocketServer(() => {}, "/deepgram/v1");
    const deepgram = {
      apiKey: "dg-key",
      baseUrl,
      model: "nova-3",
      language: "en-US",
      encoding: "g711_ulaw",
      sample_rate: "8000",
      interim_results: "true",
      endpointing: "500",
    };
    const providerConfig =
      provider.resolveConfig?.({
        cfg: {} as OpenClawConfig,
        rawConfig: { providers: { deepgram } },
        requestedModel,
      }) ?? {};
    const session = provider.createSession({ providerConfig });
    await session.connect();
    session.close();
    const { url, headers } = requests[0]!;
    expect(url.pathname).toBe("/deepgram/v1/listen");
    expect(url.searchParams.toString()).toBe(
      `model=${requestedModel ?? "nova-3"}&encoding=mulaw&sample_rate=8000&channels=1&interim_results=true&endpointing=500&utterance_end_ms=1000&language=en-US`,
    );
    expect(headers.authorization).toBe("Token dg-key");
  },
);

it.each([
  ["a key saved for Deepgram", {}, "", "Token saved-key"],
  ["the Voice Call key before a saved one", { apiKey: "config-key" }, "", "Token config-key"],
  ["DEEPGRAM_API_KEY before a saved one", {}, "env-key", "Token env-key"],
])("connects with %s", async (_name, keyConfig, envKey, authorization) => {
  vi.stubEnv("DEEPGRAM_API_KEY", envKey);
  savedKey.mockResolvedValue("saved-key");
  const { baseUrl, requests } = await createSocketServer(() => {}, "/deepgram/v1");
  const providerConfig = { ...keyConfig, baseUrl };
  expect(await provider.isConfiguredAsync?.({ cfg: {}, providerConfig })).toBe(
    authorization !== "Token saved-key",
  );
  expect(
    await provider.isConfiguredAsync?.({ cfg: {}, providerConfig, selectedExplicitly: true }),
  ).toBe(true);
  const session = provider.createSession({ cfg: {}, providerConfig });
  await session.connect();
  session.close();
  expect(requests[0]?.headers.authorization).toBe(authorization);
  expect(savedKey.mock.calls).toEqual(
    authorization === "Token saved-key" ? [[savedKeyLookup], [savedKeyLookup]] : [],
  );
});

it.each(["synthetic-model-route-key", "deepgram:model", "other:model"])(
  "keeps the saved streaming profile separate from model credential %s",
  async (apiKey) =>
    withOpenClawTestState({ env: { DEEPGRAM_API_KEY: undefined } }, async (state) => {
      await state.writeAuthProfiles({
        version: 1,
        profiles: {
          "deepgram:voice": { type: "api_key", provider: "deepgram", key: "synthetic-stream-key" },
          "deepgram:model": { type: "api_key", provider: "deepgram", key: "synthetic-bound-key" },
          "other:model": { type: "api_key", provider: "other", key: "synthetic-other-key" },
        },
      });
      const cfg: OpenClawConfig = {
        auth: { order: { deepgram: ["deepgram:voice", "deepgram:model"] } },
        models: {
          providers: {
            deepgram: {
              baseUrl: "https://model.example.test/v1",
              apiKey,
              auth: "api-key",
              models: [],
            },
          },
        },
      };
      await state.writeConfig(cfg);
      const { baseUrl, requests } = await createSocketServer(() => {}, "/stream");
      const actual = buildDeepgramRealtimeTranscriptionProvider({
        createRealtimeTranscriptionWebSocketSession,
        isProviderAuthProfileConfiguredAsync,
        resolveProviderAuthProfileApiKey,
      });
      const session = actual.createSession({ cfg, providerConfig: { baseUrl } });
      try {
        await session.connect();
        expect(requests).toHaveLength(1);
        expect(requests[0]?.url.pathname).toBe("/stream/listen");
        expect(requests[0]?.headers.authorization).toBe("Token synthetic-stream-key");
      } finally {
        session.close();
      }
    }),
);

it("reports a missing key when connecting", async () => {
  vi.stubEnv("DEEPGRAM_API_KEY", "");
  expect(await provider.isConfiguredAsync?.({ cfg: {}, providerConfig: {} })).toBe(false);
  const session = provider.createSession({ providerConfig: {} });
  await expect(session.connect()).rejects.toThrow(/^Deepgram API key missing$/);
  session.close();
});

const privateUrlConfig = { apiKey: "key", baseUrl: "ftp://host/secret" };
it.each([
  ["BASE_URL", "!", { apiKey: "key" }, /^Invalid Deepgram baseUrl: value is not a valid URL$/],
  ["BASE_URL", "", privateUrlConfig, /^(?!.*secret)Invalid Deepgram baseUrl: unsupported scheme/],
] as const)("validates DEEPGRAM_%s=%s", (env, value, providerConfig, error) => {
  vi.stubEnv(`DEEPGRAM_${env}`, value);
  expect(() => provider.createSession({ providerConfig })).toThrow(error);
});

const yes: Result = ["yes", true, true];
const turns: [string, Frame[], string[], string[], number][] = [
  [
    "rejects tails",
    [["partial"], "UtteranceEnd", ["", true, true], "SpeechStarted"],
    ["partial"],
    [],
    2,
  ],
  ["repeats", [yes, yes], [], ["yes", "yes"], 2],
  ["ends a stalled turn without speech_final", [["a", true], "UtteranceEnd"], ["a"], ["a"], 1],
  ["does not duplicate an ended turn", [yes, "UtteranceEnd", ["", true, true]], [], ["yes"], 1],
  ["ignores stale gaps", [["a", true], "StaleUtteranceEnd", ["b", true, true]], ["a"], ["a b"], 1],
];
it.each(turns)("%s", async (_name, frames, partials, transcripts, starts) => {
  using scenario = await createScenario((ws) => {
    for (const frame of frames) {
      if (typeof frame === "string") {
        ws.send(
          JSON.stringify({
            type: frame === "StaleUtteranceEnd" ? "UtteranceEnd" : frame,
            last_word_end: frame === "StaleUtteranceEnd" ? -1 : 1,
          }),
        );
      } else {
        sendResult(ws, frame);
      }
    }
    ws.send(JSON.stringify({ type: "Error", message: "frames delivered" }));
  });
  await scenario.waitForDelivery();
  scenario.session.close();
  expect(scenario.onPartial.mock.calls.flat()).toEqual(partials);
  expect(scenario.onTranscript.mock.calls.flat()).toEqual(transcripts);
  expect(scenario.onSpeechStart).toHaveBeenCalledTimes(starts);
  expect(scenario.requests[0]?.url.searchParams.get("endpointing")).toBe("800");
  expect(scenario.requests[0]?.url.searchParams.get("utterance_end_ms")).toBe("1000");
  expect(scenario.requests[0]?.url.searchParams.get("model")).toBe("nova-3");
});

it.each(["bye", "", undefined])("finalizes once with provider reply=%j", async (reply) => {
  const onFinalize = vi.fn();
  using scenario = await createScenario((ws) => {
    sendResult(ws, ["good", true]);
    sendResult(ws, ["bye"]);
    ws.on("message", (data) => {
      const message: { type?: string } = JSON.parse(rawDataToString(data, "utf8"));
      if (message.type !== "Finalize") {
        return;
      }
      onFinalize();
      if (reply !== undefined) {
        sendResult(ws, [reply, true, false, true]);
      }
    });
  }, 10_000);
  try {
    await vi.waitFor(() => expect(scenario.onPartial).toHaveBeenCalledWith("good bye"));
    vi.useFakeTimers();
    scenario.session.close();
    scenario.session.close();
    if (reply === undefined) {
      await vi.advanceTimersByTimeAsync(4_900);
    } else {
      await vi.waitFor(() => expect(scenario.onClose).toHaveBeenCalledOnce());
    }
    expect(scenario.onClose).toHaveBeenCalledOnce();
    expect(scenario.onTranscript).toHaveBeenCalledExactlyOnceWith(reply ? "good bye" : "good");
    expect(onFinalize).toHaveBeenCalledTimes(1);
  } finally {
    vi.useFakeTimers();
    scenario.session.close();
    await vi.advanceTimersByTimeAsync(5_000);
  }
});

it("does not infer silence from a gap between provisional results", async () => {
  vi.useFakeTimers();
  let socket: WebSocket | undefined;
  using scenario = await createScenario((ws) => {
    socket = ws;
    sendResult(ws, ["still speaking"]);
  }, 25);
  const { session, onPartial, onTranscript } = scenario;
  await vi.waitFor(() => expect(onPartial).toHaveBeenCalledWith("still speaking"));
  await vi.advanceTimersByTimeAsync(350);
  expect(onTranscript).not.toHaveBeenCalled();
  sendResult(socket!, ["continuous speech", true, true]);
  await vi.waitFor(() => expect(onTranscript).toHaveBeenCalledWith("continuous speech"));
  session.close();
  expect(onTranscript).toHaveBeenCalledTimes(1);
});

it.each([
  { name: "discards provisional speech", isFinal: false, expected: [["new"]] },
  {
    name: "preserves finalized speech as a separate turn",
    isFinal: true,
    expected: [["old"], ["new"]],
  },
])("$name when the provider reconnects", async ({ isFinal, expected }) => {
  vi.useFakeTimers();
  let connectionCount = 0;
  using scenario = await createScenario((ws) => {
    connectionCount += 1;
    if (connectionCount === 1) {
      sendResult(ws, ["old", isFinal]);
      ws.close();
      return;
    }
    sendResult(ws, ["new", true, true]);
  }, 10_000);
  const { session, onTranscript } = scenario;
  await vi.waitFor(() => expect(session.isConnected()).toBe(false));
  await vi.advanceTimersByTimeAsync(1000);
  await vi.waitFor(() => expect(onTranscript).toHaveBeenCalledTimes(expected.length), {
    timeout: 3000,
  });
  session.close();
  expect(onTranscript.mock.calls).toEqual(expected);
});

it("terminates instead of retaining an oversized utterance", async () => {
  using scenario = await createScenario((ws) => {
    sendResult(ws, ["x".repeat(256 * 1024), true]);
    sendResult(ws, ["y"]);
  });
  const { session, onError } = scenario;
  await vi.waitFor(() =>
    expect(onError.mock.calls[0]?.[0].message).toContain("retained transcript exceeded"),
  );
  expect(session.isConnected()).toBe(false);
});
