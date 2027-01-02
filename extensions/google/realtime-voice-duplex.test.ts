import { PassThrough } from "node:stream";
import { ApiError, APIWebSocketError } from "@google/genai";
import { REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ as PCM } from "openclaw/plugin-sdk/realtime-voice";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cancelGoogleDuplexBrowserSession } from "./realtime-voice-duplex.js";
import { createLazyGoogleRealtimeVoiceProvider } from "./realtime-voice-lazy.js";
import { GOOGLE_LIVE_DUPLEX_MODEL } from "./realtime-voice-metadata.js";
import { buildGoogleRealtimeVoiceProvider } from "./realtime-voice-provider.js";

const { interactions, bidiConnect } = vi.hoisted(() => ({
  interactions: {
    create: vi.fn(),
    connect: vi.fn(),
    cancel: vi.fn(),
    authTokens: { create: vi.fn(), delete: vi.fn() },
  },
  bidiConnect: vi.fn(),
}));
vi.mock("./google-genai-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./google-genai-runtime.js")>()),
  createGoogleGenAI: () => ({ interactions, live: { connect: bidiConnect } }),
}));

function makeSocket() {
  const events = new PassThrough({ objectMode: true });
  const order: string[] = [];
  return {
    events,
    order,
    receive: () => events,
    send: vi.fn(async (_event: { event_type: string; data?: string }) => {}),
    complete: vi.fn(async () => {}),
    cancel: vi.fn(async () => {
      order.push("cancel");
      events.end();
    }),
    detach: vi.fn(() => {
      order.push("detach");
      events.end();
    }),
  };
}

function setup() {
  const socket = makeSocket();
  interactions.create.mockResolvedValue({ id: "test-interaction" });
  interactions.connect.mockResolvedValue(socket);
  const callbacks = {
    onReady: vi.fn(),
    onAudio: vi.fn(),
    onTranscript: vi.fn(),
    onClearAudio: vi.fn(),
    onClose: vi.fn(),
    onToolCall: vi.fn(),
    onEvent: vi.fn(),
    onError: vi.fn(),
  };
  const providerConfig = { apiKey: "test-key", model: `models/${GOOGLE_LIVE_DUPLEX_MODEL}` };
  const bridge = buildGoogleRealtimeVoiceProvider().createBridge({
    ...callbacks,
    providerConfig,
    audioFormat: PCM,
    instructions: "Greet first.",
    tools: [
      {
        type: "function",
        name: "consult",
        description: "Fetch details",
        parameters: { type: "object", properties: {} },
      },
    ],
  });
  return { ...callbacks, bridge, socket, providerConfig };
}

