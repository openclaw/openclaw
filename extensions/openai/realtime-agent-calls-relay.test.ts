import type { RealtimeVoiceBridgeCreateRequest } from "openclaw/plugin-sdk/realtime-voice";
import { describe, expect, it, vi } from "vitest";
import { createAgentCallsRelay } from "./realtime-agent-calls-relay.js";
import { attachAgentCallControl, createAgentCall } from "./realtime-agent-calls.js";

const { createPeer } = vi.hoisted(() => ({ createPeer: vi.fn() }));

vi.mock("./realtime-agent-calls.js", () => ({
  createAgentCall: vi.fn(),
  attachAgentCallControl: vi.fn(),
}));
vi.mock("./realtime-quicksilver-peer.runtime.js", () => ({
  OpenAIQuicksilverAudioPeer: { create: createPeer },
}));

function makeCall() {
  const answer = Promise.withResolvers<void>();
  const applyingAnswer = Promise.withResolvers<void>();
  const peer = {
    createOffer: vi.fn(async () => "audio-only offer"),
    applyAnswer: vi.fn(async () => {
      applyingAnswer.resolve();
      await answer.promise;
    }),
    sendAudio: vi.fn(),
    close: vi.fn(),
  };
  createPeer.mockResolvedValue(peer);
  vi.mocked(createAgentCall).mockResolvedValue({
    controlUrl: "wss://router.example/v1/realtime/calls/opaque/control",
    answerSdp: "audio-only answer",
  });
  const control = { sendUserMessage: vi.fn(), close: vi.fn() };
  vi.mocked(attachAgentCallControl).mockReturnValue(control);
  const request = {
    instructions: "Consult the agent for the test value.",
    providerConfig: {},
    onAudio: vi.fn(),
    onClearAudio: vi.fn(),
    onReady: vi.fn(),
    onResponseDone: vi.fn(),
    onClose: vi.fn(),
    runAgentConsult: vi.fn(),
    handleDelegationInput: vi.fn(),
  } satisfies RealtimeVoiceBridgeCreateRequest;
  const bridge = createAgentCallsRelay(request, {
    endpoint: "https://router.example/v1/realtime/calls",
    model: "test/voice",
    voice: "SoftVoice",
    resolveApiKey: async () => "fixture-token",
  });
  return { bridge, request, peer, control, answer, applyingAnswer };
}

