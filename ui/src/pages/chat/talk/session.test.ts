// @vitest-environment node
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../../test/helpers/promise.js";
import { TalkChimes } from "./chimes.ts";
import { GatewayRelayRealtimeTalkTransport } from "./gateway-relay.ts";
import { GoogleLiveRealtimeTalkTransport } from "./google-live.ts";
import { audioFixture, stubMedia, useRealtimeTalkMicrophoneFixture } from "./input.test-support.ts";
import { createGatewayRelaySession } from "./session.test-support.ts";
import { RealtimeTalkSession, switchActiveRealtimeTalkCameras } from "./session.ts";
import type { RealtimeTalkTransport } from "./shared.ts";
import { WebRtcSdpRealtimeTalkTransport } from "./webrtc.ts";

const googleStop = vi.fn();
const relayStart = vi.fn(async () => "ready" as const);
const webRtcStart = vi.fn(async () => "ready" as const);
const webRtcSetVideoEnabled = vi.fn(async () => undefined);
const webRtcSwitchCamera = vi.fn(async () => undefined);

vi.mock("./google-live.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./google-live.ts")>()),
  GoogleLiveRealtimeTalkTransport: vi.fn(function (): RealtimeTalkTransport {
    return { start: async () => "ready", stop: googleStop };
  }),
}));
vi.mock("./gateway-relay.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./gateway-relay.ts")>()),
  GatewayRelayRealtimeTalkTransport: vi.fn(function (): RealtimeTalkTransport {
    return { start: relayStart, stop: vi.fn() };
  }),
}));
vi.mock("./webrtc.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./webrtc.ts")>()),
  WebRtcSdpRealtimeTalkTransport: vi.fn(function (): RealtimeTalkTransport {
    return {
      start: webRtcStart,
      stop: vi.fn(),
      setVideoEnabled: webRtcSetVideoEnabled,
      switchCamera: webRtcSwitchCamera,
    };
  }),
}));

const requestTimeoutOptions = { timeoutMs: 30_000 };

function createWebRtcSession(voiceSessionId = "voice-1") {
  return { provider: "openai", transport: "webrtc", voiceSessionId, clientSecret: "secret" };
}

function videoCatalog(supportsVideoFrames = true) {
  return {
    realtime: {
      activeProvider: "openai",
      providers: [{ id: "openai", label: "OpenAI", supportsVideoFrames }],
    },
  };
}

function videoRequest(voiceSessionId = "voice-1") {
  return vi.fn(async (method: string) =>
    method === "talk.catalog" ? videoCatalog(true) : createWebRtcSession(voiceSessionId),
  );
}
function sessionFor(
  request: unknown,
  callbacks: ConstructorParameters<typeof RealtimeTalkSession>[2] = {},
) {
  return new RealtimeTalkSession({ request } as never, "main", callbacks);
}
function called(request: { mock: { calls: [string, ...unknown[]][] } }, method: string) {
  return request.mock.calls.some(([name]) => name === method);
}

useRealtimeTalkMicrophoneFixture();

