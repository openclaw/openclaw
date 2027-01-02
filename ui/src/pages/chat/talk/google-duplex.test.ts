// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REALTIME_VOICE_DESCRIBE_VIEW_TOOL_NAME } from "../../../../../src/talk/describe-view-tool.js";
import {
  audioFixture,
  cameraFixture,
  prepareRealtimeTalkTestInput,
  stubMedia,
} from "./input.test-support.ts";
import { REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME } from "./shared.ts";
import { createRealtimeTalkTransport } from "./transport.runtime.ts";

const sdk = vi.hoisted(() => ({
  connect: vi.fn(),
  client: vi.fn(),
  peer: vi.fn(),
  close: vi.fn(),
}));
// mock-isolation: The peer and camera tests exercise Talk lifecycle without a network or capture device.
vi.mock("@google/genai", () => ({
  GoogleGenAI: class {
    constructor(options: unknown) {
      sdk.client(options);
    }
    interactions = { connect: sdk.connect };
  },
  InteractionWebRTCTransport: class {
    constructor(options: unknown) {
      sdk.peer(options);
    }
    peerConnection = { sctp: { maxMessageSize: 65_536 } };
    close = sdk.close;
  },
}));

function leg() {
  const { readable, writable } = new TransformStream<
    Record<string, unknown>,
    Record<string, unknown>
  >();
  const consuming = Promise.withResolvers<void>();
  const writer = writable.getWriter();
  const reader = readable.getReader();
  return {
    consuming: consuming.promise,
    async *receive() {
      consuming.resolve();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          return;
        }
        yield value;
      }
    },
    emit: (event: Record<string, unknown>) => writer.write(event),
    drain: () => writer.close(),
    complete: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
    detach: vi.fn(),
    send: vi.fn(async (_event: Record<string, unknown>) => {}),
  };
}

async function setup() {
  const mic = audioFixture();
  const camera = cameraFixture("selected-camera");
  const getUserMedia = stubMedia(mic.stream, camera.stream);
  const callbacks = {
    onStatus: vi.fn(),
    onTranscript: vi.fn(),
    onTalkEvent: vi.fn(),
    onVideoStream: vi.fn(),
  };
  const session = {
    provider: "google",
    transport: "webrtc",
    protocol: "google-live-interactions-webrtc",
    providerSessionId: "interaction-fixture",
    clientSecret: "auth_tokens/scoped",
  } as const;
  const client = { request: vi.fn(), addEventListener: vi.fn(() => () => {}) };
  const transport = createRealtimeTalkTransport(session, {
    input: await prepareRealtimeTalkTestInput(),
    client: client as never,
    sessionKey: "test",
    callbacks,
    videoDeviceId: "selected-camera",
  });
  return { transport, callbacks, mic, camera, getUserMedia, client };
}