describe("Google Live Duplex relay", () => {
  beforeEach(() => vi.resetAllMocks());
  afterEach(() => vi.useRealTimers());

  it.each([
    { operation: "connect", status: 401 },
    { operation: "connect", status: 429 },
    { operation: "create", status: 403 },
  ] as const)("exposes only HTTP $status when $operation fails", async ({ operation, status }) => {
    const { bridge, onError, onClose } = setup();
    const message = "private upstream detail";
    const cause =
      operation === "connect"
        ? new APIWebSocketError({ message, httpStatus: status })
        : new ApiError({ message, status });
    interactions[operation].mockRejectedValueOnce(cause);
    const safeError = { message: `Gemini Live Duplex connection failed (HTTP ${status})`, status };
    await expect(bridge.connect()).rejects.toMatchObject(safeError);
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(safeError));
    expect(onClose).toHaveBeenCalledExactlyOnceWith("error");
    expect(interactions.cancel).not.toHaveBeenCalled();
  });

  it("waits for the server, clocks input through pauses, and completes only on acknowledgement", async () => {
    const { bridge, socket, onReady, onAudio, onTranscript, onToolCall, onClose } = setup();
    const connected = bridge.connect();
    await vi.waitFor(() => expect(interactions.connect).toHaveBeenCalledOnce());
    expect(interactions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        model: GOOGLE_LIVE_DUPLEX_MODEL,
        store: false,
        system_instruction: "Greet first.",
        generation_config: expect.objectContaining({
          audio_config: { input_stream: "audio/pcm;rate=16000" },
        }),
      }),
      expect.anything(),
    );
    expect(bidiConnect).not.toHaveBeenCalled();
    expect(bridge.isConnected()).toBe(false);
    socket.events.write({ event_type: "interaction.connected" });
    await connected;
    expect(onReady).toHaveBeenCalledOnce();
    expect(bridge.outputAudioMode).toBe("continuous");
    bridge.sendAudio(Buffer.alloc(4800, 1));
    await vi.waitFor(() => expect(socket.send.mock.calls.length).toBeGreaterThanOrEqual(2));
    const frames = socket.send.mock.calls.map(([event]) => Buffer.from(event.data ?? "", "base64"));
    expect(frames[0]?.length).toBe(3200);
    expect(frames[0]?.some(Boolean)).toBe(true);
    expect(frames[1]?.some(Boolean)).toBe(false);
    socket.events.write({
      event_type: "output.transcript.start",
      transcript_id: "a",
      source: "model",
    });
    socket.events.write({
      event_type: "output.transcript.start",
      transcript_id: "b",
      source: "user",
    });
    socket.events.write({
      event_type: "output.transcript.delta",
      transcript_id: "a",
      text: "maybe",
      transcription_type: "interim",
    });
    socket.events.write({
      event_type: "output.transcript.delta",
      transcript_id: "a",
      text: "hi",
      transcription_type: "final",
    });
    socket.events.write({
      event_type: "output.transcript.delta",
      transcript_id: "b",
      text: "yes",
      transcription_type: "final",
    });
    socket.events.write({ event_type: "output.transcript.stop", transcript_id: "b" });
    socket.events.write({ event_type: "output.transcript.stop", transcript_id: "a" });
    const pcm = Buffer.from([32, 1, 12, 1]);
    socket.events.write({ event_type: "output.audio.append", data: pcm.toString("base64") });
    socket.events.write({
      event_type: "function_call",
      call_id: "call",
      name: "consult",
      arguments: { x: 1 },
    });
    await vi.waitFor(() => expect(onToolCall).toHaveBeenCalledOnce());
    expect(onTranscript).toHaveBeenCalledWith("user", "yes", true, { textMode: "snapshot" });
    expect(onTranscript).toHaveBeenCalledWith("assistant", "hi", true, { textMode: "snapshot" });
    expect(onAudio).toHaveBeenCalledWith(pcm);
    await expect(bridge.submitToolResult("call", {}, { willContinue: true })).rejects.toThrow(
      "final result",
    );
    await bridge.submitToolResult("call", { ok: true });
    expect(socket.send).toHaveBeenCalledWith({
      event_type: "function_result",
      call_id: "call",
      name: "consult",
      result: { ok: true },
    });
    const closed = bridge.close();
    await vi.waitFor(() => expect(socket.complete).toHaveBeenCalledOnce());
    expect(onClose).not.toHaveBeenCalled();
    socket.events.end({ event_type: "interaction.completed", status: { code: 0 } });
    await closed;
    expect(onClose).toHaveBeenCalledExactlyOnceWith("completed");
    expect(socket.cancel).not.toHaveBeenCalled();
  });

  it("sends the microphone tail before completing between two input ticks", async () => {
    const { bridge, socket } = setup();
    socket.events.write({ event_type: "interaction.connected" });
    await bridge.connect();
    bridge.sendAudio(Buffer.alloc(960, 1));
    const closed = bridge.close();
    await vi.waitFor(() => expect(socket.complete).toHaveBeenCalledOnce());
    const audio = Buffer.from(socket.send.mock.calls[0]?.[0].data ?? "", "base64");
    expect(audio).toHaveLength(640);
    expect(audio.some(Boolean)).toBe(true);
    expect(socket.send.mock.invocationCallOrder[0]).toBeLessThan(
      socket.complete.mock.invocationCallOrder[0]!,
    );
    socket.events.end({ event_type: "interaction.completed" });
    await closed;
  });

  it("reattaches the drained transport to the same interaction without a second greeting", async () => {
    const { bridge, socket, onReady } = setup();
    const next = makeSocket();
    interactions.connect.mockResolvedValueOnce(socket).mockResolvedValueOnce(next);
    socket.events.write({ event_type: "interaction.connected" });
    await bridge.connect();
    socket.events.write({ event_type: "function_call", call_id: "lookup", name: "consult" });
    socket.events.end({ event_type: "interaction.requires_reconnection" });
    await vi.waitFor(() => expect(interactions.connect).toHaveBeenCalledTimes(2));
    expect(interactions.create).toHaveBeenCalledOnce();
    expect(interactions.connect.mock.calls.map(([id]) => id)).toEqual([
      "test-interaction",
      "test-interaction",
    ]);
    const delivered = bridge.submitToolResult("lookup", { status: "ok" });
    expect(next.send).not.toHaveBeenCalled();
    next.events.write({ event_type: "interaction.connected" });
    await delivered;
    expect(next.send).toHaveBeenCalledWith({
      event_type: "function_result",
      call_id: "lookup",
      name: "consult",
      result: { status: "ok" },
    });
    await vi.waitFor(() => expect(bridge.isConnected()).toBe(true));
    expect(onReady).toHaveBeenCalledOnce();
    const closed = bridge.close();
    next.events.end({ event_type: "interaction.completed" });
    await closed;
  });

  it("drains the last committed words through the lazy provider before completing", async () => {
    const { socket, providerConfig } = setup();
    const seen: string[] = [];
    const bridge = createLazyGoogleRealtimeVoiceProvider().createBridge({
      providerConfig,
      onAudio: () => seen.push("audio"),
      onToolCall: () => seen.push("tool"),
      onClearAudio: vi.fn(),
      onTranscript: (_role, text, final) => seen.push(`${final ? "final" : "partial"} ${text}`),
      onClose: (reason) => seen.push(reason),
    });
    socket.events.write({ event_type: "interaction.connected" });
    await bridge.connect();
    expect(bridge.outputAudioTargetMs).toBe(250);
    socket.events.write({
      event_type: "output.transcript.start",
      transcript_id: "u",
      source: "user",
    });
    const closed = bridge.close();
    await vi.waitFor(() => expect(socket.complete).toHaveBeenCalledOnce());
    socket.events.write({ event_type: "output.audio.append", data: "AAA=" });
    socket.events.write({ event_type: "function_call", call_id: "ignored", name: "ignored" });
    socket.events.write({
      event_type: "output.transcript.delta",
      transcript_id: "u",
      text: "bye",
      transcription_type: "final",
    });
    socket.events.write({ event_type: "output.transcript.stop", transcript_id: "u" });
    socket.events.end({ event_type: "interaction.completed" });
    await closed;
    expect(seen).toEqual(["final bye", "completed"]);
  });

  it("drains accepted caller audio on the replacement leg after a close request", async () => {
    const { bridge, socket } = setup();
    const next = makeSocket();
    interactions.connect.mockResolvedValueOnce(socket).mockResolvedValueOnce(next);
    socket.events.write({ event_type: "interaction.connected" });
    await bridge.connect();
    socket.events.end({ event_type: "interaction.requires_reconnection" });
    await vi.waitFor(() => expect(interactions.connect).toHaveBeenCalledTimes(2));
    bridge.sendAudio(Buffer.alloc(960, 1));
    const closed = bridge.close();
    void Promise.resolve(closed).catch(() => {});
    next.events.write({ event_type: "interaction.connected" });
    await vi.waitFor(() => expect(next.complete).toHaveBeenCalledOnce());
    expect(Buffer.from(next.send.mock.calls[0]?.[0].data ?? "", "base64")).toHaveLength(640);
    next.events.end({ event_type: "interaction.completed" });
    await closed;
  });

  it("fails a closing interaction when the server drains without acknowledging completion", async () => {
    const { bridge, socket } = setup();
    socket.events.write({ event_type: "interaction.connected" });
    await bridge.connect();
    const closed = bridge.close();
    void Promise.resolve(closed).catch(() => {});
    socket.events.write({ event_type: "interaction.requires_reconnection" });
    try {
      await vi.waitFor(() => expect(socket.cancel).toHaveBeenCalledOnce());
      await expect(closed).rejects.toThrow("completion");
      expect(socket.order).toEqual(["cancel", "detach"]);
      expect(interactions.cancel).not.toHaveBeenCalled();
    } finally {
      socket.events.end();
    }
  });

  it("reports a missing completion and cancels over the live socket before detaching", async () => {
    const { bridge, socket, onClose, onError } = setup();
    socket.events.write({ event_type: "interaction.connected" });
    await bridge.connect();
    const closed = bridge.close();
    socket.events.end();
    await expect(closed).rejects.toThrow("before completion");
    expect(onClose).toHaveBeenCalledExactlyOnceWith("error");
    expect(onError).toHaveBeenCalledOnce();
    expect(socket.order).toEqual(["cancel", "detach"]);
    expect(interactions.cancel).not.toHaveBeenCalled();
  });

  it("awaits live socket cancellation before detaching when an active relay fails", async () => {
    const { bridge, socket, onError, onClose } = setup();
    const order: string[] = [];
    let releaseCancel!: () => void;
    socket.cancel.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          order.push("cancel:start");
          releaseCancel = () => {
            order.push("cancel:end");
            socket.events.end();
            resolve();
          };
        }),
    );
    socket.detach.mockImplementation(() => {
      order.push("detach");
      socket.events.end();
    });
    socket.send.mockRejectedValueOnce(new Error("transport write failed"));
    socket.events.write({ event_type: "interaction.connected" });
    await bridge.connect();
    await vi.waitFor(() => expect(socket.cancel).toHaveBeenCalledOnce());
    expect(socket.detach).not.toHaveBeenCalled();
    releaseCancel();
    await expect(bridge.close()).rejects.toThrow("Gemini Live Duplex connection failed");
    expect(order).toEqual(["cancel:start", "cancel:end", "detach"]);
    expect(interactions.cancel).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledExactlyOnceWith("error");
  });

  it("preserves original failure or reports 60s idle expiry when live cancellation fails", async () => {
    const { bridge, socket } = setup();
    socket.cancel.mockRejectedValueOnce(new Error("socket closed"));
    socket.events.write({ event_type: "interaction.connected" });
    await bridge.connect();
    const closed = bridge.close();
    socket.events.end();
    await expect(closed).rejects.toThrow("before completion");
    expect(socket.detach).toHaveBeenCalledOnce();
    expect(interactions.cancel).not.toHaveBeenCalled();

    const setupAbort = setup();
    let resolveConnect!: (value: typeof setupAbort.socket) => void;
    interactions.connect.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveConnect = resolve;
      }),
    );
    setupAbort.socket.cancel.mockRejectedValueOnce(new Error("socket closed"));
    const connecting = setupAbort.bridge.connect();
    void Promise.resolve(connecting).catch(() => {});
    await vi.waitFor(() => expect(interactions.connect).toHaveBeenCalledTimes(2));
    const aborting = setupAbort.bridge.close();
    resolveConnect(setupAbort.socket);
    await expect(aborting).rejects.toThrow("60s idle");
    await expect(connecting).rejects.toThrow("60s idle");
    expect(setupAbort.socket.detach).toHaveBeenCalledOnce();
    expect(interactions.cancel).not.toHaveBeenCalled();
  });

  it("ignores new event types and rejects malformed fields on consumed events", async () => {
    const { bridge, socket, onAudio, onError } = setup();
    socket.events.write({ event_type: "interaction.connected" });
    await bridge.connect();
    socket.events.write({ event_type: "output.audio.start", opaque: true });
    socket.events.write({ event_type: "output.audio.append", data: 42 });
    await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce());
    expect(onError.mock.calls[0]?.[0].message).toContain(
      "Invalid Gemini Live Duplex output.audio.append event",
    );
    expect(onAudio).not.toHaveBeenCalled();
    await expect(bridge.close()).rejects.toThrow("output.audio.append");
  });

  it("reports the mint error without using the background cancellation endpoint", async () => {
    const { providerConfig } = setup();
    interactions.authTokens.create.mockRejectedValue(
      new ApiError({ status: 403, message: "private upstream" }),
    );
    await expect(
      createLazyGoogleRealtimeVoiceProvider().createBrowserSession?.({ providerConfig }),
    ).rejects.toThrow("Gemini Live Duplex connection failed (HTTP 403)");
    expect(interactions.cancel).not.toHaveBeenCalled();
    expect(interactions.authTokens.delete).not.toHaveBeenCalled();
  });

  it("uses a scoped WebRTC token while the relay keeps its audio-only contract", async () => {
    const { providerConfig } = setup();
    const lazy = createLazyGoogleRealtimeVoiceProvider();
    const bridge = lazy.createBridge({ providerConfig, onAudio: vi.fn(), onClearAudio: vi.fn() });
    expect(bridge.pacesInputAudio).toBe(true);
    expect(typeof bridge.sendUserMessage).toBe("undefined");
    expect(typeof bridge.triggerGreeting).toBe("undefined");
    const scopedToken = "auth_tokens/test-browser-token";
    interactions.authTokens.create.mockResolvedValue({ auth_token: scopedToken });
    const session = await lazy.createBrowserSession?.({ providerConfig });
    expect(session).toMatchObject({
      transport: "webrtc",
      protocol: "google-live-interactions-webrtc",
      providerSessionId: "test-interaction",
      clientSecret: scopedToken,
    });
    expect(interactions.authTokens.create).toHaveBeenCalledWith(
      "test-interaction",
      { api_version: "v1beta" },
      expect.anything(),
    );
    expect(interactions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        model: GOOGLE_LIVE_DUPLEX_MODEL,
        store: false,
        generation_config: expect.not.objectContaining({ audio_config: expect.anything() }),
      }),
      expect.anything(),
    );
    expect(JSON.stringify(session)).not.toContain("test-key");
    if (!session) {
      throw new Error("expected a browser session");
    }
    await cancelGoogleDuplexBrowserSession(session);
    await cancelGoogleDuplexBrowserSession(session);
    expect(interactions.authTokens.delete).toHaveBeenCalledExactlyOnceWith(
      "test-interaction",
      scopedToken,
      { api_version: "v1beta" },
      expect.anything(),
    );
    expect(interactions.cancel).not.toHaveBeenCalled();
  });
});