describe("RealtimeTalkSession", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(["webrtc", "gateway-relay"] as const)(
    "claims a voice replacement once through its original %s create endpoint",
    async (transport) => {
      const request = vi.fn(async () => {
        throw new Error("replacement rejected");
      });
      const session = new RealtimeTalkSession(
        { request } as never,
        "agent:main:voice",
        {},
        { transport, voice: "spruce", voiceChangeId: "change-1" },
      );
      await expect(session.start()).rejects.toThrow("replacement rejected");
      expect(request).toHaveBeenCalledOnce();
      expect(request).toHaveBeenCalledWith(
        transport === "gateway-relay" ? "talk.session.create" : "talk.client.create",
        expect.objectContaining({
          sessionKey: "agent:main:voice",
          voice: "spruce",
          voiceChangeId: "change-1",
          transport,
          capabilities:
            transport === "gateway-relay"
              ? ["voice-selection"]
              : ["voice-transcript", "voice-selection"],
        }),
        requestTimeoutOptions,
      );
      void session.stop();
    },
  );

  it("closes a failed client-owned voice session after draining transcripts without hiding the error", async () => {
    const saved = createDeferred<unknown>();
    let generation = 0;
    const result = () => ({
      provider: "google",
      voiceSessionId: `voice-${++generation}`,
      transport: "provider-websocket",
      clientSecret: "test-session",
    });
    const request = vi.fn((method: string) => {
      if (method === "talk.client.create") {
        return Promise.resolve(result());
      }
      if (method === "talk.client.transcript") {
        return saved.promise;
      }
      return Promise.resolve({ ok: true });
    });
    const onStatus = vi.fn();
    const session = sessionFor(request, { onStatus });
    await session.start();
    const ctx = vi.mocked(GoogleLiveRealtimeTalkTransport).mock.calls[0]![1];
    ctx.callbacks.onTranscript?.({ role: "user", text: "Keep this utterance", final: true });
    ctx.callbacks.onStatus?.("error", "Microphone disconnected");
    ctx.callbacks.onTalkEvent?.({ type: "session.closed" });
    expect(googleStop).toHaveBeenCalledOnce();
    expect(onStatus).toHaveBeenLastCalledWith("error", "Microphone disconnected");
    expect(request.mock.calls.filter(([method]) => method === "talk.client.close")).toEqual([]);
    saved.resolve({ ok: true });
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        "talk.client.close",
        { sessionKey: "main", voiceSessionId: "voice-1" },
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      ),
    );
    await session.start();
    ctx.callbacks.onTalkEvent?.({ type: "session.closed" });
    expect(googleStop).toHaveBeenCalledOnce();
    expect(request.mock.calls.filter(([method]) => method === "talk.client.close")).toHaveLength(1);
    void session.stop();
  });

  it("closes a Gateway relay allocated after the session stops", async () => {
    const create = createDeferred<ReturnType<typeof createGatewayRelaySession>>();
    const request = vi.fn((method: string) => {
      if (method === "talk.client.create") {
        return create.promise;
      }
      if (method === "talk.session.close") {
        return Promise.resolve({ ok: true });
      }
      throw new Error(`Unexpected request: ${method}`);
    });
    const session = sessionFor(request);

    const starting = session.start();
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        "talk.client.create",
        expect.anything(),
        requestTimeoutOptions,
      ),
    );
    void session.stop();
    create.resolve(createGatewayRelaySession("openai", "relay-stale"));
    await starting;

    expect(request).toHaveBeenCalledWith(
      "talk.session.close",
      { sessionId: "relay-stale" },
      { timeoutMs: 30_000 },
    );
    expect(GatewayRelayRealtimeTalkTransport).not.toHaveBeenCalled();
  });

  it("closes a superseded client-owned allocation without replacing the active call", async () => {
    const creates: Array<ReturnType<typeof createDeferred<unknown>>> = [];
    const request = vi.fn((method: string) => {
      if (method === "talk.client.create") {
        const create = createDeferred<unknown>();
        creates.push(create);
        return create.promise;
      }
      if (method === "talk.client.close") {
        return Promise.resolve({ ok: true });
      }
      throw new Error(`Unexpected request: ${method}`);
    });
    const client = { request } as never;
    const session = new RealtimeTalkSession(client, "main");

    const firstStart = session.start();
    await vi.waitFor(() => expect(creates).toHaveLength(1));
    void session.stop();
    const secondStart = session.start();
    await vi.waitFor(() => expect(creates).toHaveLength(2));
    creates[1]!.resolve(createWebRtcSession("voice-current"));
    await secondStart;
    const blocked = new RealtimeTalkSession(client, "main");
    await expect(blocked.start()).rejects.toThrow(
      "Too many active or closing realtime Talk voice sessions",
    );
    expect(creates).toHaveLength(2);
    creates[0]!.resolve(createWebRtcSession("voice-stale"));
    await firstStart;

    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        "talk.client.close",
        {
          sessionKey: "main",
          voiceSessionId: "voice-stale",
        },
        {
          signal: expect.any(AbortSignal),
          timeoutMs: 30_000,
        },
      ),
    );
    expect(WebRtcSdpRealtimeTalkTransport).toHaveBeenCalledOnce();
    expect(webRtcStart).toHaveBeenCalledTimes(1);
    void session.stop();
  });

  it("strips browser capabilities and hides camera when falling back to Gateway relay", async () => {
    const request = vi.fn(async (method: string) => {
      if (method === "talk.catalog") {
        return videoCatalog(true);
      }
      if (method === "talk.client.create") {
        throw new Error("browser session unavailable");
      }
      if (method === "talk.config") {
        return { config: { talk: { realtime: { transport: "gateway-relay" } } } };
      }
      if (method === "talk.session.create") {
        return createGatewayRelaySession("openai");
      }
      throw new Error(`Unexpected request: ${method}`);
    });
    const onVideoCapability = vi.fn();
    const session = new RealtimeTalkSession({ request } as never, "main", { onVideoCapability });

    await session.start();

    expect(request).toHaveBeenNthCalledWith(
      2,
      "talk.client.create",
      {
        sessionKey: "main",
        capabilities: ["voice-transcript", "voice-selection", "camera-frame"],
      },
      requestTimeoutOptions,
    );
    expect(request).toHaveBeenNthCalledWith(
      4,
      "talk.session.create",
      {
        sessionKey: "main",
        transport: "gateway-relay",
        mode: "realtime",
        brain: "agent-consult",
        capabilities: ["voice-selection"],
      },
      requestTimeoutOptions,
    );
    expect(onVideoCapability).toHaveBeenCalledOnce();
    expect(onVideoCapability).toHaveBeenCalledWith(false);
    expect(GatewayRelayRealtimeTalkTransport).toHaveBeenCalledOnce();
  });

  it("passes voice-change options and camera choice to client-owned realtime session creation", async () => {
    const request = vi.fn(async () => createWebRtcSession());
    const session = new RealtimeTalkSession(
      { request } as never,
      "main",
      {},
      {
        voice: "marin",
        voiceChangeId: "voice-change-1",
        transport: "webrtc",
      },
      { inputDeviceId: "usb-mic", videoDeviceId: "desk-camera" },
    );

    await session.start();

    expect(request).toHaveBeenCalledWith(
      "talk.client.create",
      {
        sessionKey: "main",
        voice: "marin",
        voiceChangeId: "voice-change-1",
        transport: "webrtc",
        capabilities: ["voice-transcript", "voice-selection"],
      },
      requestTimeoutOptions,
    );
    expect(vi.mocked(WebRtcSdpRealtimeTalkTransport).mock.calls[0]![1]).toEqual(
      expect.objectContaining({ videoDeviceId: "desk-camera" }),
    );
  });

  it("stops its answer only for a Stop that covers this call", async () => {
    const stopAnswer = vi.fn();
    const unmarkConsults = vi.fn();
    const markConsultsStopped = vi.fn(() => unmarkConsults);
    vi.mocked(WebRtcSdpRealtimeTalkTransport).mockImplementationOnce(
      function (): RealtimeTalkTransport {
        return { start: webRtcStart, stop: vi.fn(), stopAnswer, markConsultsStopped };
      },
    );
    const session = sessionFor(vi.fn(async () => createWebRtcSession()));
    await session.start();
    const { callbacks } = vi.mocked(WebRtcSdpRealtimeTalkTransport).mock.calls[0]![1];
    callbacks.onConsultRun?.({ runId: "voice-run", sessionKey: "main" });

    expect(session.beginStop("other", null)).toBeUndefined();
    expect(markConsultsStopped).not.toHaveBeenCalled();
    const settle = session.beginStop("main", "voice-run")!;
    expect(markConsultsStopped).toHaveBeenCalledExactlyOnceWith("voice-run");
    const stopped = { ok: true as const, refreshHistory: false, stopped: true };
    const nothingStopped = { ok: true as const, refreshHistory: true, stopped: false };
    settle("typed-run", stopped);
    expect(unmarkConsults).not.toHaveBeenCalled();
    settle("voice-run", nothingStopped);
    expect(unmarkConsults).toHaveBeenCalledOnce();
    settle(null, { ok: false, error: new Error("Stop failed") });
    expect(unmarkConsults).toHaveBeenCalledTimes(2);
    expect(stopAnswer).not.toHaveBeenCalled();
    settle("voice-run", stopped);
    settle(null, nothingStopped);
    expect(stopAnswer).toHaveBeenCalledTimes(2);

    await session.stop();
    settle(null, stopped);
    expect(stopAnswer).toHaveBeenCalledTimes(2);
  });

  it("requests camera-frame for the active video-capable provider without enabling camera", async () => {
    const request = videoRequest();
    const onVideoCapability = vi.fn();
    const session = sessionFor(request, { onVideoCapability });

    await session.start();

    expect(request).toHaveBeenNthCalledWith(
      1,
      "talk.catalog",
      { sessionKey: "main" },
      requestTimeoutOptions,
    );
    expect(request).toHaveBeenNthCalledWith(
      2,
      "talk.client.create",
      {
        sessionKey: "main",
        capabilities: ["voice-transcript", "voice-selection", "camera-frame"],
      },
      requestTimeoutOptions,
    );
    expect(onVideoCapability).toHaveBeenCalledWith(true);
    expect(vi.mocked(WebRtcSdpRealtimeTalkTransport).mock.calls[0]![1]).toEqual(
      expect.not.objectContaining({ videoEnabled: expect.anything() }),
    );

    await session.setVideoEnabled(true);
    expect(webRtcSetVideoEnabled).toHaveBeenCalledWith(true);

    await session.switchCamera("back-camera");
    expect(webRtcSwitchCamera).toHaveBeenCalledWith("back-camera");
    void session.stop();
  });

  it("applies a mute chosen before the microphone opens", async () => {
    const { track, stream } = audioFixture();
    stubMedia(stream);
    const session = sessionFor(videoRequest());
    session.setMicrophoneMuted(true);
    await session.start();
    expect(track).toHaveProperty("enabled", false);
    session.setMicrophoneMuted(false);
    expect(track).toHaveProperty("enabled", true);
    void session.stop();
  });

  it("cancels chimes on mute but not on unmute", async () => {
    const muted = vi.spyOn(TalkChimes.prototype, "muted");
    onTestFinished(() => muted.mockRestore());
    const session = new RealtimeTalkSession(
      { request: videoRequest() } as never,
      "main",
      {},
      {},
      { talkChimes: { wake: true, bye: true, follow: true } },
    );
    await session.start();
    session.setMicrophoneMuted(true);
    expect(muted).toHaveBeenCalledOnce();
    session.setMicrophoneMuted(false);
    expect(muted).toHaveBeenCalledOnce();
    void session.stop();
  });

  it("applies a Settings camera selection to an active video session", async () => {
    const request = videoRequest("voice-settings-camera");
    const session = sessionFor(request, { onVideoCapability: vi.fn() });

    await session.start();
    await session.setVideoEnabled(true);
    await switchActiveRealtimeTalkCameras("back-camera");

    expect(webRtcSwitchCamera).toHaveBeenCalledWith("back-camera");
    void session.stop();
  });

  it("tracks a pending camera enable without retaining a stopped session", async () => {
    const enable = createDeferred<undefined>();
    webRtcSetVideoEnabled.mockImplementationOnce(() => enable.promise);
    const request = videoRequest("voice-pending-camera");
    const session = sessionFor(request, { onVideoCapability: vi.fn() });

    await session.start();
    const enabling = session.setVideoEnabled(true);
    await switchActiveRealtimeTalkCameras("back-camera");
    expect(webRtcSwitchCamera).toHaveBeenCalledOnce();

    void session.stop();
    enable.resolve(undefined);
    await enabling;
    await switchActiveRealtimeTalkCameras("desk-camera");
    expect(webRtcSwitchCamera).toHaveBeenCalledOnce();
  });

  it("does not request camera-frame for a provider without video-frame support", async () => {
    const request = vi.fn(async (method: string) => {
      if (method === "talk.catalog") {
        return videoCatalog(false);
      }
      return createWebRtcSession();
    });
    const onVideoCapability = vi.fn();
    const session = new RealtimeTalkSession({ request } as never, "main", {
      onVideoCapability,
    });

    await session.start();

    expect(request).toHaveBeenNthCalledWith(
      2,
      "talk.client.create",
      {
        sessionKey: "main",
        capabilities: ["voice-transcript", "voice-selection"],
      },
      requestTimeoutOptions,
    );
    expect(onVideoCapability).toHaveBeenCalledWith(false);
  });

  it.each([
    {
      name: "config selects a client transport",
      readConfig: async () => ({
        config: { talk: { realtime: { transport: "provider-websocket" } } },
      }),
    },
    {
      name: "config cannot be read",
      readConfig: async () => {
        throw new Error("config unavailable");
      },
    },
    { name: "config payload is missing", readConfig: async () => ({}) },
  ])("does not fall back when $name", async ({ readConfig }) => {
    const clientError = new Error("browser session unavailable");
    const request = vi.fn(async (method: string) => {
      if (method === "talk.client.create") {
        throw clientError;
      }
      if (method === "talk.config") {
        return readConfig();
      }
      throw new Error(`Unexpected request: ${method}`);
    });
    const session = sessionFor(request);

    await expect(session.start()).rejects.toBe(clientError);

    expect(request.mock.calls).toEqual([
      [
        "talk.client.create",
        { sessionKey: "main", capabilities: ["voice-transcript", "voice-selection"] },
        requestTimeoutOptions,
      ],
      ["talk.config", {}, requestTimeoutOptions],
    ]);
    expect(GatewayRelayRealtimeTalkTransport).not.toHaveBeenCalled();
  });

  it.each([
    { name: "Gateway relay", config: { talk: { realtime: { transport: "gateway-relay" } } } },
    { name: "Auto", config: {} },
  ])("falls back to Gateway relay when config resolves $name", async ({ config }) => {
    const request = vi.fn(async (method: string) => {
      if (method === "talk.client.create") {
        throw new Error("browser session unavailable");
      }
      if (method === "talk.config") {
        return { config };
      }
      if (method === "talk.session.create") {
        return createGatewayRelaySession("example");
      }
      throw new Error(`Unexpected request: ${method}`);
    });
    const session = new RealtimeTalkSession({ request } as never, "main");

    await session.start();

    expect(request).toHaveBeenNthCalledWith(
      3,
      "talk.session.create",
      {
        sessionKey: "main",
        mode: "realtime",
        transport: "gateway-relay",
        brain: "agent-consult",
        capabilities: ["voice-selection"],
      },
      requestTimeoutOptions,
    );
    expect(GatewayRelayRealtimeTalkTransport).toHaveBeenCalledOnce();
    expect(relayStart).toHaveBeenCalledTimes(1);
  });

  it.each([
    { pendingMethod: "talk.client.create", restart: false },
    { pendingMethod: "talk.client.create", restart: true },
    { pendingMethod: "talk.config", restart: false },
    { pendingMethod: "talk.config", restart: true },
  ])(
    "does not allocate a fallback after Stop during $pendingMethod (restart: $restart)",
    async ({ pendingMethod, restart }) => {
      const pending = createDeferred<unknown>();
      const clientError = new Error("browser session unavailable");
      let creates = 0;
      const request = vi.fn(async (method: string) => {
        if (method === "talk.client.create") {
          creates += 1;
          if (creates === 1) {
            if (pendingMethod === method) {
              return await pending.promise;
            }
            throw clientError;
          }
          return { ...createWebRtcSession("replacement"), clientSecret: "test-session" };
        }
        if (method === "talk.config") {
          return await pending.promise;
        }
        if (method === "talk.session.create") {
          return {
            provider: "example",
            transport: "gateway-relay",
            relaySessionId: "unexpected-relay",
          };
        }
        return { ok: true };
      });
      const session = new RealtimeTalkSession({ request } as never, "main");
      const starting = session.start().then(
        () => undefined,
        (error: unknown) => error,
      );
      await vi.waitFor(() => expect(called(request, pendingMethod)).toBe(true));
      void session.stop();
      if (restart) {
        await session.start();
      }
      if (pendingMethod === "talk.client.create") {
        pending.reject(clientError);
      } else {
        pending.resolve({ config: { talk: { realtime: { transport: "gateway-relay" } } } });
      }
      const error = await starting;

      expect(called(request, "talk.session.create")).toBe(false);
      expect(error).toBe(clientError);
      expect(session.getVoiceSessionId()).toBe(restart ? "replacement" : undefined);
      void session.stop();
    },
  );
});