describe("Google Duplex WebRTC Talk", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("connects the selected mic, keeps overlapping final words during stop, and waits for acknowledgement", async () => {
    const { transport, callbacks, mic, getUserMedia } = await setup();
    const first = leg();
    sdk.connect.mockResolvedValueOnce(first);
    const starting = transport.start();
    await first.emit({ event_type: "interaction.connected" });
    await expect(starting).resolves.toBe("ready");
    transport.activate?.();
    transport.activate?.();
    expect(callbacks.onTalkEvent).toHaveBeenCalledExactlyOnceWith({ type: "session.ready" });
    expect(sdk.client).toHaveBeenCalledWith({ apiKey: "auth_tokens/scoped", apiVersion: "v1beta" });
    expect(sdk.peer).toHaveBeenCalledWith(expect.objectContaining({ mediaStream: mic.stream }));
    expect(getUserMedia).toHaveBeenCalledTimes(1);

    await first.emit({ event_type: "output.transcript.start", transcript_id: "u", source: "user" });
    await first.emit({
      event_type: "output.transcript.delta",
      transcript_id: "u",
      text: "old",
      transcription_type: "interim",
    });
    const stopped = transport.stop();
    expect(mic.track.stop).toHaveBeenCalledOnce();
    await first.emit({
      event_type: "output.transcript.delta",
      transcript_id: "u",
      text: "correct",
    });
    await first.emit({ event_type: "output.transcript.stop", transcript_id: "u" });
    await first.emit({ event_type: "interaction.completed", status: { code: 0 } });
    await stopped;
    expect(callbacks.onTranscript).toHaveBeenCalledWith(
      expect.objectContaining({ role: "user", text: "correct", final: true }),
    );
    expect(first.cancel).not.toHaveBeenCalled();
    expect(first.detach).toHaveBeenCalledOnce();
    expect(callbacks.onTalkEvent).toHaveBeenLastCalledWith({
      type: "session.closed",
      outcome: "completed",
    });
  });

  it("reattaches the same interaction and microphone, preserving tool dedupe and the camera-off state", async () => {
    const { transport, mic, camera, callbacks, getUserMedia } = await setup();
    const first = leg(),
      next = leg();
    sdk.connect.mockResolvedValueOnce(first).mockResolvedValueOnce(next);
    const starting = transport.start();
    await first.emit({ event_type: "interaction.connected" });
    await starting;
    await transport.setVideoEnabled?.(true);
    await transport.setVideoEnabled?.(false);
    expect(camera.track.stop).toHaveBeenCalledOnce();
    await first.emit({ event_type: "interaction.requires_reconnection" });
    await first.drain();
    await next.emit({ event_type: "interaction.connected" });
    const call = {
      event_type: "function_call",
      call_id: "q1",
      name: REALTIME_VOICE_DESCRIBE_VIEW_TOOL_NAME,
    };
    await next.emit(call);
    await next.emit(call);
    await vi.waitFor(() => expect(next.send).toHaveBeenCalledOnce());
    expect(next.send).toHaveBeenCalledWith(
      expect.objectContaining({
        event_type: "function_result",
        call_id: "q1",
        name: call.name,
        is_error: true,
        result: { ok: false, error: "camera is off" },
      }),
    );
    expect(sdk.connect.mock.calls.map(([id]) => id)).toEqual([
      "interaction-fixture",
      "interaction-fixture",
    ]);
    expect(sdk.peer.mock.calls.map(([options]) => options.mediaStream)).toEqual([
      mic.stream,
      mic.stream,
    ]);
    expect(mic.track.stop).not.toHaveBeenCalled();
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    const stopped = transport.stop();
    await next.emit({ event_type: "interaction.completed" });
    await stopped;
    expect(callbacks.onTalkEvent).toHaveBeenLastCalledWith({
      type: "session.closed",
      outcome: "completed",
    });
  });

  it.each(["draining", "fresh"])(
    "stops the %s peer in a handoff and waits for its terminal acknowledgement",
    async (phase) => {
      const { transport, mic } = await setup();
      const first = leg();
      const next = leg();
      sdk.connect.mockResolvedValueOnce(first);
      if (phase === "fresh") {
        sdk.connect.mockResolvedValueOnce(next);
      }
      const starting = transport.start();
      await first.emit({ event_type: "interaction.connected" });
      await starting;
      await first.emit({ event_type: "interaction.requires_reconnection" });
      const current = phase === "fresh" ? next : first;
      if (phase === "fresh") {
        await first.drain();
        await next.consuming;
      }
      const stopped = transport.stop();
      expect(mic.track.stop).toHaveBeenCalledOnce();
      expect(current.complete).toHaveBeenCalledOnce();
      await current.emit({ event_type: "interaction.completed" });
      await stopped;
      expect(current.cancel).not.toHaveBeenCalled();
      expect(sdk.connect).toHaveBeenCalledTimes(phase === "fresh" ? 2 : 1);
    },
  );

  it("interrupts an in-flight handoff without declaring an unacknowledged Stop successful", async () => {
    const { transport, mic } = await setup();
    const first = leg();
    const next = leg();
    const signaling = Promise.withResolvers<typeof next>();
    sdk.connect.mockResolvedValueOnce(first).mockReturnValueOnce(signaling.promise);
    const starting = transport.start();
    await first.emit({ event_type: "interaction.connected" });
    await starting;
    await first.emit({ event_type: "interaction.requires_reconnection" });
    await first.drain();
    await vi.waitFor(() => expect(sdk.connect).toHaveBeenCalledTimes(2));
    await expect(transport.stop()).rejects.toThrow("stopped during reconnection");
    expect(mic.track.stop).toHaveBeenCalledOnce();
    expect(sdk.close).toHaveBeenCalledOnce();
    signaling.resolve(next);
    await vi.waitFor(() => expect(next.detach).toHaveBeenCalledOnce());
  });

  it("bounds acknowledgement on a replacement peer", async () => {
    vi.useFakeTimers();
    const { transport, mic, callbacks } = await setup();
    const first = leg();
    const next = leg();
    sdk.connect.mockResolvedValueOnce(first).mockResolvedValueOnce(next);
    const starting = transport.start();
    await first.emit({ event_type: "interaction.connected" });
    await starting;
    await first.emit({ event_type: "interaction.requires_reconnection" });
    await first.drain();
    await next.consuming;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mic.track.stop).toHaveBeenCalledOnce();
    expect(next.cancel).toHaveBeenCalledOnce();
    expect(callbacks.onStatus).toHaveBeenCalledWith(
      "error",
      expect.stringContaining("did not acknowledge"),
    );
  });

  it("reports a missing completion and cancels once", async () => {
    vi.useFakeTimers();
    const { transport, callbacks } = await setup();
    const first = leg();
    sdk.connect.mockResolvedValueOnce(first);
    const starting = transport.start();
    await first.emit({ event_type: "interaction.connected" });
    await starting;
    const stopped = transport.stop();
    const failed = expect(stopped).rejects.toThrow("did not acknowledge completion");
    callbacks.onTalkEvent.mockImplementation(() => expect(transport.stop()).toBe(stopped));
    await vi.advanceTimersByTimeAsync(5_000);
    await failed;
    expect(first.cancel).toHaveBeenCalledOnce();
    expect(callbacks.onTalkEvent).toHaveBeenCalledExactlyOnceWith({ type: "session.closed" });
  });

  it("ends an explicit abort without waiting for a completion event", async () => {
    const { transport, callbacks } = await setup();
    const first = leg();
    first.cancel.mockImplementationOnce(async () => {
      await first.emit({ event_type: "interaction.cancelled" });
      await first.drain();
    });
    sdk.connect.mockResolvedValueOnce(first);
    const starting = transport.start();
    await first.emit({ event_type: "interaction.connected" });
    await starting;
    await transport.stop({ disposition: "abort" });
    expect(first.cancel).toHaveBeenCalledOnce();
    expect(first.complete).not.toHaveBeenCalled();
    expect(callbacks.onStatus).not.toHaveBeenCalledWith("error", expect.anything());
  });

  it("withdraws an interim-only transcript without committing it", async () => {
    const { transport, callbacks } = await setup();
    const first = leg();
    sdk.connect.mockResolvedValueOnce(first);
    const starting = transport.start();
    await first.emit({ event_type: "interaction.connected" });
    await starting;
    await first.emit({ event_type: "output.transcript.start", transcript_id: "u", source: "user" });
    await first.emit({
      event_type: "output.transcript.delta",
      transcript_id: "u",
      transcription_type: "interim",
      text: "guess",
    });
    await first.emit({ event_type: "output.transcript.stop", transcript_id: "u" });
    await first.emit({ event_type: "interaction.completed" });
    await transport.stop();
    expect(callbacks.onTranscript).toHaveBeenLastCalledWith({
      role: "user",
      text: "",
      final: true,
      textMode: "snapshot",
      itemId: "u",
    });
  });

  it("detaches an accepted consult when the provider disconnects", async () => {
    const { transport, client, callbacks } = await setup();
    const first = leg();
    sdk.connect.mockResolvedValueOnce(first);
    client.request.mockResolvedValueOnce({
      runId: "accepted",
      agentId: "main",
      agentSessionKey: "main",
    });
    const starting = transport.start();
    await first.emit({ event_type: "interaction.connected" });
    await starting;
    await first.emit({
      event_type: "function_call",
      call_id: "consult",
      name: REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
      arguments: { question: "Check the schedule" },
    });
    await vi.waitFor(() => expect(client.addEventListener).toHaveBeenCalledOnce());
    await first.emit({ event_type: "error" });
    await vi.waitFor(() =>
      expect(callbacks.onTalkEvent).toHaveBeenCalledWith({ type: "session.closed" }),
    );
    expect(first.cancel).toHaveBeenCalledOnce();
    expect(client.request.mock.calls.map(([method]) => method)).not.toContain("chat.abort");
  });

  it.each([401, 429])(
    "exposes safe HTTP %s on WebRTC refusal and releases the microphone",
    async (httpStatus) => {
      const { transport, mic } = await setup();
      sdk.connect.mockRejectedValueOnce(
        Object.assign(new Error("private upstream detail"), { httpStatus }),
      );
      await expect(transport.start()).rejects.toThrow(`(HTTP ${httpStatus})`);
      expect(mic.track.stop).toHaveBeenCalledOnce();
    },
  );

  it("reports a failed completion without activating a closed session", async () => {
    const { transport, callbacks } = await setup();
    const first = leg();
    sdk.connect.mockResolvedValueOnce(first);
    const starting = transport.start();
    await first.emit({ event_type: "interaction.connected" });
    await starting;
    const stopped = transport.stop();
    await first.emit({ event_type: "interaction.completed", status: { code: 7 } });
    await expect(stopped).rejects.toThrow("ended with status 7");
    transport.activate?.();
    expect(callbacks.onTalkEvent).not.toHaveBeenCalledWith({ type: "session.ready" });
  });
});