describe("agent WebRTC calls over the Talk gateway relay", () => {
  it("keeps the microphone open during digital silence and finishes each audible answer", async () => {
    const { bridge, request, answer, applyingAnswer } = makeCall();
    const pending = bridge.connect();
    try {
      await applyingAnswer.promise;
      vi.mocked(attachAgentCallControl).mock.lastCall?.[0].onReady();
      answer.resolve();
      await pending;

      const { callbacks } = createPeer.mock.lastCall![0];
      const frame = Buffer.alloc(960);
      const dither = Buffer.from(frame);
      dither.writeInt16LE(1, 0);
      dither.writeInt16LE(-1, 320);
      dither.writeInt16LE(1, 640);
      const idleTail = Buffer.concat(Array.from({ length: 500 }, () => dither));
      const quietSpeech = Buffer.from(frame);
      quietSpeech.writeInt16LE(-2, 16);
      const playback: Array<Buffer | "done"> = [];
      request.onAudio.mockImplementation((audio: Buffer) => playback.push(audio));
      request.onResponseDone.mockImplementation(() => playback.push("done"));
      callbacks.onAudio(Buffer.alloc(500 * frame.length));
      callbacks.onAudio(idleTail);
      expect(playback).toHaveLength(0);

      const pause = Buffer.alloc(6 * frame.length);
      callbacks.onAudio(Buffer.concat([quietSpeech, pause, quietSpeech]));
      expect(Buffer.concat(playback.filter(Buffer.isBuffer))).toEqual(
        Buffer.concat([quietSpeech, pause, quietSpeech]),
      );
      expect(request.onResponseDone).not.toHaveBeenCalled();

      callbacks.onAudio(idleTail);
      expect(playback.at(-1)).toBe("done");
      expect(request.onResponseDone).toHaveBeenCalledExactlyOnceWith({ status: "completed" });
      playback.length = 0;
      callbacks.onAudio(Buffer.concat([frame, quietSpeech, Buffer.alloc(50 * frame.length)]));
      expect(playback[0]).toEqual(quietSpeech);
      expect(playback.at(-1)).toBe("done");
      expect(request.onResponseDone).toHaveBeenCalledTimes(2);
      callbacks.onAudio(frame);
      expect(playback.at(-1)).toBe("done");
    } finally {
      await bridge.close();
    }
  });

  it("finishes speech once when the peer stops sending PCM, and cancels that deadline on hangup", async () => {
    const { bridge, request, answer, applyingAnswer } = makeCall();
    const pending = bridge.connect();
    try {
      await applyingAnswer.promise;
      vi.mocked(attachAgentCallControl).mock.lastCall?.[0].onReady();
      answer.resolve();
      await pending;
      vi.useFakeTimers();
      const { callbacks } = createPeer.mock.lastCall![0];
      callbacks.onAudio(Buffer.from([2, 0]));
      await vi.advanceTimersByTimeAsync(500);
      expect(request.onResponseDone).not.toHaveBeenCalled();
      callbacks.onAudio(Buffer.from([2, 0]));
      await vi.advanceTimersByTimeAsync(750);
      expect(request.onResponseDone).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(500);
      expect(request.onResponseDone).toHaveBeenCalledExactlyOnceWith({ status: "completed" });
      callbacks.onAudio(Buffer.from([2, 0]));
      await bridge.close();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(request.onResponseDone).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      await bridge.close();
    }
  });

  it.each(["answer-first", "controller-first"])(
    "forwards microphone audio only when both signaling and the agent are ready (%s)",
    async (order) => {
      const { bridge, request, peer, control, answer, applyingAnswer } = makeCall();
      const pcm = Buffer.from([8, 0]);
      const pending = bridge.connect();
      try {
        await applyingAnswer.promise;
        const callbacks = vi.mocked(attachAgentCallControl).mock.lastCall?.[0];
        expect(callbacks).toBeDefined();
        expect(callbacks?.runAgentConsult).toBe(request.runAgentConsult);
        expect(callbacks?.handleDelegationInput).toBe(request.handleDelegationInput);
        expect(peer.applyAnswer).toHaveBeenCalledWith("audio-only answer");
        expect(createAgentCall).toHaveBeenCalledWith(
          expect.objectContaining({
            sdp: "audio-only offer",
            model: "test/voice",
            voice: "SoftVoice",
            instructions: request.instructions,
          }),
        );
        if (order === "answer-first") {
          answer.resolve();
          await Promise.resolve();
        } else {
          callbacks?.onReady();
        }
        bridge.sendAudio(pcm);
        expect(peer.sendAudio).not.toHaveBeenCalled();
        expect(request.onReady).not.toHaveBeenCalled();

        callbacks?.onReady();
        answer.resolve();
        await pending;
        bridge.sendAudio(pcm);
        expect(peer.sendAudio).toHaveBeenCalledExactlyOnceWith(pcm);
        expect(request.onReady).toHaveBeenCalledTimes(1);

        callbacks?.onUnavailable?.();
        bridge.sendAudio(pcm);
        expect(peer.sendAudio).toHaveBeenCalledTimes(1);
        callbacks?.onReady();
        bridge.sendAudio(pcm);
        expect(peer.sendAudio).toHaveBeenCalledTimes(2);
      } finally {
        await bridge.close();
      }
      expect(control.close).toHaveBeenCalledTimes(1);
      expect(peer.close).toHaveBeenCalledTimes(1);
      expect(request.onClose).toHaveBeenCalledExactlyOnceWith("completed");
    },
  );

  it("passes explicit cancellation to the controller and releases the peer during negotiation", async () => {
    const { bridge, request, control, peer, applyingAnswer } = makeCall();
    const pending = bridge.connect();
    await applyingAnswer.promise;
    await bridge.close({ disposition: "abort" });
    await expect(pending).rejects.toThrow();
    expect(control.close).toHaveBeenCalledExactlyOnceWith({ disposition: "abort" });
    expect(peer.close).toHaveBeenCalledTimes(1);
    expect(request.onReady).not.toHaveBeenCalled();
    expect(bridge.isConnected()).toBe(false);
  });
});
